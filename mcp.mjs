import {fork} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {serve} from './runtime/mcp-core.mjs'
import {createDesk} from './worker.mjs'

// A separate local process owns the browser session. Its URL never enters
// MCP replies, the model context or client diagnostic logs.
function launch(){
  return new Promise((resolve,reject)=>{
    const child=fork(fileURLToPath(new URL('./web.mjs',import.meta.url)),['--managed'],{
      stdio:['ignore','ignore','ignore','ipc'],detached:true,windowsHide:true,execArgv:[],
    })
    let finished=false
    const timer=setTimeout(()=>finish(false),20000)
    function finish(ok){
      if(finished)return
      finished=true
      clearTimeout(timer)
      if(child.connected)child.disconnect()
      child.unref()
      if(ok)resolve()
      else reject(Error('无法确认浏览器已启动。请从通用包运行 start.cmd。'))
    }
    child.once('message',m=>finish(m?.launched===true))
    child.once('error',()=>finish(false))
    child.once('exit',()=>finish(false))
  })
}
process.env.PYTHONDONTWRITEBYTECODE='1'
try{await serve(await createDesk(),launch)}
catch{console.error('无法启动我的需求。请运行 node check.mjs 并检查 Node、Python 和本机目录权限。');process.exitCode=1}
