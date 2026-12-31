import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFile} from 'node:fs/promises'
import {directoryStore} from '../src/directory-db'
import {directoryIndex} from '../src/directory-search'
import {directoryQuery} from '../src/directory-query'
import {indexSource} from '../src/directory-input'
import {sourceSignals,practiceTokens,priorMatches} from '../src/directory-content'
import {propose} from '../src/review-rules'
import type {IndexStats,Entry,Practice} from '../src/directory-types'
import {deskFixture} from './desk-fixture'
import {locatorFixture} from './locator-fixture'
import {checkout,fakeSite as site,importRows,read,attach} from './directory-fixture'

const source=(file:string,text:string)=>indexSource('src/frontend/demo/csp/'+file,Buffer.from(text),
  {rows:0,pages:0,distinct:0,disabled:0,unresolved:0,reports:0,skipped:0,undecoded:0,utf16:0} as IndexStats)
function menu(id:string,file:string,state:Entry['state']='ready'):Entry{
  return {id:'m-'+id,file,kind:'menu',name:'业务菜单'+id,code:'',path:'工作站 / 业务菜单'+id,params:'p='+id,
    permission:'',flags:[],report:'',state}
}

test('业务方括号保留为完整条款，检索保留环境和关联标题，不透传凭据或提出人',async t=>{
  const {info}=await deskFixture(t)
  const form={...info,title:'交接登记',summary:'【提出人】甲某【使用环境】质控台\n【需求目标】在【检查单】-【时间】后增加【复核者】'}
  const proposal=propose({info:form,site,entries:[],today:'2026-01-01'})
  const goal=proposal.scope
  assert.match(goal,/在【检查单】.*【时间】后增加【复核者】/)
  const terms=directoryQuery({...form,linked:[{...info,title:'原件查询',summary:'批次列表 token=sk-test-abc'}]},goal)
  for(const s of ['交接登记','质控台','复核者','原件查询','批次列表'])assert.ok(terms.includes(s))
  assert.doesNotMatch(terms,/提出人|甲某|sk-test|需求目标/)
  assert.ok(terms.length<=4000)
})

test('非菜单页面可按文字定位，静态调用、动态参数、缺失命名空间和反向来源分开显示',()=>{
  const a=source('Home.csp','<script src="Home.js"></script>')
  const b=source('Home.js',[
    '// window.open("Ghost.csp")','window.open("Values.csp?record="+id)',
    'serverCall("web.Missing","SaveRow")','const a = "EMCGrpNode";',
    'const work=ChartBookID','node.getAttribute("data-url")','window.open("../secret.csp")',
  ].join('\n'))
  const c=source('Values.csp','<div>复核时间</div>\n<script src="Values.js"></script>')
  const d=source('Values.js','setText("复核人员")')
  const repo=[a,b,c,d]
  const index=directoryIndex([menu('1','Home.csp'),menu('2','Home.csp')],repo,'stamp')
  assert.equal(index.numbers.matched,2)
  assert.equal(index.numbers.distinct,1)
  assert.equal(index.numbers.indirect,1)
  assert.equal(index.numbers.references,1)
  const result=index.suggest(site,'复核时间、复核人员')
  assert.equal(result.items[0].wire,c.file)
  assert.ok(result.items[0].independent)
  assert.ok(result.items[0].evidence?.some(e=>e.includes('第 1 行')))
  assert.doesNotMatch(JSON.stringify(result),/"signals"|"traces"|"refs"|"hash"/)
  const child=index.detail(c.id)
  assert.deepEqual(child.shortlist,[d.file])
  assert.ok(child.clues?.some(t=>t.kind==='reverse'&&t.from===b.file&&t.line===2))
  const parent=index.detail('m-1')
  assert.equal(parent.menus?.length,2)
  assert.deepEqual(parent.deps.map(d=>d.file),[b.file])
  assert.ok(parent.clues?.some(t=>t.kind==='navigation'&&t.file===c.file&&t.line===2))
  assert.ok(parent.clues?.some(t=>t.kind==='missing'&&t.method==='SaveRow'&&t.line===3))
  assert.ok(parent.clues?.some(t=>t.kind==='configuration'&&t.file==='ChartBook'))
  assert.doesNotMatch(JSON.stringify(parent.clues),/record=|Ghost|secret/)
  const rows=index.suggest(site,'Home.csp').items
  assert.equal(rows.filter(r=>r.wire===a.file).length,1)
  assert.equal(index.search('Home.csp','menus').count,2)
  assert.equal(index.search('复核时间','indirect').rows[0].wire,c.file)
})

test('证据按各词的实际行号分组，不把多行命中写成同一行',()=>{
  const page=source('Inputs.csp','<div>标签</div>\n<div>复核</div>\n<div>说明</div>\n<div>交班</div>')
  const index=directoryIndex([],[page],'stamp')
  const proof=index.search('交班、复核','recommended').rows[0].evidence?.[0]||''
  assert.match(proof,/第 2 行 复核/)
  assert.match(proof,/第 4 行 交班/)
})

test('手动搜 CSP 能浏览子页，组合模块、文件名和常用文字，不混入脚本或历史推荐',()=>{
  const target={...source('dhcmdt.consdiscuss.csp','<title>讨论详情</title>\n<button>确认签到</button>\n<script src="SignIn.js"></script>'),
    team:{caption:'会诊讨论',terms:['会诊讨论室'],ids:[],area:'多学科 MDT'},tags:['现场会议'],description:'会议记录页'}
  const script=source('SignIn.js','const action="确认签到"; const other="会场编号"')
  const others=Array.from({length:12},(_,i)=>source('Other'+i+'.csp',
    '<button>确认签到</button>\n<div>consdiscuss</div>\n<a href="dhcmdt.consdiscuss.csp">讨论详情</a>'))
  const term='病区质控登记'
  const history:Practice={caseId:'old',batch:'A',file:others[0].file,number:'12',at:'2026-01-01',tokens:practiceTokens(term)}
  const index=directoryIndex([menu('1',others[0].name)],[...others,script,target],'stamp',[history])
  const pages=(term:string)=>index.search(term,'pages')
  assert.equal(pages('').count,13)
  assert.ok(pages('').rows.every(r=>r.kind==='source'&&r.file.endsWith('.csp')))
  assert.equal(pages('签到').count,13)
  assert.equal(index.search('签到','source').count,14)
  assert.equal(index.search('SignIn.js','source').rows[0].wire,script.file)
  assert.deepEqual(index.search('会场编号','source').rows.map(r=>r.wire),[script.file])
  assert.equal(pages('SignIn.js').count,0)
  assert.equal(pages('会场编号').count,0)
  assert.equal(pages('签到完成').count,0)
  const mixed=pages('MDT 签到')
  assert.equal(mixed.count,1)
  assert.ok(mixed.rows[0].independent)
  assert.match(mixed.rows[0].evidence![0],/第 2 行 签到/)
  for(const word of ['consdiscuss','讨论详情','会诊讨论室','现场会','会议记录','会诊 现场','多学科 签到','MDT签到']){
    assert.equal(pages(word).rows[0].wire,target.file,word)
  }
  for(const path of [target.name,'CSP\\DHCMDT.CONSDISCUSS.CSP',target.path,'D:\\work\\src\\frontend\\demo\\csp\\dhcmdt.consdiscuss.csp',
    '/imedical/web/csp/dhcmdt.consdiscuss.csp?Mode=Room','https://example.invalid/app/csp/dhcmdt.consdiscuss.csp#room']){
    assert.deepEqual(pages(path).rows.map(r=>r.wire),[target.file],path)
  }
  assert.equal(pages(term).count,0)
  assert.equal(index.search(term,'source').count,0)
  assert.equal(index.suggest(site,term).items[0].wire,others[0].file)
  assert.deepEqual(index.search('签到','recommended').rows.map(r=>r.wire).sort(),[target.file,script.file].sort())
})

test('普通项目手动检索同名 CSP 时可按本组路径区分，但不会取得自动选择权限',()=>{
  const first=source('Review.csp','<div>同名页</div>')
  const second={...first,id:'s-extra',path:'src/frontend/second/csp/Review.csp'}
  const ref=source('List.csp','window.open("Review.csp")')
  const index=directoryIndex([],[first,second,ref],'stamp')
  for(const filter of ['pages','source'] as const){
    const result=index.search('Review.csp',filter)
    assert.equal(result.count,2)
    assert.ok(result.rows.every(r=>r.linked===2&&!r.usable))
    const byPath=index.search('src\\frontend\\second\\csp\\Review.csp',filter)
    assert.deepEqual(byPath.rows.map(r=>r.id),[second.id])
    assert.equal(byPath.rows[0].usable,false)
    assert.equal(index.search('Other.csp',filter).count,0)
  }
})

test('连续翻页保留顺序，切换筛选、忽略单号和推荐模式时分别计算，展示层改动不回写',()=>{
  const a=source('One.csp','<div>复核记录</div>')
  const b=source('Two.csp','<div>复核记录</div>')
  const term='复核记录'
  const history={caseId:'old',batch:'A',file:b.file,number:'12',at:'2026-01-01',tokens:practiceTokens(term)}
  const index=directoryIndex([menu('1','One.csp')],[a,b],'v1',[history])
  const first=index.search(term,'all',0,1)
  assert.equal(first.rows[0].wire,b.file)
  assert.equal(first.count,3)
  const next=index.search(term,'all',1,2)
  assert.equal(next.rows.length,2)
  assert.deepEqual([...first.rows,...next.rows],index.search(term).rows)
  first.rows[0].evidence!.length=0
  assert.ok(index.search(term).rows[0].evidence?.length)
  assert.equal(index.search(term,'menus').count,1)
  assert.equal(index.search(term,'recommended').count,2)
  const picks=index.suggest(site,term)
  assert.equal(picks.history?.[0].number,'12')
  picks.history!.pop()
  assert.equal(index.suggest(site,term).history?.length,1)
  assert.deepEqual(index.suggest(site,term,'','old').history,[])
  assert.equal(index.search('无关文字').count,0)
})

test('主脚本在公共类的调用超出展示上限时仍保留方法与行号',()=>{
  const main=source('Work.csp','<script src="Shared.js"></script>\n<script src="Work.js"></script>')
  const shared=source('Shared.js',Array.from({length:84},(_,i)=>'serverCall("web.Shared'+i+'","Read")').join('\n'))
  const own=source('Work.js','// 业务调用\nserverCall("web.WorkService","ListRows")')
  const index=directoryIndex([],[main,shared,own],'stamp')
  const detail=index.detail(main.id)
  assert.ok(detail.clueCount!>60)
  assert.equal(detail.clues!.length,60)
  assert.ok(detail.clues!.some(c=>c.from===own.file&&c.line===2&&c.method==='ListRows'))
})

test('停用、动态和同名的入口不能改用子页路径取码，跨目录重复的文件不能被替代',()=>{
  const a=source('Home.csp','<div>业务查询</div>')
  for(const state of ['dynamic','disabled','broken'] as const){
    const index=directoryIndex([menu('1','Home.csp',state)],[a],'test')
    assert.equal(index.detail(a.id).item.usable,false)
    assert.equal(index.detail('m-1').item.usable,false)
    assert.throws(()=>index.suggest(site,'业务查询',a.id),/重新选择/)
  }
  const other={...a,id:'s-other',path:'src/frontend/second/csp/Home.csp'}
  const index=directoryIndex([menu('1','Home.csp')],[a,other],'test')
  assert.equal(index.detail(a.id).item.usable,false)
  assert.equal(index.detail('m-1').alternatives.length,2)
})

test('补建检索表保持目录版本、标签和记录不变，内容或路径不符则整体拒绝',async t=>{
  const f=await deskFixture(t)
  const store=directoryStore(f.home,'synthetic')
  const next=await read('source',await checkout(f.parent))
  const legacy=structuredClone(next)
  for(const row of legacy.rows)delete row.signals
  await store.apply({batch:legacy,stamp:await store.stamp()})
  const first=next.rows.find(r=>r.signals)!
  const stamp=await store.note(undefined,first.id,await store.stamp(),{description:'工作页',tags:['交接入口']})
  const base=await store.overview()
  assert.ok((await store.index()).suggest(site,'交接入口').needsIndex)
  for(const field of ['hash','path','file','state'] as const){
    const bad=structuredClone(next)
    Object.assign(bad.rows.find(r=>r.id===first.id)!,{[field]:'另一个版本'})
    await assert.rejects(store.enrich(bad),/更新/)
    assert.equal((await store.overview()).source?.stats.indexed,0)
  }
  await store.enrich(next)
  const after=await store.overview()
  assert.equal(await store.stamp(),stamp)
  assert.equal(after.source?.revision,base.source?.revision)
  assert.equal(after.annotated,1)
  assert.ok(after.source?.stats.indexedPages)
  assert.equal((await store.index()).detail(first.id).item.description,'工作页')
})

test('使用未直连页面前 Worker 独立校验审核标记，不能注入跳转或缺失类',async t=>{
  const x=await locatorFixture(t)
  await attach(x.f)
  await writeFile(join(x.f.parent,'example/src/frontend/one/csp/med/Extra.csp'),'<div>核对交班记录</div>\n<script src="Queue.js"></script>')
  await importRows(x.f.call,'source')
  await importRows(x.f.call,'menu')
  const first=await x.get()
  const result=await x.f.call('directorySuggest',{term:'核对交班记录',site})
  const item=result.items[0]
  assert.ok(item.independent)
  const pick={id:item.id,stamp:result.stamp,files:[] as string[]}
  const choose=(directory:typeof pick&{verifiedPath?:boolean})=>x.suggest(first,{directory,entry:item.wire,params:''})
  assert.equal((await choose(pick)).result.entry,'')
  assert.equal((await choose({...pick,verifiedPath:true,files:['web.Missing.cls']})).result.entry,'')
  const checked=await choose({...pick,verifiedPath:true})
  assert.equal(checked.result.entry,item.wire)
  assert.deepEqual((await x.freeze(checked,{confirmed:true})).frozen?.files,[item.wire])
})

test('本院历史需有业务短语重合，套话、相同科室、重复词和通用工作站不抬高无关结果',()=>{
  const term='用户需要修改质控工作站填写内容，日间科，去掉值班电话'
  const row:Practice={caseId:'a',batch:'1',file:'csp/Quality.csp',number:'12',at:'2026-01-01',tokens:practiceTokens(term)}
  const find=(text:string)=>priorMatches([row],text)
  assert.equal(find('质控工作站填写格式，日间科，增加审核意见').length,1)
  for(const text of ['用户需要，打印复印清单','日间科，文书工作站填写内容修改','日间科，工作站，新建车辆统计',
    '日间科，日间科，日间科','排除质控工作站，打印明细','用户需要，修改填写格式','']){
    assert.deepEqual(find(text),[],text)
  }
  assert.equal(priorMatches([{...row,tokens:practiceTokens('质控登记')}],'质控登记').length,1)
  assert.equal(priorMatches([{...row,tokens:practiceTokens('参考 Quality.js')}],'Quality.js').length,1)
})

test('本院历史中的公用脚本只推荐文件本身，独占引用可用于回溯页面',()=>{
  const a=source('Quality.csp','<script src="Shared.js"></script>')
  const b=source('Other.csp','<script src="Shared.js"></script>')
  const shared=source('Shared.js','const q=0')
  const term='质控登记复核记录'
  const h:Practice={caseId:'a',batch:'1',file:shared.file,number:'12',at:'2026-01-01',tokens:practiceTokens(term)}
  const pick=(repo:Entry[])=>directoryIndex([],repo,'s',[h]).suggest(site,term).items.map(r=>r.wire).sort()
  assert.deepEqual(pick([a,b,shared]),[shared.file])
  assert.deepEqual(pick([a,shared]),[a.file,shared.file].sort())
})

test('只在同账号、医院、院区和版本复用已确认改动，排除当前单和注释中的伪造调用',async t=>{
  const sig=sourceSignals('csp/Check.js','// serverCall("web.Fake","Read")\nconst token="SECRET_VALUE"\n/* window.open("Ghost.csp") */')
  assert.deepEqual(sig.traces,[])
  assert.doesNotMatch(JSON.stringify(sig),/SECRET_VALUE/)
  const f=await deskFixture(t)
  const term='核对交班记录的复核时间'
  const row:Practice={caseId:'one',batch:'a',number:'1',file:'csp/Handover.csp',at:'2026-01-01',tokens:practiceTokens(term)}
  assert.deepEqual(priorMatches([row],term,'one'),[])
  assert.deepEqual(priorMatches([row],'药品采购清单'),[])
  const store=directoryStore(f.home,'private')
  await store.remember(site,row.caseId,row.batch,row.number,row.file,term)
  const view=(s=site,account='private',skip='')=>directoryStore(f.home,account).index(s)
    .then(index=>index.suggest(s,term,'',skip).history!)
  assert.equal((await view()).length,1)
  assert.equal((await view(site,'private','one')).length,0)
  for(const other of [{version:'V2'},{hospital:'别院'},{campus:'北区'}])
    assert.equal((await view({...site,...other})).length,0)
  assert.equal((await view(site,'second')).length,0)
  await store.remember(site,row.caseId,row.batch,row.number,row.file,term,true)
  assert.equal((await view()).length,0)
})
