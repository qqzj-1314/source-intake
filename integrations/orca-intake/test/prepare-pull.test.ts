import assert from 'node:assert/strict'
import test,{type TestContext} from 'node:test'
import {readFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {deskFixture} from './desk-fixture'
import {fixture,item} from './gateway-fixtures'
import {createPullReader,pairedPolicy} from '../src/pull-reader'
import {pullPath} from '../src/pull-path'
import {preparationActions} from '../src/prepare'
import {createImporter} from '../src/importer'
import {createEngine} from '../src/engine'
import {readLocalFiles} from '../src/locator-source'
import type {PreparationView,ReadView} from '../src/prepare-types'

const page='csp/dhcem.consultstatis.csp', script='scripts/dhcnewpro/dhcem/consultstatis.js', cls='web.Query.cls'
const files=[page,script,cls]
const prefix='imedical/web'
const payload=[Buffer.from('\ufeff<title>测试</title>\r\n'),Buffer.from('// demo\r\n'),Buffer.from('Class web.Query Extends %RegisteredObject\r\n{\r\n}\r\n')]
async function setup(t:TestContext) {
  const f=await deskFixture(t)
  const relay=await fixture(t)
  Object.assign(relay.a.route,{standardName:f.hospital,policySha256:pairedPolicy})
  relay.b.route.policySha256=pairedPolicy
  const opens:string[]=[]
  function attach(){
    Object.assign(f.session.actions,preparationActions(f.session,{
      gateway:relay.gateway,readLocal:readLocalFiles,
      importer:createImporter(f.home,createEngine({script:resolve('dist/runtime/source_intake.py')})),
      pullReader:createPullReader({configDir:relay.configDir,fetchImpl:relay.fetchImpl,waitMs:0}),
      open:async(root,file)=>{await readFile(join(root,file));opens.push(file)}
    }))
  }
  attach()
  let handle=f.handle
  async function restart(){
    await f.restart()
    attach()
    handle=await f.select()
  }
  const call=(action:string,p:object={})=>f.call<PreparationView>(action,{...handle,...p})
  const list=await call('preparePullTargets')
  const targetId=list.pullTargets!.find(x=>x.matches)!.id
  const pull=(revision:number,params={})=>call('preparePull',{targetId,revision,files,prefix,...params})
  const resume=(v:PreparationView)=>call('preparePullResume',{revision:v.revision,task:v.pullPending?.task})
  return {f,relay,call,list,pull,resume,restart,opens}
}

test('Web prefix expands only once, bare names follow the import folders and class names stay exact',()=>{
  assert.equal(pullPath('List.csp',prefix),'imedical/web/csp/List.csp')
  assert.equal(pullPath('List.css',prefix),'imedical/web/scripts/dhcnewpro/dhcemc/css/List.css')
  assert.equal(pullPath('List.js','custom/js'),'custom/js/List.js')
  assert.equal(pullPath(prefix+'/'+page,prefix+'/'),prefix+'/'+page)
  assert.equal(pullPath('frontend/'+script,prefix),prefix+'/'+script)
  assert.equal(pullPath(page,''),page)
  assert.equal(pullPath(cls,prefix),cls)
  for(const value of ['../x.js','csp/*.csp','C:/foo.css','a/web.test.cls','csp/con.js','a\\x.csp','bad.mjs'])
    assert.throws(()=>pullPath(value,prefix))
  for(const bad of ['..','/','x//y','x?query','C:/','abc/../..']) assert.throws(()=>pullPath(page,bad))
})

test('unreviewed case pulls a pending list into staging only, maps paths, previews and imports unchanged bytes',async t=>{
  const {f,relay,call,pull,opens}=await setup(t)
  const draft=await call('prepareCandidates',{revision:0,files:[...files,'other.css']})
  relay.faults.onPut=async task=>{
    assert.deepEqual(task.request.patterns,[prefix+'/'+page,prefix+'/'+script,cls])
    relay.seal(task.status.taskId,{files:task.request.patterns.map((name,i)=>item(name,payload[i])).reverse()})
  }
  const staged=await pull(draft.revision)
  assert.match(staged.message!,/已拉取 3/)
  assert.deepEqual(staged.local.map(x=>x.file),files)
  assert.equal(staged.local[0].encoding,'UTF-8 BOM')
  assert.ok(staged.local[0].origin.includes(prefix+'/'+page))
  assert.equal(staged.root,undefined)
  assert.equal((await f.call('recent')).rows.length,0)
  assert.deepEqual(staged.batches,[])
  assert.deepEqual(opens,[])
  assert.deepEqual(relay.events,['PUT','GET result','ACK'])
  assert.deepEqual(await relay.bindings(),{})
  const preview=await f.call('prepareRead',{...f.handle,file:page,sha256:staged.local[0].sha256})
  assert.match(preview.lines[0],/测试/)
  await assert.rejects(pull(staged.revision),/同名/)
  const imported=await call('prepareImport',{revision:staged.revision,entry:page})
  assert.equal(imported.batches[0].state,'opened',imported.batches[0].message)
  assert.deepEqual(opens,['frontend/'+page])
  assert.deepEqual(imported.candidates,['other.css'])
  for (const [i,file] of files.entries()){
    const target=imported.batches[0].items.find(x=>x.file===file)!.target!
    assert.deepEqual(await readFile(join(imported.root!,target)),payload[i])
  }
})

test('跨院 GBK 文件重启后导入，编辑器工作副本中文正常，原件不变且纯转码不计作修改',async t=>{
  const {f,relay,list,pull,call,opens,restart}=await setup(t)
  const other=list.pullTargets!.find(x=>!x.matches)!
  const gb=Buffer.from('2f2fbfc6cad249440d0a','hex')
  relay.faults.onPut=async task=>{
    relay.seal(task.status.taskId,{files:[item(prefix+'/'+page,gb),item(prefix+'/'+script,gb),item(cls,payload[2])]})
  }
  const staged=await pull(0,{targetId:other.id})
  assert.equal(staged.local[0].encoding,'GB18030')
  await restart()
  const imported=await call('prepareImport',{revision:staged.revision,entry:page})
  const batch=imported.batches[0]
  assert.equal(batch.state,'opened',batch.message)
  assert.deepEqual(opens,['frontend/'+page])
  for (const [i,file] of files.entries()){
    const meta=batch.items.find(m=>m.file===file)!
    assert.equal(meta.sha256,staged.local[i].sha256)
    assert.deepEqual(await readFile(join(imported.root!,meta.target!)),i<2?Buffer.from('//科室ID\r\n'):payload[2])
    if(i===2) continue
    assert.equal(meta.working?.encoding,'UTF-8')
    const diff=await f.call<ReadView>('prepareRead',{...imported.handle,file,sha256:meta.sha256,batch:batch.id,mode:'diff'})
    assert.match(diff.issue!,/GB18030.*UTF-8.*一致/)
    assert.equal(diff.changeHash,undefined)
    const n='000'+(i+1)
    assert.deepEqual(await readFile(join(imported.root!,'.source-intake','batches',batch.batchId!,'originals',n+'_'+n+'.bin')),gb)
  }
  const reverted=await f.call<PreparationView>('prepareRevert',{...imported.handle,batch:batch.id,confirmed:true})
  assert.equal(reverted.batches[0].state,'reverted')
})

test('lost PUT and ACK survive restart, keep preexisting sources and never duplicate submissions or downloads',async t=>{
  const {relay,call,pull,resume,restart}=await setup(t)
  const draft=await call('preparePaste',{revision:0,file:'keep.js',text:'// keep me'})
  relay.faults.lostPut=true
  const lost=await pull(draft.revision,{files:[page]})
  assert.ok(lost.pullPending)
  const id=lost.pullPending.task
  await assert.rejects(pull(lost.revision),/待收取/)
  await assert.rejects(call('preparePullResume',{task:'unrelated',revision:lost.revision}),/原任务/)
  await restart()
  assert.deepEqual((await call('prepareGet')).pullPending,lost.pullPending)
  relay.seal(id,{files:[item(prefix+'/'+page,payload[0])]})
  relay.faults.ack='lost'
  const saved=await resume(lost)
  assert.equal(saved.pullPending?.task,id)
  assert.deepEqual(saved.local.map(i=>i.file),['keep.js',page])
  await restart()
  const done=await resume(saved)
  assert.equal(done.pullPending,undefined)
  assert.deepEqual(done.local,saved.local)
  assert.deepEqual(relay.events,['PUT','GET result','ACK'])
})

test('refresh, unknown targets, unsafe paths and stale revisions cannot submit',async t=>{
  const {relay,list,pull,call}=await setup(t)
  assert.equal(relay.counts.puts,0)
  assert.ok(list.pullTargets!.some(x=>!x.matches && x.online))
  for(const params of [{files:['../bad.js']},{files:[page,page]},{files:[page,prefix+'/'+page]},
    {files:[]},{files:Array(41).fill(page)},{prefix:'../etc'},{targetId:'0'.repeat(64)}])
    await assert.rejects(pull(0,params))
  await call('prepareCandidates',{revision:0,files})
  await assert.rejects(pull(0),/变化/)
  assert.equal(relay.counts.puts,0)
})

test('a manual cross-hospital pull resumes only on the selected route and records the source after restart',async t=>{
  const {f,relay,list,pull,resume,restart}=await setup(t)
  const other=list.pullTargets!.find(x=>!x.matches)!
  const pending=await pull(0,{targetId:other.id,files:[page]})
  assert.ok(pending.pullPending)
  assert.equal(pending.pullPending.label,other.label)
  const id=pending.pullPending.task
  assert.equal(relay.task(id).pair,relay.b)
  relay.seal(id,{files:[item(prefix+'/'+page,payload[0])]})
  await restart()
  const done=await resume(pending)
  assert.equal(done.handle.hospital,f.hospital)
  assert.equal(done.pullPending,undefined)
  assert.ok(done.local[0].origin.includes(other.label))
  assert.deepEqual(relay.events,['PUT','GET result','ACK'])
  assert.deepEqual(await relay.bindings(),{})
})

test('partial or extra results are rejected before ACK, a failed export retains the existing selection',async t=>{
  const {relay,pull,call}=await setup(t)
  let state=await call('preparePaste',{revision:0,file:'keep.js',text:'// keep me'})
  for (const returned of [[item(prefix+'/'+page)],[item('csp/Other.csp')]]) {
    relay.faults.onPut=async task=>{relay.seal(task.status.taskId,{files:returned})}
    state=await pull(state.revision)
    assert.match(state.message!,/拒绝整批/)
    assert.deepEqual(state.local.map(i=>i.file),['keep.js'])
  }
  assert.equal(relay.counts.acks,0)
  relay.faults.onPut=async task=>{relay.seal(task.status.taskId,{files:[],ok:false,error:relay.a.token})}
  const failed=await pull(state.revision)
  assert.match(failed.message!,/未返回源码/)
  assert.ok(!JSON.stringify(failed).includes(relay.a.token))
  assert.deepEqual(failed.local,state.local)
  assert.equal(relay.counts.acks,1)
})
