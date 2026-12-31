import {test} from 'node:test'
import assert from 'node:assert/strict'
import {stat} from 'node:fs/promises'
import {deskFixture,readyDraft} from './desk-fixture'
import {requireReview} from '../src/review'
import type {ReviewView,KnowledgeEntry} from '../src/review-types'

test('A11/A12 预览阶段可以核对，不创建目录。用户确认后，建档与重启可承接同一材料和规格',async t=>{
  const f=await deskFixture(t)
  const before=await f.get()
  assert.equal(before.assessment.conclusion,'pending')
  const draft=readyDraft(before)
  const preview=await f.call<ReviewView>('reviewEvaluate',{...f.handle,material:before.material,revision:0,draft})
  assert.equal(preview.assessment.conclusion,'development',JSON.stringify(preview.assessment.issues))
  assert.equal(preview.digest,undefined)
  await assert.rejects(requireReview(f.session,{...f.handle,reviewDigest:'fake'}),/开发核对/)
  const cur=await f.store(before,draft)
  assert.equal(cur.revision,1)
  const repeated=await f.store(cur,cur.draft)
  assert.equal(repeated.revision,1)
  assert.equal(repeated.digest,cur.digest)
  assert.ok(cur.digest)
  await assert.rejects(stat(f.baseDir),{code:'ENOENT'})
  await assert.rejects(f.store(before,draft),/版本/)
  await requireReview(f.session,{...f.handle,reviewDigest:cur.digest})
  const h=await f.archive()
  await f.restart()
  const again=await f.get(h)
  assert.equal(again.digest,cur.digest)
  assert.equal((await requireReview(f.session,{...h,reviewDigest:cur.digest})).c.record?.id,h.archiveId)
  const r=await f.call('reviewReport',{...h,revision:1})
  assert.ok(r.content.includes('需开发')&&r.content.includes(cur.digest))
  assert.match(r.content,/允许定位源码的范围[\s\S]*列表显示检查提示/)
  assert.doesNotMatch(r.content,/验收项|验收方法|责任人|AC0\d/)
  await assert.rejects(f.get({...h,hospital:'另一院'}),/医院/)
  await assert.rejects(f.get({...h,version:0}),/版本/)
})
test('A13 同院院区、产品版本、知识修订隔离。无关资料更新保留原结论，引用变更后必须重新确认',async t=>{
  const f=await deskFixture(t)
  const start=await f.get()
  const draft=readyDraft(start)
  const {hospital,campus,version}=draft
  const entry:KnowledgeEntry={key:'CFG1',revision:1,title:'列表开关',kind:'configuration',
    source:'演练管理员的配置导出',checkedAt:'2025-01-01',validUntil:'2099-01-01',content:'此版本没有检查提示配置',retired:false,hospital,campus,version}
  const add=(e:KnowledgeEntry)=>f.call<ReviewView>('knowledgeImport',{...f.handle,entry:e,actor:'核验人'})
  const list=await add(entry)
  assert.equal(list.entries.length,1)
  await assert.rejects(add({...entry,hospital:'邻院'}),/当前医院/)
  const west=await f.call('reviewGet',{...f.handle,campus:'西院区',versionName:version})
  assert.equal(west.entries.length,0)
  draft.handling!.reference={key:entry.key,revision:1}
  draft.handling!.basis=''
  const saved=await f.store(start,draft)
  assert.equal(saved.assessment.conclusion,'development',JSON.stringify(saved.assessment.issues))
  const other=await add({...entry,key:'CFG2'})
  assert.equal(other.digest,saved.digest)
  const retired=await add({...entry,revision:2,retired:true})
  assert.ok(retired.stale)
  assert.equal(retired.digest,undefined)
  assert.deepEqual(retired.assessment.development,[])
  await assert.rejects(requireReview(f.session,{...f.handle,reviewDigest:saved.digest}),/开发核对/)
  const back=await f.call('knowledgeRestore',{...f.handle,site:{hospital,campus,version},entryKey:'CFG1',revision:1,actor:'测试经办人'})
  assert.equal(back.entries.find((e:KnowledgeEntry)=>e.key==='CFG1').revision,3)
  assert.equal(back.stale,true)
  const previous=await f.call('reviewReport',{...f.handle,revision:1})
  assert.match(previous.content,/历史或已失效/)
})
test('A14 材料变更再次预览，历史可回看旧结论不可取码。材料不变的改标题仍能续办',async t=>{
  const f=await deskFixture(t)
  const p=await f.get()
  const done=await f.store(p,readyDraft(p))
  const h=await f.archive()
  f.info.title='展示标题变化'
  const rename=await f.get(await f.select())
  assert.equal(rename.digest,done.digest)
  f.info.summary+='新增导出的提示栏。'
  const changed=await f.select()
  const pending=await f.get(changed)
  assert.equal(pending.stale,true)
  assert.equal(pending.digest,undefined)
  assert.equal(pending.history[0].digest,done.digest)
  const newHandle=await f.archive(changed)
  assert.equal(newHandle.version,2)
  await assert.rejects(requireReview(f.session,{...h,reviewDigest:done.digest}),/版本/)
  await assert.rejects(requireReview(f.session,{...newHandle,reviewDigest:done.digest}),/开发核对/)
})
test('A09/A11 附件未保存不能核实，已存可分页查看原文，同名换内容撤销旧结论',async t=>{
  const f=await deskFixture(t)
  f.info.attachments=[{id:'ref1',sourceNumber:f.info.number,state:'pending',name:'原文.txt',critical:true}]
  const chosen=await f.select()
  const pending=await f.get(chosen)
  const proposed=readyDraft(pending)
  proposed.attachments=['ref1']
  await assert.rejects(f.store(pending,proposed,chosen),/保存/)
  f.source.file=Buffer.from('甲'.repeat(12000)+'<script>不可执行</script>')
  const h=await f.archive(chosen,['ref1'])
  const view=await f.get(h)
  const part=await f.call('reviewAttachment',{...h,attachmentId:'ref1',offset:12000})
  assert.equal(part.content,'<script>不可执行</script>')
  assert.equal(part.sha256,view.attachments?.[0].sha256)
  const stored=await f.store(view,proposed,h)
  assert.ok(stored.digest&&stored.assessment.development.length)
  f.source.file=Buffer.from('换版')
  const next=await f.archive(await f.select(),['ref1'])
  assert.equal((await f.get(next)).stale,true)
  await assert.rejects(f.call('reviewAttachment',{...h,attachmentId:'ref1'}),/版本/)
})
test('A15 超出单次展示容量的知识在入库前被拒，当前应用仍可打开和恢复',async t=>{
  const f=await deskFixture(t)
  const base={...f.handle}
  const entry:KnowledgeEntry={key:'F1',revision:1,title:'合成大资料',kind:'configuration',source:'模拟清单',
    checkedAt:'2025-01-01',validUntil:'2099-01-01',content:'核'.repeat(32200),retired:false,hospital:f.hospital,campus:'东院区',version:'v1'}
  const add=(key:string)=>f.call<ReviewView>('knowledgeImport',{...base,actor:'管理员',entry:{...entry,key}})
  await add('F1')
  const v=await add('F2')
  await assert.rejects(add('F3'),/资料摘要过多/)
  const current=await f.call('reviewGet',{...base,campus:'东院区',versionName:'v1'})
  assert.deepEqual(current.entries,v.entries)
  assert.equal(current.events.length,2)
})
