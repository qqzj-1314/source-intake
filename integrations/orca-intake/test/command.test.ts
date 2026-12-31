import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import activate,{deactivate} from '../src/worker'
import type {OrcaWorkerApi} from 'orca/worker'

test('A01 只注册右侧工作台，切换侧栏保留页面，不创建入口工作区或编辑器', async t=>{
  const parent=await mkdtemp(join(tmpdir(),'intake-launch-'))
  const saved=process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA=parent
  t.after(async()=>{
    await deactivate()
    if(saved===undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA=saved
    await rm(parent,{recursive:true,force:true})
  })
  const cmd=new Map(), methods=new Map(), ops:string[]=[]
  activate({
    commands:{register:(name:string,fn:unknown)=>cmd.set(name,fn)},
    panels:{handle:(name:string,fn:unknown)=>methods.set(name,fn)},
    host:{call:async (name:string)=>{ops.push(name)}}
  } as unknown as OrcaWorkerApi)
  const {contributes}=JSON.parse(await readFile('dist/orca-plugin.json','utf8'))
  assert.deepEqual(contributes.panels.map(({id,entry,ui,whenHidden})=>[id,entry,ui,whenHidden]),
    [['intake','panel.html','html','keep']])
  assert.equal(contributes.customEditors,undefined)
  assert.equal(contributes.commands,undefined)
  assert.equal(cmd.has('openDesk'),false)
  assert.equal(methods.has('openDesk'),false)
  for (const name of ['settings','recent','openCase']) assert.ok(methods.has(name))
  assert.deepEqual(ops,[])
})
