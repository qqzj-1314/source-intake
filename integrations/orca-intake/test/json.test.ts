import {test} from 'node:test'
import assert from 'node:assert/strict'
import {jsonReply} from '../src/worker'

test('A06 Orca Worker 仅返回 JSON，未建档页面的嵌套可选值不破坏整页',()=>{
  const reply=jsonReply({rows:[{info:{number:'7',updatedAt:undefined,attachments:[]},archiveId:undefined}],at:'now',archivedAt:undefined})
  assert.deepEqual(reply,{rows:[{info:{number:'7',attachments:[]}}],at:'now'})
  assert.equal(jsonReply(null),null)
  assert.throws(()=>jsonReply('院'.repeat(400000)),/资料过多/)
})
