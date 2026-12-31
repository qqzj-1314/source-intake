import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtemp,mkdir,readFile,readdir,realpath,writeFile,cp,rm} from 'node:fs/promises'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {pathToFileURL} from 'node:url'
const require=createRequire(new URL('../../../plugin/package.json',import.meta.url))
const {Client}=require('@modelcontextprotocol/sdk/client/index.js')
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js')
const run=promisify(execFile)
test('免构建安装两端，共用工作台账号，从地图检索、项目分轮到跨端交接和卸载',async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),'universal-client-')))
  const app=join(home,'我的需求 portable')
  const original={...process.env}
  const clients=[]
  let desk
  t.after(async()=>{
    for(const client of clients)await client.close().catch(()=>{})
    await desk?.close()
    for(const key of ['LOCALAPPDATA','IMEDWAY_GATEWAY_KEY','IMEDWAY_BOS_TOKEN']){
      if(original[key]===undefined)delete process.env[key]
      else process.env[key]=original[key]
    }
    await rm(home,{recursive:true,force:true,maxRetries:3})
  })
  process.env.LOCALAPPDATA=home
  delete process.env.IMEDWAY_GATEWAY_KEY
  delete process.env.IMEDWAY_BOS_TOKEN
  const env={...process.env,NODE_PATH:'',PYTHONDONTWRITEBYTECODE:'',SOURCE_INTAKE_ENGINE:join(home,'must-not-run.py')}
  await cp(process.env.INTAKE_RELEASE_DIR?resolve(process.env.INTAKE_RELEASE_DIR):new URL('../../../universal/',import.meta.url),app,{recursive:true,
    filter:p=>!['.git','node_modules','.local','__pycache__'].includes(p.split(/[\\/]/).pop())})
  const wb=join(home,'.workbuddy','.mcp.json'),qd=join(home,'.qoder','settings.json')
  const other='{"mcpServers":{"keep":{"command":"synthetic-only","args":[]}}}\n'
  for(const name of ['.workbuddy','.qoder'])await mkdir(join(home,name))
  for(const file of [wb,qd])await writeFile(file,other)
  const install=(...args)=>run(process.execPath,[join(app,'install.mjs'),'--client','all','--home',home,...args],{env,cwd:home})
  await install()
  await install()
  const {createDesk}=await import(pathToFileURL(join(app,'worker.mjs')).href)
  desk=await createDesk({openFile:async()=>assert.fail('不应打开桌面文件')})
  const initial=await desk.request('settings')
  const {epoch}=await desk.request('saveSettings',{epoch:initial.epoch,account:'测试账号',baseDir:join(home,'projects')})
  const request=(name,input={})=>desk.request(name,{epoch,...input})
  const hospital='示例医院'
  const preview=await request('manual',{number:'LOCAL-QA',title:'示例项目',hospital,summary:'仅验证两个客户端之间的交接'})
  const row=await request('file',{hospital,key:preview.key})
  const item=await request('projectNotes',row)
  const next=await request('saveProjectNotes',{...row,stamp:item.stamp,notes:'第一轮'})
  await request('saveProjectNotes',{...row,stamp:next.stamp,notes:'第二轮'})
  const map=await request('sourceMapList')
  const {id,area,caption,ids,variants,terms,description}=map.rows.find(r=>r.ids.includes(60335))
  await request('sourceMapSave',{stamp:map.stamp,edits:[{id,area,caption,ids,variants,terms,description,tags:['合成别名']}]})
  async function connect(config){
    const {mcpServers}=JSON.parse(await readFile(config,'utf8'))
    assert.equal(mcpServers.keep.command,'synthetic-only')
    const client=new Client({name:'isolated-test',version:'1.0.0'})
    clients.push(client)
    await client.connect(new StdioClientTransport({...mcpServers.source_intake,cwd:home,env,stderr:'pipe'}))
    const {tools}=await client.listTools()
    assert.equal(tools.length,13)
    assert.ok(!tools.some(x=>/bot/i.test(x.name)))
    const call=async(name,args={})=>{
      const result=await client.callTool({name,arguments:args})
      assert.ok(!result.isError,result.content[0].text)
      return result.structuredContent
    }
    const status=await call('intake_status')
    assert.ok(status.ok)
    assert.equal(status.runtime_mode,'standalone')
    assert.ok(status.capabilities.includes('source-map'))
    assert.equal((await call('intake_bos_status')).configured,false)
    assert.equal((await call('intake_source_map',{query:'合成别名 60335'})).rows[0].caption,'采血排队')
    const page=await call('intake_source_map',{offset:831})
    assert.equal(page.rows.length,1)
    assert.equal(page.total,832)
    assert.equal((await call('intake_directory_search',{term:'采血'})).count,0)
    const recent=await call('intake_recent',{query:'LOCAL-QA'})
    assert.equal(recent.rows[0].root,row.root)
    return call
  }
  const first=await connect(wb),second=await connect(qd)
  const packages=await first('intake_list_requirements',{root:row.root})
  assert.equal(packages.matches,2)
  const directory=join(row.root,'requirements','第二次修改')
  const context=await first('intake_context',{directory})
  assert.equal(context.prompt,'第二轮')
  const saved=await first('intake_append_handoff',{directory,author:'WorkBuddy 配置测试',status:'in_progress',
    expected_material_fingerprint:context.handoff.material_snapshot.fingerprint,summary:'跨端验证'})
  assert.equal(saved.ok,true)
  const resumed=await second('intake_context',{directory})
  assert.equal(resumed.handoff.records[0].summary,'跨端验证')
  assert.equal(resumed.prompt,'第二轮')
  const plan=await first('intake_plan',{root:join(home,'new-project'),sources:[{filename:'demo.js',text:'let qa=1'}]})
  assert.ok((await first('intake_apply',{preview_id:plan.preview_id})).ok)
  assert.ok(!(await readdir(app,{recursive:true})).some(name=>name.includes('__pycache__')))
  await install('--uninstall')
  for(const file of [wb,qd])assert.equal(await readFile(file,'utf8'),other)
})
