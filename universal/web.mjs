import {randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import {once} from 'node:events'
import {spawn} from 'node:child_process'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createDesk} from './worker.mjs'

const capacity=4*1024*1024
const assets=new Map([['/',['index.html','text/html']],['/editor.js',['editor.js','text/javascript']],['/editor.css',['editor.css','text/css']]])
const headers={
  'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY','Cross-Origin-Resource-Policy':'same-origin',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
}

export async function startWorkbench({openFile,idleMs=12*3600_000}={}){
  const desk=await createDesk({openFile})
  const token=randomBytes(32).toString('base64url')
  let authority,origin,timer,closing
  const server=createServer(async(req,res)=>{
    const send=(code,body,type='application/json')=>{
      if(res.destroyed||res.writableEnded)return
      res.writeHead(code,{...headers,'Content-Type':type+'; charset=utf-8'})
      res.end(type==='application/json'?JSON.stringify(body):body)
    }
    const reject=(status,error)=>send(status,{ok:false,error})
    if(req.headers.host!==authority||req.headers['sec-fetch-site']==='cross-site')return reject(403,'仅允许本机访问。')
    const asset=assets.get(req.url)
    if(req.method==='GET'&&asset){
      try{send(200,await readFile(new URL('./ui/'+asset[0],import.meta.url)),asset[1])}
      catch{reject(500,'界面文件不完整，请重新安装。')}
      return
    }
    if(req.method!=='POST')return reject(405,'请从工作台操作。')
    if(req.headers.origin!==origin||req.headers.authorization!=='Bearer '+token)return reject(401,'无效的工作台会话。')
    const name=/^\/api\/([a-zA-Z][a-zA-Z0-9]*)$/.exec(req.url)?.[1]
    if(!desk.has(name))return reject(404,'工作台没有这个操作。')
    if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')return reject(415,'仅接受 JSON。')
    if(Number(req.headers['content-length'])>capacity)return reject(413,'请求过大。')
    let data
    try{
      const chunks=[]
      let bytes=0
      for await(const chunk of req){
        if((bytes+=chunk.length)>capacity)return reject(413,'请求过大。')
        chunks.push(chunk)
      }
      data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
      if(!data||typeof data!=='object'||Array.isArray(data))throw Error()
    }catch{return reject(400,'无效的请求内容。')}
    timer.refresh()
    const controller=new AbortController()
    res.once('close',()=>{if(!res.writableFinished)controller.abort()})
    try{
      const result=await desk.request(name,data,controller.signal)
      send(200,{ok:true,result:result??null})
    }catch(e){
      // Never echo system exceptions (including raw shell arguments), request
      // bodies or stack traces to a page. Preserve actionable business errors.
      reject(422,e?.constructor===Error&&!e.code?e.message.slice(0,1600):'操作失败，请核对当前项目和运行环境。')
    }
  })
  server.requestTimeout=30000
  server.headersTimeout=10000
  const close=()=>closing??=(async()=>{
    clearTimeout(timer)
    await new Promise(done=>server.close(done))
    await desk.close()
  })()
  try{
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    authority='127.0.0.1:'+server.address().port
    origin='http://'+authority
    timer=setTimeout(()=>void close(),idleMs)
    timer.unref()
    return {url:origin+'/#token='+token,close}
  }catch(e){await desk.close();throw e}
}

async function launchBrowser(url){
  const [file,args]=process.platform==='win32'
    ?[join(process.env.SystemRoot||'C:\\Windows','System32','rundll32.exe'),['url.dll,FileProtocolHandler',url]]
    :process.platform==='darwin'?['/usr/bin/open',[url]]:['/usr/bin/xdg-open',[url]]
  const child=spawn(file,args,{shell:false,windowsHide:true,stdio:'ignore'})
  await once(child,'spawn')
  child.unref()
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const managed=process.argv.includes('--managed')
  const app=await startWorkbench({idleMs:managed?2*3600_000:undefined})
  for(const s of ['SIGINT','SIGTERM'])process.once(s,()=>void app.close())
  if(!managed)console.log('我的需求 · 仅限本机。请勿分享以下地址。按 Ctrl+C 停止。\n'+app.url)
  if(!process.argv.includes('--no-open')){
    try{
      await launchBrowser(app.url)
      if(process.send)process.send({launched:true})
    }catch{
      if(managed){process.send?.({launched:false});await app.close()}
      else console.error('请手动将上方完整地址粘贴到浏览器。')
    }finally{if(process.connected)process.disconnect()}
  }
}
