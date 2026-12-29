import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {setupRig} from './prepare-rig'
import {directoryActions} from '../src/directory'
import type {ReadView} from '../src/prepare-types'
import {fakeSite as site} from './directory-fixture'

test('历史只接受本单已入档、当前版本的真实差异，二次校验摘要和反馈范围，可撤回',async t=>{
  const x=await setupRig(t)
  Object.assign(x.f.session.actions,directoryActions(x.f.session))
  const r=await (await x.authorize()).start()
  const batch=r.batches[0],item=batch.items[0]
  assert.equal(batch.state,'opened',batch.message)
  const target=join(r.root!,item.target!)
  const before=await readFile(target,'utf8')
  const input={...r.handle,batch:batch.id,file:item.file,sha256:item.sha256,mode:'diff'}
  const view=()=>x.f.call<ReadView>('prepareRead',input)
  const record=(p:object)=>x.f.call('prepareRemember',{...input,confirmed:true,remove:false,...p})
  const count=async()=>Number((await x.f.call('directoryOverview')).remembered)
  assert.equal((await view()).practice,undefined)
  assert.equal(await count(),0)
  await writeFile(target,before+'\r\n')
  assert.equal((await view()).changeHash,undefined)
  await writeFile(target,before+'\nconst newValue=1;')
  const first=await view()
  assert.ok(first.changeHash)
  assert.equal(first.practice?.recorded,false)
  assert.match(first.practice.scope,new RegExp(site.version))
  const proof={review:first.practice.review,changeHash:first.changeHash}
  await assert.rejects(record({...proof,confirmed:false}),/确认/)
  await assert.rejects(record({...proof,batch:'fake'}),/当前单据/)
  await assert.rejects(record({...proof,file:'web.MadeUp.cls'}),/文件选择/)
  await assert.rejects(record({...proof,review:'changed'}),/变化/)
  await writeFile(target,before+'\nconst newValue=2;')
  await assert.rejects(record(proof),/变化/)
  assert.equal(await count(),0)
  const current=await view()
  await record({...proof,changeHash:current.changeHash})
  assert.equal((await view()).practice?.recorded,true)
  assert.equal(await count(),1)
  await writeFile(target,before)
  assert.equal((await view()).practice?.recorded,true)
  await record({...proof,remove:true})
  assert.equal(await count(),0)
  assert.equal((await view()).practice,undefined)
})
