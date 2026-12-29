import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile,writeFile,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {setupRig} from './prepare-rig'
import {js,more,deny} from './prepare-cases'

test('A22 设备、命名空间、策略、路由和目录发生变化，所有旧目标均拒绝提交',async t=>{
  for(const key of ['deviceId','namespace','policy','routeId','id'] as const){
    const x=await setupRig(t)
    const op=await x.authorize()
    x.state.target[key]+='x'
    const r=await op.start()
    assert.equal(r.batches[0].state,'blocked',key)
    assert.equal(x.state.puts.length,0)
    assert.ok(!r.ready&&r.root)
    await assert.rejects(stat(join(r.root,'frontend')),{code:'ENOENT'})
  }
  const x=await setupRig(t)
  const op=await x.authorize()
  await x.f.call('saveSettings',{account:'合成',acceptor:'测试人',baseDir:join(x.f.parent,'other')})
  await assert.rejects(op.start(),/设置/)
  assert.equal(x.state.puts.length,0)
})
test('A23 同一窗口双击和重复请求仅一个 PUT，提交不确定时仅查原任务',async t=>{
  const x=await setupRig(t)
  const op=await x.authorize()
  x.state.disconnect=true
  const [first,second]=await Promise.all([op.start(),op.start()])
  assert.equal(first.batches[0].state,'uncertain')
  assert.equal(second.batches[0].task,first.batches[0].task)
  assert.deepEqual(x.state.puts,[[js]])
  assert.equal(x.state.reads.length,0)
  const id=first.batches[0].id
  await x.restart()
  const current=await x.prep(first.handle)
  assert.equal(current.batches[0].task,first.batches[0].task)
  const r=await x.prep(first.handle,'prepareResume',{batch:id})
  assert.equal(r.ready,true)
  assert.equal(x.state.puts.length,1)
  assert.deepEqual(x.state.reads,[first.batches[0].task])
  await x.prep(first.handle,'prepareStart',op.params)
  assert.equal(x.state.puts.length,1)
})
test('A23 ACK 丢失，已核实的字节必须先持久化，恢复只能核对原状态',async t=>{
  const x=await setupRig(t)
  x.state.forgetAck=true
  const result=await (await x.authorize()).start()
  const b=result.batches[0]
  assert.equal(b.ack,'unknown')
  assert.ok(!result.ready&&b.canPoll)
  await x.restart()
  const detail=await x.prep(result.handle,'prepareRead',{file:js,batch:b.id,sha256:b.items[0].sha256,line:1})
  assert.ok(JSON.stringify(detail).includes('等候'))
  const back=await x.prep(result.handle,'prepareResume',{batch:b.id})
  assert.ok(back.ready)
  assert.equal(x.state.ackChecks,1)
  assert.equal(x.state.acks,1)
  assert.equal(x.state.reads.length,1)
  assert.equal(x.state.puts.length,1)
})
test('A23 记录任务与提交之间中断。即使实际 PUT 为零，也不能自行重发猜测',async t=>{
  const x=await setupRig(t)
  x.state.breakAt='beforePut'
  const op=await x.authorize()
  const a=await op.start()
  assert.equal(a.batches[0].state,'uncertain')
  assert.ok(a.batches[0].task)
  assert.equal(x.state.puts.length,0)
  const b=await op.start()
  assert.equal(b.batches.length,1)
  assert.equal(x.state.puts.length,0)
})
test('A24 文件超额或摘要错误隔离整批。没有源文件、错误就绪和清理回执',async t=>{
  for(const type of ['extra','corrupt'] as const){
    const x=await setupRig(t)
    x.state[type]=true
    const r=await (await x.authorize()).start()
    const b=r.batches[0]
    assert.equal(b.state,'quarantined')
    assert.equal(b.items.length,0)
    assert.ok(!r.ready&&!b.canOpen)
    assert.equal(x.state.acks,0)
    await assert.rejects(stat(join(r.root!,'frontend')),{code:'ENOENT'})
  }
})
test('A24 对收到的实际 JS 重新解析，新增依赖不能悄悄提交，补拉只发新增项',async t=>{
  const x=await setupRig(t)
  const op=await x.authorize()
  x.source.set(js,'window.open("Clock.js");')
  const r=await op.start()
  const b=r.batches[0]
  assert.deepEqual(b.discovered,[more])
  assert.ok(!r.ready)
  assert.deepEqual(x.state.puts,[[js]])
  await assert.rejects(x.prep(r.handle,'prepareSupplement',{batch:b.id,files:[deny],confirmed:true}),/缺项/)
  await assert.rejects(x.prep(r.handle,'prepareSupplement',{batch:b.id,files:[more]}),/核对/)
  const q={batch:b.id,files:[more],confirmed:true}
  const next=await x.prep(r.handle,'prepareSupplement',q)
  assert.deepEqual(x.state.puts,[[js],[more]])
  assert.equal(next.batches[0].parent,b.id)
  assert.ok(next.ready,JSON.stringify(next.batches))
  await x.prep(r.handle,'prepareSupplement',q)
  assert.equal(x.state.puts.length,2)
  assert.equal(next.batches[1].canRevert,false)
})
