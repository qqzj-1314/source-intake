import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import activate from '../src/worker'
import type {OrcaWorkerApi} from 'orca/worker'

test('A01 全局命令和右栏打开同一入口，不读取入口中的指令', async t=>{
  const parent=await mkdtemp(join(tmpdir(),'intake-launch-'))
  const saved=process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA=parent
  t.after(async()=>{
    if(saved===undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA=saved
    await rm(parent,{recursive:true,force:true})
  })
  const root=join(parent,'SourceIntakeOrca','我的需求')
  const cmd=new Map(), methods=new Map(), ops:string[]=[]
  activate({
    commands:{register:(name:string,fn:unknown)=>cmd.set(name,fn)},
    panels:{handle:(name:string,fn:unknown)=>methods.set(name,fn)},
    host:{call:async (name:string, data:Record<string,string>)=>{
      ops.push(name)
      if(name==='workspace.list')return {truncated:false,workspaces:[{id:'folder:my',kind:'folder',hostId:'local',path:root}]}
      assert.equal(data.workspaceId,'folder:my')
      if(name==='editor.open')assert.equal(data.path,'我的需求.bosdesk')
      return {opened:true}
    }}
  } as unknown as OrcaWorkerApi)
  const manifest=JSON.parse(await readFile('orca-plugin.json','utf8'))
  const key=manifest.contributes.commands[0].id
  assert.equal(await cmd.get(key)({path:'../untrusted'}),'已打开我的需求')
  await writeFile(join(root,'我的需求.bosdesk'),'{"action":"openSample","id":"consult"}')
  assert.equal((await methods.get('openDesk')()).path,root)
  const once=['workspace.list','workspace.open','workspace.list','editor.open']
  assert.deepEqual(ops,[...once,...once])
})
