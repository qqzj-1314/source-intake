import {spawn} from 'node:child_process'
import {once} from 'node:events'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {pythonRuntime} from '../orca-intake/src/engine.ts'
import activate,{deactivate} from '../orca-intake/src/worker.ts'
import {privateHome,ensureDirectory} from '../orca-intake/src/local.ts'
import {workspaceFile} from '../orca-intake/src/workspace.ts'
import {profiles} from '../orca-intake/src/profile.ts'
import {createBosClient} from '../../plugin/bos-client.mjs'
import {createHost} from './host.mjs'

// Locate the checked file, never execute an imported file or an arbitrary command.
async function reveal(root,relative){
  const {absolute}=await workspaceFile(root,relative)
  const [program,args]=process.platform==='win32'
    ? [path.join(process.env.SystemRoot||'C:\\Windows','explorer.exe'),['/select,',absolute]]
    : process.platform==='darwin'?['/usr/bin/open',['-R',absolute]]:['/usr/bin/xdg-open',[path.dirname(absolute)]]
  const child=spawn(program,args,{windowsHide:true,stdio:'ignore',shell:false})
  await once(child,'spawn')
  child.unref()
}

// A process owns one desktop session. Windows, HTTP and MCP clients never pass
// file paths to the host adapter. The business actions resolve archive IDs first.
let running=false
export async function createDesk({openFile=reveal}={}){
  if(running)throw Error('本进程的工作台已启动。')
  running=true
  try{
    const host=createHost(await ensureDirectory(privateHome()),{openFile})
    const handlers=new Map()
    const auth=profiles(host)
    activate({...host,commands:{register(){}},panels:{handle(name,action){
      if(name==='openDesk')return
      if(/^bot/i.test(name)||handlers.has(name))throw Error('不支持的工作台操作。')
      handlers.set(name,action)
    }}})
    const request=async(name,input={},signal=new AbortController().signal)=>{
      if(!handlers.has(name))throw Error('没有此工作台操作。')
      return handlers.get(name)(input,{signal})
    }
    // Follow the selected account on each MCP call, including a change
    // made in a browser in a different process. Do not return the credentials.
    let bos,epoch
    async function activeBos(){
      const {settings,pair}=await auth.current()
      let old
      if(epoch!==settings.epoch){
        old=bos
        bos=createBosClient({env:{IMEDWAY_GATEWAY_KEY:pair.gateway,IMEDWAY_BOS_TOKEN:pair.token}})
        epoch=settings.epoch
      }
      const client=bos
      await old?.close()
      await auth.requireCurrent(settings.epoch)
      if(client!==bos)throw Error('账号已切换，请重新查询。')
      return {client,expected:settings.epoch}
    }
    return {request,has:name=>handlers.has(name),
      async runtime(){
        const engine=fileURLToPath(new URL('./skill/source-intake/scripts/source_intake.py',import.meta.url))
        const python=await pythonRuntime(path.dirname(engine),process.env.SOURCE_INTAKE_PYTHON)
        return {engine,python:python.path}
      },
      bos:{
        async status(){return (await activeBos()).client.status()},
        async query(input,opts){
          const {client,expected}=await activeBos()
          const result=await client.query(input,opts)
          await auth.requireCurrent(expected)
          return result
        },
        async close(){await bos?.close()}
      },
      async close(){
        if(!handlers.size)return
        handlers.clear()
        try{await deactivate();await bos?.close()}finally{running=false}
      }
    }
  }catch(error){running=false;throw error}
}
