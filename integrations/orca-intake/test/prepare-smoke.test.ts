import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setupRig} from './prepare-rig'
import {js} from './prepare-cases'

test('A21 模拟单次开始，真实 Python 引擎、原件和工作副本，未调用任何模型',async t=>{
  const x=await setupRig(t)
  const request=await x.authorize()
  const result=await request.start()
  assert.deepEqual(x.state.puts,[[js]],JSON.stringify(result.batches))
  assert.equal(result.ready,true,JSON.stringify(result.batches))
  assert.equal(x.state.opens[0],'frontend/'+js)
  assert.ok(result.root)
  assert.equal((await x.f.call('recent')).rows.length,1)
})
