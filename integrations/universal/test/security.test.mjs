import test from 'node:test'
import assert from 'node:assert/strict'
import {request} from 'node:http'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {startWorkbench} from '../../../universal/web.mjs'

test('本机工作台仅接受同源、当前令牌的 JSON 请求，禁止暴露其他文件和宿主操作',async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),'intake-access-')))
  const old=process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA=home
  let app
  t.after(async()=>{
    await app?.close()
    if(old===undefined)delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA=old
    await rm(home,{recursive:true,force:true,maxRetries:3})
  })
  app=await startWorkbench()
  const auth=()=> 'Bearer '+new URLSearchParams(new URL(app.url).hash.slice(1)).get('token')
  const send=(path,headers={},body='{}',method='POST')=>new Promise((resolve,reject)=>{
    const {origin}=new URL(app.url)
    const req=request(origin,{method,path,headers:{Origin:origin,Authorization:auth(),'Content-Type':'application/json',...headers}},res=>{
      const chunks=[]
      res.on('data',chunk=>chunks.push(chunk))
      res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString()}))
    })
    req.on('error',reject)
    req.end(method==='POST'?body:null)
  })
  const main=await send('/',{},'','GET')
  assert.equal(main.code,200)
  assert.ok(!main.text.includes(auth().slice(7)))
  assert.equal(main.headers['cache-control'],'no-store')
  assert.match(main.headers['content-security-policy'],/frame-ancestors 'none'/)
  assert.equal(main.headers['access-control-allow-origin'],undefined)
  for(const file of ['/worker.mjs','/../README.md','/runtime/mcp-core.mjs','/api/settings'])
    assert.equal((await send(file,{},'','GET')).code,405)
  const api='/api/settings'
  assert.equal((await send(api,{Host:'test.invalid'})).code,403)
  assert.equal((await send(api,{'Sec-Fetch-Site':'cross-site'})).code,403)
  assert.equal((await send(api,{Origin:'https://test.invalid'})).code,401)
  assert.equal((await send(api,{Authorization:''})).code,401)
  assert.equal((await send(api,{'Content-Type':'text/plain'})).code,415)
  for(const body of ['[1]','null','{'])assert.equal((await send(api,{},body)).code,400)
  assert.equal((await send(api,{},' '.repeat(4194305))).code,413)
  for(const action of ['botSend','botList','botOpen','openDesk','secrets.get','constructor','__proto__'])
    assert.equal((await send('/api/'+action)).code,404)
  const expired=auth()
  await app.close()
  app=await startWorkbench()
  assert.equal((await send(api,{Authorization:expired})).code,401)
})
