import {test} from 'node:test'
import assert from 'node:assert/strict'
import {locatorFixture} from './locator-fixture'
import {requirePlan} from '../src/locator'
import type {Hit,SourceExcerpt} from '../src/locator-types'
import {stat} from 'node:fs/promises'

test('A20 手选已知入口仅生成首轮范围，一次确认一次冻结，预览变化与跨窗口重算撤销旧计划',async t=>{
  const {f,h,get,call,suggest,freeze,connect}=await locatorFixture(t)
  const blank=await get()
  assert.ok(!blank.result.entry)
  await assert.rejects(freeze(blank,{confirmed:true}),/入口/)
  const picked=await suggest(blank,{entry:'List.js'})
  assert.equal(picked.result.firstRound,true)
  assert.equal(picked.result.complete,false)
  await assert.rejects(freeze(picked),/核对/)
  await assert.rejects(freeze(picked,{confirmed:true,query:{...picked.query,entry:'Another.js'}}),/资料|范围|规格/)
  const [saved,again]=await Promise.all([freeze(picked,{confirmed:true}),freeze(picked,{confirmed:true})])
  assert.ok(saved.frozen&&again.frozen)
  assert.equal(saved.frozen.id,again.frozen.id)
  assert.equal(saved.history.length,1)
  assert.deepEqual(saved.frozen.files,['List.js'])
  await assert.rejects(stat(f.baseDir),{code:'ENOENT'})
  await requirePlan(f.session,{...h,planId:saved.frozen.id})
  const altered=await suggest(saved,{entry:'Print.js'})
  assert.ok(altered.stale&&!altered.frozen)
  const old={...h,planId:saved.frozen.id}
  await assert.rejects(requirePlan(f.session,old),/变化|重|变/)
  const back=await suggest(altered,{entry:'List.js'})
  assert.ok(!back.frozen)
  const fresh=await freeze(back,{confirmed:true})
  assert.notEqual(fresh.frozen?.id,saved.frozen.id)
  assert.equal(fresh.frozen?.previous,saved.frozen.id)
  const recent=await f.archive()
  await f.restart()
  connect()
  const restored=await call('locateGet',{}, {...recent,reviewDigest:h.reviewDigest})
  assert.equal(restored.frozen?.id,fresh.frozen?.id)
  await assert.rejects(requirePlan(f.session,{...recent,reviewDigest:h.reviewDigest,planId:saved.frozen.id}),/变/)
})
test('A17/A18 同名菜单要补参数权限，已授权快照可从搜索结果定位行，过期版本禁止跳转',async t=>{
  const {f,h,menu,get,call,pick,suggest,freeze}=await locatorFixture(t)
  const start=await get()
  const menus=[menu,{...menu,id:'M-2',params:'type=2'},{...menu,id:'M-3',params:'type=3'}]
  await assert.rejects(call('locateMenus',{catalogRevision:0,menus:[{...menu,hospital:'异院'}]}),/医院/)
  const listed=await call('locateMenus',{catalogRevision:start.catalog.revision,menus})
  const base=await pick(listed,{
    'List.csp':'<title>普通列表</title>\n<script src="List.js"></script>',
    'List.js':'// 样本\nfunction checkUser() { return 1 }',
    'Detail.csp':'<title>明细查询</title>\n<script src="List.js"></script>'
  })
  const query={query:menu.name,permission:menu.permission}
  const many=await suggest(base,query)
  assert.equal(many.result.entry,'')
  await assert.rejects(freeze(many,{confirmed:true}),/入口/)
  const right=await suggest(many,{...query,params:'type=2'})
  assert.equal(right.result.selected,'M-2')
  assert.equal(right.result.entry,menu.file)
  const frozen=await freeze(right)
  assert.ok(frozen.frozen)
  assert.deepEqual(new Set(frozen.frozen.files),new Set(['List.csp','List.js']))
  assert.ok(!frozen.frozen.files.includes('Detail.csp'))
  assert.ok(frozen.frozen.result.files.some(x=>x.file==='Detail.csp'&&x.purpose==='reference'))
  const catalogDigest=frozen.catalog.digest
  const hits=await call<Hit[]>('locateSearch',{catalogDigest,term:'checkUser'})
  assert.equal(hits.length,1)
  assert.equal(hits[0].line,2)
  const current=await call<SourceExcerpt>('locateRead',{catalogDigest,...hits[0]})
  assert.match(current.lines[2-current.start],/checkUser/)
  await assert.rejects(call('locateRead',{catalogDigest,...hits[0],file:'../List.js'}),/授权|摘要/)
  const edited=await pick(frozen,{'List.csp':'<title>普通列表</title>\n<script src="New.js"></script>'},true)
  assert.equal(edited.frozen,undefined)
  await assert.rejects(call('locateRead',{catalogDigest,...hits[0]}),/变/)
  await assert.rejects(requirePlan(f.session,{...h,planId:frozen.frozen.id}),/变/)
})
test('A19/A20 资料不齐只确认明确的补充范围，保留前版。无索引并非通配授权',async t=>{
  const {h,call,get,suggest,freeze,pick}=await locatorFixture(t)
  const start=await get()
  for(const name of ['*','web/*','..\\x.js','../a.csp','C:/api.js','http://test/x.js','My.mac','x.inc','a.raq']){
    await assert.rejects(suggest(start,{entry:name}),/入口|链接|名|目录/)
  }
  await assert.rejects(call('locateGet',{reviewDigest:'伪造'}),/开发核对/)
  const first=await suggest(start,{entry:'Start.csp'})
  const frozen=await freeze(first,{confirmed:true})
  const round=await pick(frozen,{'Start.csp':'<title>示例入口</title>\n<script src="Late.js"></script>'})
  assert.ok(!round.frozen&&round.stale)
  assert.ok(!round.result.complete)
  assert.ok(round.result.files.some(x=>x.file==='Late.js'&&x.purpose==='fetch'))
  await assert.rejects(freeze(round),/核对/)
  const next=await freeze(round,{confirmed:true,reason:'本次只补明确的直接引用'})
  assert.equal(next.frozen?.previous,frozen.frozen?.id)
  assert.equal(next.history.length,2)
  assert.deepEqual(next.frozen?.files.filter(x=>!frozen.frozen?.files.includes(x)),['Late.js'])
  const added=await suggest(next,{extras:['Extra.js']})
  await assert.rejects(freeze(added,{confirmed:true}),/依据/)
  assert.ok(h.reviewDigest)
})
test('A20 已保存规格换版、清空开发证据或账号切换，已确认计划均不可继续',async t=>{
  const {f,h,get,suggest,freeze,call}=await locatorFixture(t)
  const view=await freeze(await suggest(await get(),{entry:'Queue.js'}),{confirmed:true})
  const id=view.frozen!.id
  const old={...h,planId:id}
  await requirePlan(f.session,old)
  const previous=await f.get()
  const source=structuredClone(previous.draft)
  source.handling!.verified=false
  const next=await f.store(previous,source)
  assert.equal(next.assessment.conclusion,'pending')
  await assert.rejects(requirePlan(f.session,old),/开发核对/)
  await assert.rejects(call('locateGet',{reviewDigest:next.digest}),/开发核对/)
  await f.call('saveSettings',{account:'演练第二账号',acceptor:'乙',baseDir:f.baseDir})
  await assert.rejects(requirePlan(f.session,old),/变化/)
})
test('A16/A20 默认业务词已精确命中时，可直接用原分析确认，无需改字段；再次选择取消不破坏计划',async t=>{
  const {f,h,get,pick,freeze,call}=await locatorFixture(t)
  const v=await pick(await get(),{'Match.csp':'<title>列表显示检查提示</title>\n<script src="Match.js"></script>',
    'Match.js':'function showCheck() { return 0 }'})
  assert.equal(v.result.entry,'Match.csp')
  assert.equal(v.result.complete,true)
  const direct=await freeze(v)
  assert.deepEqual(direct.frozen?.files,['Match.csp','Match.js'])
  f.source.paths=[]
  const after=await call('locatePick',{catalogRevision:direct.catalog.revision,replace:true})
  assert.equal(after.frozen?.id,direct.frozen?.id)
  assert.equal(after.history.length,1)
  await requirePlan(f.session,{...h,planId:after.frozen?.id})
})

test('无规格时按当前材料确认文件，院区版本仅按需指定，切换后不能复用旧清单',async t=>{
  const {deskFixture}=await import('./desk-fixture')
  const f=await deskFixture(t)
  const context=await f.call('locateContext',f.handle)
  assert.deepEqual(context.site,{hospital:f.hospital,campus:'',version:''})
  assert.deepEqual(context.development,[])
  const h={...f.handle,reviewDigest:context.digest}
  await assert.rejects(f.call('prepareTargets',h),/确认本单取码清单/)
  const first=await f.call('locateGet',h)
  const a=await f.call('locateAnalyze',{...h,catalogDigest:first.catalog.digest,query:{...first.query,entry:'csp/Test.csp'}})
  const v=await f.call('locateFreeze',{...h,revision:a.revision,analysis:a.analysis,query:a.query,confirmed:true})
  assert.equal(v.frozen.sourceOnly,true)
  assert.deepEqual(v.frozen.development,[])
  const request={...h,planId:v.frozen.id}
  await requirePlan(f.session,request)
  f.info.summary='材料发生变化'
  const changed=await f.select()
  await assert.rejects(requirePlan(f.session,{...request,key:changed.key}),/变化/)
  await f.call('prepareSourceSite',{...h,campus:'东院区',sourceVersion:'V1'})
  const selected=await f.call('locateContext',f.handle)
  assert.deepEqual(selected.site,{hospital:f.hospital,campus:'东院区',version:'V1'})
  await assert.rejects(requirePlan(f.session,request),/变化/)
  await assert.rejects(f.call('prepareSourceSite',{...h,campus:'西院区'}),/更新/)
  await f.call('prepareSourceSite',{...h,reviewDigest:selected.digest,campus:'',sourceVersion:''})
  assert.notEqual((await f.call('locateContext',f.handle)).digest,h.reviewDigest)
  await assert.rejects(requirePlan(f.session,request),/变化/)
  assert.equal((await f.get()).revision,0)
})
