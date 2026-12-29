import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.mjs'
test('练习入口只使用合成数据，不执行入口文件内容', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, {host})
  const desk = await worker.request('desk', {text:'不能作为文件名或命令'})
  assert.equal(desk.items[0].number, 'DEMO-01')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
