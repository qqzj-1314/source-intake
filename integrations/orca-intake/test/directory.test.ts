import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {directoryStore} from '../src/directory-db'
import {directoryIndex} from '../src/directory-search'
import {directoryActions} from '../src/directory'
import {normalizeMenus} from '../src/directory-input'
import {describeSource} from '../src/prepare-files'
import {digest} from '../src/profile'
import {requirePlan} from '../src/locator'
import {deskFixture} from './desk-fixture'
import {locatorFixture} from './locator-fixture'
import {setupRig} from './prepare-rig'
import {cls,js,page} from './prepare-cases'
import {attach,checkout,fakeSite as site,importRows,read,sampleMenus,workbook} from './directory-fixture'
import {teamPages} from '../src/directory-map'
import {teamMenus,teamOrigin,teamSource} from '../src/directory-team'
import {openState} from '../src/local'

test('159 旧快照只重建本账号，保留标注并阻止通过同名、停用、历史和跳转重新带入外组文件',async t=>{
  const f=await deskFixture(t)
  const store=directoryStore(f.home,'mapped')
  const baseline=await read('source',await checkout(f.parent))
  const old=baseline.rows.find(r=>r.file===page)!
  const entry='csp/dhcem.patchecklev.hisui.csp'
  const record={...old,name:entry.slice(4),file:entry,path:'src/frontend/emnur/'+entry,
    refs:[{file:js,line:1}],title:'预检分级'}
  const other={...record,id:'s-foreign',path:'src/frontend/other/'+entry}
  const raw={...baseline,rows:baseline.rows.map(r=>r===old?record:r)}
  assert.throws(()=>teamSource({...raw,rows:[...raw.rows,other]}),/未找到/)
  await store.apply({batch:raw,stamp:await store.stamp()})
  await store.note(undefined,record.id,await store.stamp(),{description:'留存',tags:['原标签']})
  const stamp=await store.stamp()
  const db=await openState(f.home)
  try{
    db.prepare("UPDATE directory_scope SET summary=json_set(summary,'$.origin',?) WHERE account=?").run(teamOrigin,'mapped')
  }finally{db.close()}
  const summary=await store.overview()
  assert.equal(summary.source?.stats.rows,1)
  assert.equal(summary.annotated,1)
  const index=await store.index()
  assert.notEqual(index.stamp,stamp)
  assert.equal(index.search('55325','team').rows[0].wire,entry)
  assert.equal(index.search('原标签','notes').rows[0].description,'留存')
  assert.equal(index.detail(record.id).clues?.length,0)
  assert.equal(index.search('Queue.js','source').count,0)
  assert.equal((await store.stamp()),index.stamp)
  const menus=normalizeMenus({sheet:'Sheet1',rows:[
    {ID:'55325',row:2,Caption:'预检分级',LinkUrl:'Other.csp'},
    {ID:'7',row:3,Caption:'预检分级-停用',LinkUrl:record.name},
    {ID:'8',row:4,Caption:'其他专科',LinkUrl:record.name},
    {ID:'9',row:5,Caption:'预检分级',LinkUrl:'csp/'+record.name,ValueExpression:'&Model=1'},
  ]})
  const draft={batch:menus,site,stamp:await store.stamp(site)}
  assert.equal((await store.preview(draft,'v')).stats.rows,1)
  await store.apply(draft)
  await store.remember(site,'another','batch','7',js,'预检分级')
  const local=await store.index(site)
  assert.equal(local.search('','menus').count,1)
  assert.equal(local.search('','menus').rows[0].params,'Model=1')
  assert.deepEqual(local.suggest(site,'预检分级').history,[])
  const blocked=teamMenus({...menus,rows:menus.rows.slice(0,3)},[...teamSource(raw).rows])
  assert.equal(blocked.rows.length,0)
  const locked=directoryIndex([],teamSource(raw).rows,'v',[],blocked.stats.reserved)
  assert.equal(locked.detail(record.id).item.usable,false)
  assert.equal(locked.suggest(site,'预检分级').items.length,0)
  const subpage={...record,id:'s-sub',file:'csp/dhcem.patchecklevinfo.csp',name:'dhcem.patchecklevinfo.csp',
    path:'src/frontend/emnur/csp/dhcem.patchecklevinfo.csp'}
  const checked=teamSource({...raw,rows:[...raw.rows,subpage]}).rows
  const disabled=teamMenus(normalizeMenus({sheet:'Sheet1',rows:[
    {ID:'10',row:2,Caption:'患者分诊信息-停用',LinkUrl:subpage.name}
  ]}),checked)
  assert.equal(disabled.rows.length,0)
  assert.equal(directoryIndex([],checked,'v',[],disabled.stats.reserved).detail(subpage.id).item.usable,false)
  await assert.rejects(store.apply({...draft,batch:blocked,stamp:await store.stamp(site)}),/没有匹配/)
  assert.equal((await store.index(site)).stamp,local.stamp)
})

// Optional acceptance check using the plugin's normal read-only file pickers.
test('159 实表核对每个配置入口、参考编号、模板和典型需求首选文件',
  {skip:!process.env.INTAKE_TEST_159||!process.env.INTAKE_TEST_MENU},async t=>{
    const repo=teamSource(await read('source',process.env.INTAKE_TEST_159!))
    const raw=await read('menu',process.env.INTAKE_TEST_MENU!)
    const menus=teamMenus(raw,repo.rows)
    // Read the entire 159 grid through the same paged store as the panel, in a disposable account.
    const fixture=await deskFixture(t)
    const store=directoryStore(fixture.home,'accept-map')
    const portable=await store.mapList(0,'')
    assert.ok(portable.reference)
    const inventory=[...portable.rows]
    while(inventory.length<portable.total){
      const chunk=await store.mapList(inventory.length,portable.stamp)
      assert.ok(chunk.rows.length)
      inventory.push(...chunk.rows)
    }
    await store.apply({batch:repo,stamp:await store.stamp()})
    const first=await store.mapList(0,'')
    assert.equal(first.total,repo.rows.length)
    const listed=[...first.rows]
    while(listed.length<first.total){
      const chunk=await store.mapList(listed.length,first.stamp)
      assert.ok(chunk.rows.length)
      listed.push(...chunk.rows)
    }
    assert.deepEqual(listed.map(r=>r.id).sort(),repo.rows.map(r=>r.id).sort())
    const comparable=(items:typeof listed)=>items.map(({path,file,area,caption,terms,ids,variants})=>
      ({path,file,area,caption,terms,ids,variants})).sort((a,b)=>a.path.localeCompare(b.path))
    assert.deepEqual(comparable(inventory),comparable(listed))
    const edits=listed.map(({id,area,caption,ids,terms,variants,description,tags})=>({id,area,caption,ids,terms,variants,description,tags}))
    assert.deepEqual(await store.mapSave(first.stamp,edits),{stamp:first.stamp,changed:0})
    t.diagnostic(JSON.stringify([repo.stats,{...menus.stats,reserved:undefined}]))
    const catalog=directoryIndex([],repo.rows,'v')
    const hospital=directoryIndex(menus.rows,repo.rows,'v',[],menus.stats.reserved)
    assert.deepEqual([...teamPages.keys()].filter(path=>!repo.rows.some(r=>r.path===path)),[])
    const chart=repo.rows.flatMap(r=>(r.team?.ids||[]).map(id=>[String(id),r.report||r.name] as const))
    const checked=new Map(menus.rows.map(r=>[r.originalId,r.report||r.file]))
    assert.equal(new Set(chart.map(([id])=>id)).size,chart.length)
    assert.deepEqual(chart.filter(([id,name])=>checked.get(id)!==name),[])
    assert.equal(menus.rows.length,chart.length)
    for(const r of repo.rows)for(const detail of r.team?.variants||[]){
      const [id,params]=detail.split(' · ')
      const item=menus.rows.find(m=>m.originalId===id)!
      assert.equal(params==='动态参数'?item.state:item.params,params==='动态参数'?'dynamic':params,id)
    }
    assert.equal(hospital.numbers.matched,repo.stats.menuRows)
    assert.equal(catalog.search('','team').count,repo.stats.entries)
    assert.equal(catalog.search('CsType=Nur','team').count,3)
    for(const [term,file] of [
      ['护士分级为Ⅰ级的患者在分诊时自动拉进抢救室，预检分级护士 急诊科 预检分诊','dhcem.patchecklev.hisui.csp'],
      ['采血室排队管理，登记号入队','dhcem.bloodline.csp'],['TI评分必填','dhcemc.scoretabmain.csp'],
      ['会诊病区','dhcem.consultwrite.csp'],['会诊归档','dhcem.printconinterface.csp'],
      ['MDT会诊申请','dhcmdt.main.csp'],['卒中工作站增加采血标本接收人','doc.emdoc.emcstrokeemwithinhosp.csp'],
      ['创伤预检分诊','doc.emdoc.emcpatchecklev.csp'],['门诊处方前置审核','dhcpresc.main.csp']
    ])assert.equal(catalog.search(term,'recommended').rows[0]?.wire,'csp/'+file,term)
    const top=hospital.suggest(site,'护士分级为Ⅰ级的患者在分诊时自动拉进抢救室').items[0]
    assert.equal(top.wire,'csp/dhcem.patchecklev.hisui.csp')
    const detail=hospital.detail(top.id)
    assert.ok(detail.deps.some(d=>d.file.endsWith('/patchecklev.hisui.js')))
    assert.ok(detail.deps.some(d=>d.file==='web.DHCEMPatCheckLev.cls'))
    assert.equal(menus.rows.some(r=>r.state==='disabled'||/陪送|住院担保申请|预交金评估/.test(r.name)),false)
  })

test('Excel 按表头识别数值和参数，路径循环、缺父、停用与动态内容只作为提示',async t=>{
  const f=await deskFixture(t)
  const data=await read('menu',await workbook(f.parent))
  assert.equal(data.stats.rows,sampleMenus.length)
  assert.equal(data.stats.disabled,3)
  assert.equal(data.stats.unresolved,3)
  assert.equal(data.rows[1].path,'业务中心 / 列表显示检查提示')
  assert.equal(data.rows[1].params,'Model=2')
  assert.equal(data.rows[4].report,'Report.raq')
  assert.equal(data.rows[8].file,'')
  assert.equal(data.rows[9].state,'dynamic')
  assert.equal(data.rows[12].state,'disabled')
  assert.doesNotMatch(JSON.stringify(data),/notStored|example\.invalid/)
  await assert.rejects(read('menu',await workbook(f.parent,[...sampleMenus,sampleMenus[0]])),/重复/)
  for(const issue of ['formula','dtd'])await assert.rejects(read('menu',await workbook(f.parent,sampleMenus,issue)),/公式|实体/)
})

test('仅建立团队相对路径和两层依赖，不读取模板、注释、越界路径、凭据或源码正文到数据库',async t=>{
  const f=await deskFixture(t)
  const data=await read('source',await checkout(f.parent))
  assert.equal(data.stats.utf16,1)
  assert.equal(data.stats.rows,5)
  assert.doesNotMatch(JSON.stringify(data),/not-for-storage|\.git\/|node_modules|<title>|const target|Secret\.js/)
  const menus=await read('menu',await workbook(f.parent))
  const index=directoryIndex(menus.rows,data.rows,'test')
  const match=index.search('列表显示检查提示，请增加显示列')
  assert.equal(match.rows[0].originalId,'2')
  assert.equal(match.rows[0].wire,page)
  assert.deepEqual(index.detail(match.rows[0].id).deps.map(r=>r.file),[js,cls])
  const report=index.detail(menus.rows[4].id)
  assert.equal(report.item.usable,false)
  assert.ok(report.item.flags.some(s=>s.includes('扩展名')))
  assert.deepEqual(report.alternatives,['file-center/Report.rpx'])
  const duplicate={...data.rows.find(d=>d.file===page)!,id:'s-other',path:'src/frontend/two/'+page}
  const ambiguous=directoryIndex(menus.rows,[...data.rows,duplicate],'snapshot').detail(menus.rows[1].id)
  assert.equal(ambiguous.item.usable,false)
  assert.equal(ambiguous.alternatives.length,2)
  const marked=data.rows.map(d=>d.file===page?{...d,tags:['每日工作台'],description:'查岗页面'}:d)
  const linked=directoryIndex(menus.rows,marked,'test')
  const byTag=linked.suggest(site,'每日工作台增加显示项').items
  assert.ok(byTag.some(row=>row.usable&&row.reason.includes('本组文件标签')))
  assert.deepEqual(linked.detail(menus.rows[1].id).linkedNote?.tags,['每日工作台'])
  assert.deepEqual(linked.detail(menus.rows[1].id).item.tags,[])
  assert.equal(linked.numbers.selectable,3)
  assert.equal(directoryIndex(menus.rows,[...marked,duplicate],'test').suggest(site,'每日工作台').items.length,0)
  for(const big of [true,false]){
    const bytes=Buffer.from('\ufeff样例标题','utf16le')
    if(big)bytes.swap16()
    const original=Buffer.from(bytes)
    assert.equal(describeSource({file:page,origin:'合成',data:bytes,sha256:digest(bytes)}).encoding,big?'UTF-16 BE':'UTF-16 LE')
    assert.deepEqual(bytes,original)
  }
})

test('大于一万个同院菜单，返回体分页、最长菜单及明确的排除词',()=>{
  const rows=Array.from({length:10302},(_,i)=>({ID:String(i+1),row:i+2,Caption:'测试菜单'+i,LinkUrl:'Test.csp'}))
  rows[0].Caption='普通会诊'
  rows[1].Caption='门诊普通会诊'
  const batch=normalizeMenus({rows,sheet:'Sheet1'})
  const index=directoryIndex(batch.rows,[],'stamp')
  const page=index.search('','all',10300)
  assert.equal(page.count,10302)
  assert.equal(page.rows.length,2)
  assert.deepEqual(index.search('','all',10299,3).rows.slice(1),page.rows)
  const whole=index.search('门诊普通会诊增加筛选')
  assert.equal(whole.rows[0].name,rows[1].Caption)
  const scoped=normalizeMenus({sheet:'X',rows:[
    {ID:'1',row:2,Caption:'检查'},
    {ID:'2',row:3,Caption:'明细查询',SubMenuOf:'1',LinkUrl:'List.csp'},
    {ID:'3',row:4,Caption:'检查明细查询',LinkUrl:'Full.csp'},
  ]})
  const nested=directoryIndex(scoped.rows,[],'test')
  for(const q of ['检查明细查询，增加筛选','检查明细查询增加筛选'])
    assert.equal(nested.suggest(site,q).items[0].originalId,'3')
  assert.equal(index.search('门诊普通会诊增加筛选，不改普通会诊').rows.some(r=>r.name==='普通会诊'),false)
  assert.ok(Buffer.byteLength(JSON.stringify(index.search('测试菜单')))<200000)
})

test('导入与标注检查账号、医院、版本和快照，更新保留同一入口标签，拒绝过期覆盖或篡改预览',async t=>{
  const f=await deskFixture(t)
  await attach(f)
  const {token}=await f.call('directoryPick',{kind:'menu',site})
  const preview=await f.call('directoryInspect',{token})
  assert.equal(preview.added,sampleMenus.length)
  assert.equal((await f.call('directoryOverview')).sites.length,0)
  await assert.rejects(f.call('directoryApply',{site,token,confirmed:false}),/确认/)
  await assert.rejects(f.call('directoryApply',{site:{...site,hospital:'其他'},token,confirmed:true}),/失效/)
  await f.call('directoryApply',{site,token,confirmed:true})
  await assert.rejects(f.call('directoryApply',{site,token,confirmed:true}),/失效/)
  await assert.rejects(f.call('directorySearch',{site,epoch:'expired'}),/账号|变化/)
  const query={term:'列表显示检查提示',site}
  const result=await f.call('directorySearch',query)
  const aborted=AbortSignal.abort()
  for(const action of ['directorySearch','directorySuggest','directoryDetail']){
    await assert.rejects(f.session.actions[action]({...query,epoch:f.epoch,id:result.rows[0].id,stamp:result.stamp},aborted),
      {name:'AbortError'})
  }
  const edit={id:result.rows[0].id,stamp:result.stamp,site,tags:['绿色检查'],description:'个人别称'}
  const next=await f.call('directoryPick',{kind:'menu',site})
  await f.call('directoryInspect',next)
  await f.call('directoryNote',edit)
  await assert.rejects(f.call('directoryNote',edit),/更新/)
  await assert.rejects(f.call('directoryApply',{...next,confirmed:true,site}),/更新/)
  assert.equal((await f.call('directorySearch',{site,term:'绿色检查'})).rows[0].id,edit.id)
  const other=directoryStore(f.home,'another')
  assert.equal((await other.overview()).sites.length,0)
  for(const change of [{hospital:'其他'},{version:'V2'},{campus:'西院区'}])
    assert.equal((await f.call('directorySearch',{...query,site:{...site,...change}})).count,0)
  const copy=structuredClone(sampleMenus)
  copy[1][1]='更名演示'
  copy.pop()
  await workbook(f.parent,copy)
  const changed=await importRows(f.call,'menu')
  assert.equal(changed.updated,1)
  assert.equal(changed.removed,1)
  const updated=await f.call('directorySearch',{site,term:'绿色检查'})
  assert.equal(updated.rows[0].name,'更名演示')
  copy[1][3]='Changed.csp'
  await workbook(f.parent,copy)
  await importRows(f.call,'menu')
  assert.equal((await f.call('directorySearch',{site,term:'绿色检查'})).count,0)
})

test('本地补查可搜索地图外的 CSP 和脚本，临时快照不更改已登记目录、菜单和权限',async t=>{
  const f=await deskFixture(t)
  await attach(f)
  await importRows(f.call,'source')
  await importRows(f.call,'menu')
  const before=await f.call('directoryOverview')
  const formal=await f.call('directorySearch',{site,filter:'menus',term:'普通列表'})
  const folder=join(f.parent,teamOrigin)
  const entry=join(folder,'src/frontend/emnur/csp')
  const extra=join(folder,'src/frontend/other/csp')
  await mkdir(entry,{recursive:true})
  await mkdir(extra,{recursive:true})
  await writeFile(join(entry,'dhcem.patchecklev.hisui.csp'),'<title>预检分级</title>')
  await writeFile(join(extra,'MDTSign.csp'),'<button>到场签到</button>\n<script src="Sign.js"></script>')
  await writeFile(join(extra,'Sign.js'),'const label="到场人员"')
  Object.assign(f.session.actions,directoryActions(f.session,{folder:async()=>[folder],load:read}))
  const pick=()=>f.call('directoryPick',{kind:'source'})
  const preview=await pick()
  assert.equal((await f.call('directoryInspect',preview)).stats.pages,1)
  await assert.rejects(f.call('directoryBrowse',preview),/失效/)
  await f.call('directoryDiscard',preview)
  const selected=await pick()
  const result=await f.call('directoryBrowse',selected)
  assert.deepEqual(Object.keys(result).sort(),['browse','origin','stats'])
  assert.equal(result.origin,teamOrigin)
  assert.equal(result.stats.pages,2)
  await assert.rejects(f.call('directoryBrowse',selected),/失效/)
  await assert.rejects(f.call('directoryInspect',selected),/失效/)
  const {browse}=result
  const search={browse,filter:'pages',term:'MDT 签到'}
  const found=await f.call('directorySearch',search)
  assert.equal(found.count,1)
  assert.equal(found.selectable,0)
  const item=found.rows[0]
  const details={browse,stamp:found.stamp,id:item.id}
  const detail=await f.call('directoryDetail',details)
  for(const row of [item,detail.item]){
    assert.equal(row.wire,'csp/MDTSign.csp')
    assert.equal(row.usable,false)
    assert.equal('independent' in row,false)
  }
  assert.deepEqual(detail.deps.map((r:any)=>r.file),['csp/Sign.js'])
  const script=await f.call('directorySearch',{browse,filter:'source',term:'到场人员'})
  assert.equal(script.rows[0].wire,'csp/Sign.js')
  assert.equal(script.rows[0].usable,false)
  assert.doesNotMatch(JSON.stringify([found,detail,script]),/到场签到|<button>|"signals"|"hash"|orca-spec-/)
  for(const params of [{site},{key:f.handle.key},{hospital:f.hospital},{archiveId:'fake'},{filter:'recommended'},{filter:'menus'}])
    await assert.rejects(f.call('directorySearch',{...search,...params}),/仅支持/)
  await assert.rejects(f.call('directoryDetail',{...details,site}),/仅支持/)
  await assert.rejects(f.call('directoryDetail',{...details,stamp:formal.stamp}),/重新补查/)
  await assert.rejects(f.call('directoryDetail',{stamp:found.stamp,id:item.id}),/重新补查/)
  await assert.rejects(f.call('directoryNote',{...details,description:'不得写入',tags:[]}),/仅支持/)
  await assert.rejects(f.call('directorySuggest',{browse,site,term:'签到'}),/仅支持/)
  await assert.rejects(f.call('directoryApply',{token:browse,confirmed:true}),/失效/)
  assert.deepEqual(await f.call('directoryOverview'),before)
  assert.equal((await f.call('directorySearch',{filter:'pages',term:'MDTSign.csp'})).count,0)
  assert.deepEqual(await f.call('directorySearch',{site,filter:'menus',term:'普通列表'}),formal)
  await f.call('directoryDiscard',{token:browse})
  await assert.rejects(f.call('directorySearch',search),/重新补查/)
  await assert.rejects(f.call('directoryDetail',details),/重新补查/)
})

test('本地补查只接收本次选定的源码目录，替换、超时和账号切换后不回退到正式目录',async t=>{
  const f=await deskFixture(t)
  await attach(f)
  const menu=await f.call('directoryPick',{kind:'menu',site})
  await assert.rejects(f.call('directoryBrowse',menu),/失效/)
  const pick=()=>f.call('directoryPick',{kind:'source'})
  const selected=await pick()
  await assert.rejects(f.call('directoryBrowse',{...selected,path:f.parent}),/仅支持/)
  await assert.rejects(f.session.actions.directoryBrowse({...selected,epoch:f.epoch},AbortSignal.abort()),{name:'AbortError'})
  await assert.rejects(f.call('directoryBrowse',selected),/失效/)
  const scan=async()=>(await f.call('directoryBrowse',await pick())).browse
  const search=(browse:unknown)=>f.call('directorySearch',{browse,filter:'pages',term:'Queue.csp'})
  const first=await scan()
  const second=await scan()
  for(const invalid of [null,'',undefined,'unavailable',first])await assert.rejects(search(invalid),/重新补查/)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  now+=14*60_000
  assert.equal((await search(second)).count,1)
  now+=14*60_000
  assert.equal((await search(second)).count,1)
  now+=15*60_000
  await assert.rejects(search(second),/重新补查/)
  const browse=await scan()
  const {epoch}=await f.call('saveSettings',{account:'另一账号',acceptor:'另一人',baseDir:f.baseDir})
  await assert.rejects(search(browse),/账号/)
  await assert.rejects(f.call('directorySearch',{browse,epoch,filter:'pages',term:'Queue.csp'}),/重新补查/)
})

test('同名同文件同参数的两条菜单保留各自标注',async t=>{
  const f=await deskFixture(t)
  await attach(f)
  const copy=structuredClone(sampleMenus)
  copy.push(['14',...copy[1].slice(1)])
  await workbook(f.parent,copy)
  await importRows(f.call,'menu')
  const term='列表显示检查提示'
  const result=await f.call('directorySearch',{site,term})
  await f.call('directoryNote',{id:result.rows[0].id,site,stamp:result.stamp,tags:['独立别称'],description:''})
  const next=await f.call('directorySearch',{site,term:'独立别称'})
  assert.equal(next.count,1)
  assert.equal(next.rows[0].id,result.rows[0].id)
})

test('授权组不能从菜单自动推定，Web 前缀只作用于已选网页，类名保持原样',async t=>{
  const x=await locatorFixture(t)
  await attach(x.f)
  await importRows(x.f.call,'source')
  await importRows(x.f.call,'menu')
  const first=await x.get()
  const {items,stamp}=await x.f.call('directorySuggest',{site,term:'临时入口'})
  assert.equal(items[0].permission,'组甲')
  const selection={id:items[0].id,stamp,files:[js,cls],prefix:'web/app'}
  const entry='web/app/'+page
  const proposal={entry,params:items[0].params,directory:selection}
  assert.equal((await x.suggest(first,proposal)).result.entry,'')
  await assert.rejects(x.suggest(first,{...proposal,directory:{...selection,prefix:'../web'}}),/前缀/)
  const checked=await x.suggest(first,{...proposal,permission:'组甲'})
  const plan=(await x.freeze(checked,{confirmed:true})).frozen!
  assert.deepEqual(plan.files,[entry,'web/app/'+js,cls])
})

test('目录候选必须明确选择，伪造依赖、错配参数与跨版本旧清单都不能用于取码',async t=>{
  const x=await locatorFixture(t)
  await attach(x.f)
  await importRows(x.f.call,'source')
  const summary=await importRows(x.f.call,'menu')
  // Eight rows point to Queue.csp, including an inherited disabled entry.
  // A repository match alone does not qualify a menu for a plan.
  assert.equal(summary.matched,8)
  const linked=await x.f.call('directorySearch',{site,filter:'linked'})
  assert.deepEqual(linked.rows.filter((r:any)=>r.usable).map((r:any)=>r.originalId).sort(),['11','2','3'])
  const first=await x.get()
  assert.equal(first.result.entry,'')
  const {items,stamp}=first.directory!
  const item=items[0]
  assert.equal(item.originalId,'2')
  const selection={id:item.id,stamp,files:[js,cls]}
  const proposal={entry:page,params:item.params,directory:selection}
  const unknown=await x.suggest(first,{...proposal,directory:{...selection,files:['csp/NotRelated.js']}})
  assert.equal(unknown.result.entry,'')
  const params=await x.suggest(first,{...proposal,params:'Model=1'})
  assert.equal(params.result.entry,'')
  const candidate=await x.suggest(first,proposal)
  assert.equal(candidate.result.firstRound,true)
  await assert.rejects(x.freeze(candidate),/核对/)
  const plan=(await x.freeze(candidate,{confirmed:true})).frozen!
  assert.deepEqual(plan.files,[page,js,cls])
  const handle={...x.h,planId:plan.id}
  await requirePlan(x.f.session,handle)
  await x.f.call('directoryNote',{site,id:item.id,stamp,description:'新证据',tags:[]})
  await assert.rejects(requirePlan(x.f.session,handle),/变|重新/)
  const latest=await x.get()
  assert.ok(latest.stale&&!latest.frozen)
  assert.equal(latest.result.entry,'')
})

test('即使本院样本解析出更多引用，目录模式也只取回入口和自主勾选的文件',async t=>{
  const x=await locatorFixture(t)
  await attach(x.f)
  await importRows(x.f.call,'source')
  await importRows(x.f.call,'menu')
  const before=await x.pick(await x.get(),{
    [page]:'<script src="Queue.js"></script>\n<script src="HospitalExtra.js"></script>',
    [js]:'const prepared=true',
    'csp/med/HospitalExtra.js':'const extra=true',
    'Root.js':'// other directory'
  })
  const {items,stamp}=before.directory!
  const directory={id:items[0].id,stamp,files:[js]}
  const view=await x.suggest(before,{entry:page,params:items[0].params,directory})
  assert.equal(view.result.files.find(f=>f.file.endsWith('HospitalExtra.js'))?.purpose,'reference')
  const plan=(await x.freeze(view,{confirmed:true})).frozen!
  assert.deepEqual(plan.files,[page,js])
  assert.ok(plan.result.files.find(f=>f.file===page)?.sha256)
})

test('菜单选定后只取勾选项，经隔离设备、真实落盘引擎，建档并打开工作副本',async t=>{
  const x=await setupRig(t)
  await attach(x.f)
  await importRows(x.f.call,'source')
  await importRows(x.f.call,'menu')
  const first=await x.get()
  const {items,stamp}=first.directory!
  const row=items[0]
  const candidate=await x.suggest(first,{entry:page,params:row.params,directory:{id:row.id,stamp,files:[js]}})
  const verified=await x.freeze(candidate,{confirmed:true})
  const plan=verified.frozen!
  assert.deepEqual(plan.files,[page,js])
  assert.deepEqual(x.state.puts,[])
  const targets=await x.prep(x.h,'prepareTargets')
  const targetId=targets.targets[0].id
  await x.prep(x.h,'prepareBind',{targetId})
  const result=await x.prep(x.h,'prepareStart',{targetId,reviewDigest:x.h.reviewDigest,planId:plan.id})
  assert.deepEqual(x.state.puts,[[page,js]],JSON.stringify(result.batches))
  assert.equal(result.ready,true,JSON.stringify(result.batches))
  assert.equal(x.state.opens[0],'frontend/'+page)
  assert.ok(result.root)
  assert.equal(await readFile(join(result.root!,'frontend',js),'utf8'),x.source.get(js))
  assert.equal((await x.f.call('recent')).rows.length,1)
})
