import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setupRig} from './prepare-rig'
import {js,more} from './prepare-cases'
import {preparationActions} from '../src/prepare'
import type {PreparationView} from '../src/prepare-types'
import type {CaseRow} from '../src/case-types'

test('A23 两个独立 Worker 共用档案，新窗口争用锁不会产生第二次请求',async t=>{
  const x=await setupRig(t)
  const op=await x.authorize()
  const other=x.f.start()
  t.after(()=>other.close())
  Object.assign(other.actions,preparationActions(other,x.deps))
  const epoch=x.h.epoch
  const row=await other.actions.detail({epoch,number:x.f.info.number}) as CaseRow
  assert.notEqual(row.key,x.h.key)
  const otherStart=()=>other.actions.prepareStart({key:row.key,epoch,hospital:x.f.hospital,...op.params}) as Promise<PreparationView>
  const firstEntered=Promise.withResolvers<void>()
  const proceed=Promise.withResolvers<void>()
  const real=x.deps.gateway.submit
  x.deps.gateway.submit=async(...args)=>{
    firstEntered.resolve()
    await proceed.promise
    return real(...args)
  }
  x.state.disconnect=true
  const pending=op.start()
  await Promise.race([firstEntered.promise,pending.then(()=>{throw Error('没有进入提交阶段')})])
  try{
    await assert.rejects(otherStart(),/独占|操作|已变化|过期/)
  }finally{proceed.resolve()}
  const result=await pending
  assert.equal(result.batches[0].state,'uncertain')
  assert.deepEqual(x.state.puts,[[js]])
  const existing=await other.actions.prepareStart({...result.handle,...op.params}) as PreparationView
  assert.equal(existing.batches.length,1)
  assert.equal(existing.batches[0].task,result.batches[0].task)
  assert.deepEqual(x.state.puts,[[js]])
  await assert.rejects(x.prep(result.handle,'prepareBind',{targetId:x.state.target.id}),/原任务/)
})

test('A22/A24 已打开后重新计算不同范围，旧批不再就绪、不能补取，原件可读',async t=>{
  const x=await setupRig(t)
  const op=await x.authorize()
  const r=await op.start()
  assert.equal(r.ready,true)
  const h={...r.handle,reviewDigest:x.h.reviewDigest}
  const current=await x.call('locateGet',{},h)
  await x.call('locateAnalyze',{catalogDigest:current.catalog.digest,query:{...current.query,extras:[more]}},h)
  const actual=await x.prep(r.handle)
  assert.ok(actual.batches[0].stale)
  assert.ok(!actual.batches[0].ready&&!actual.ready&&!actual.batches[0].canApply)
  const batch=r.batches[0].id
  await assert.rejects(x.prep(r.handle,'prepareSupplement',{batch,files:[more],confirmed:true}),/范围|重新/)
  const v=await x.f.call('prepareRead',{...r.handle,file:js,sha256:r.batches[0].items[0].sha256,batch})
  assert.match(v.lines[0],/等候/)
  assert.deepEqual(x.state.puts,[[js]])
})

test('A22 重新选择设备后，原批不为新设备提供就绪证明',async t=>{
  const x=await setupRig(t)
  const r=await (await x.authorize()).start()
  assert.equal(r.ready,true)
  x.state.target.id='f'.repeat(64)
  x.state.target.deviceId='9'.repeat(32)
  const after=await x.prep(r.handle,'prepareBind',{targetId:x.state.target.id})
  assert.equal(after.targetId,x.state.target.id)
  assert.ok(after.batches[0].stale&&!after.ready)
  assert.deepEqual(x.state.puts,[[js]])
})
