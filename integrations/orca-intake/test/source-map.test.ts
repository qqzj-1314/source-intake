import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {directoryActions} from '../src/directory'
import {directoryStore} from '../src/directory-db'
import {indexSource} from '../src/directory-input'
import {teamPages,teamReports} from '../src/directory-map'
import {teamOrigin} from '../src/directory-team'
import type {Batch,DirectoryPage} from '../src/directory-types'
import type {SourceMapPage as Page,SourceMapRow as Row} from '../src/source-map-types'
import {deskFixture} from './desk-fixture'

const root='src/frontend/emnur/'
const entry=root+'csp/dhcem.patchecklev.hisui.csp'
const order=root+'csp/dhcem.nurorder.csp'
const script=root+'scripts/dhcnewpro/dhcem/nurmain.hisui.js'
const report='DHCEM_NoVisit.raq'
const template='file-center/report-files/newpro/DHCCReport/reportFiles/'+report
const edit=({id,area,caption,terms,ids,description,tags}:Row)=>({id,area,caption,terms,ids,description,tags})
function row(page:Page,path=entry){
  const found=page.rows.find(r=>r.path===path)
  assert.ok(found,path)
  return found
}

function source(title:string):Batch{
  const stats={rows:5,pages:3,distinct:3,reports:1,disabled:0,unresolved:0,skipped:0,utf16:0,undecoded:0}
  const rows=[entry,order,script,root+'csp/outside.csp'].map(path=>
    indexSource(path,Buffer.from(path===script?'const v=1':'<title>'+title+'</title>'),stats))
  rows.push({id:'s-report',kind:'source',path:template,name:report,file:'',report,code:'',params:'',
    permission:'',state:'report',flags:[]})
  return {kind:'source',origin:teamOrigin,rows,stats}
}

async function fixture(t:TestContext,indexed=true){
  const f=await deskFixture(t)
  const attach=()=>Object.assign(f.session.actions,directoryActions(f.session))
  attach()
  const rebuild=async(title:string,epoch=f.epoch)=>{
    const {identity}=await f.session.state(epoch)
    const store=directoryStore(f.home,identity.profile.scope)
    await store.apply({batch:source(title),stamp:await store.stamp()})
  }
  if(indexed)await rebuild('原页面')
  const list=(params={})=>f.call<Page>('sourceMapList',params)
  const whole=async(epoch=f.epoch)=>{
    const first=await list({epoch})
    while(first.rows.length<first.total){
      const next=await list({epoch,stamp:first.stamp,offset:first.rows.length})
      assert.ok(next.rows.length)
      assert.equal(next.stamp,first.stamp)
      assert.equal(next.total,first.total)
      assert.equal(next.reference,first.reference)
      first.rows.push(...next.rows)
    }
    return first
  }
  const save=(stamp:string,edits:unknown[],epoch=f.epoch)=>f.call<{stamp:string;changed:number}>('sourceMapSave',{stamp,edits,epoch})
  const search=(term:string,filter='source')=>f.call<DirectoryPage>('directorySearch',{term,filter})
  return {f,attach,rebuild,list,whole,save,search}
}

test('159 内置参考菜单 ID 在所有页面和报表之间唯一',()=>{
  const owners=new Map<number,string>()
  for(const [path,item] of [...teamPages,...teamReports])for(const id of item.ids){
    assert.ok(!owners.has(id),id+' 重复出现在 '+owners.get(id)+' 和 '+path)
    owners.set(id,path)
  }
})

test('新账号可翻完整张内置地图，参考文件不进入源码目录和医院取码候选',async t=>{
  const {f,whole,search}=await fixture(t,false)
  const map=await whole()
  assert.equal(map.reference,true)
  assert.equal(map.origin,'内置参考地图')
  assert.equal(map.total,832)
  assert.equal(map.rows.length,map.total)
  assert.equal(new Set(map.rows.map(r=>r.path)).size,map.total)
  assert.equal(map.rows.filter(r=>r.type==='CSP').length,208)
  assert.equal(map.rows.filter(r=>r.state==='report').length,43)
  assert.ok(map.rows.every(r=>!r.hash&&!r.description&&!r.tags.length&&['reference','report'].includes(r.state)))
  const blood=row(map,root+'csp/dhcem.bloodline.csp')
  assert.deepEqual(blood.ids,[60335])
  assert.equal(blood.caption,'采血排队')
  assert.equal((await f.call('directoryOverview')).source,undefined)
  assert.equal((await search('60335','team')).count,0)
  const params={site:{hospital:f.hospital,campus:'',version:'V1'},term:blood.caption}
  assert.deepEqual((await f.call('directorySuggest',params)).items,[])
  await assert.rejects(f.call('directorySuggest',{...params,preferred:blood.id}))
})

test('内置图的修改按账号隔离，冲突回滚，索引同路径后沿用修改并使旧分页失效',async t=>{
  const {f,list,whole,save,rebuild,search}=await fixture(t,false)
  const initial=await whole(),base=edit(row(initial))
  const change={...base,caption:'分级页面甲',terms:['自定义别名'],description:'合成说明',tags:['甲标签']}
  await assert.rejects(save(initial.stamp,[{...change,ids:[60335]}]),/60335/)
  assert.deepEqual(edit(row(await whole())),base)
  const saved=await save(initial.stamp,[change])
  assert.equal(saved.changed,1)
  assert.notEqual(saved.stamp,initial.stamp)
  await assert.rejects(list({stamp:initial.stamp,offset:1}))
  await assert.rejects(save(initial.stamp,[base]))
  assert.deepEqual(edit(row(await whole())),change)
  assert.equal((await search('自定义别名','team')).count,0)
  await rebuild('原页面')
  await assert.rejects(list({stamp:saved.stamp,offset:1}))
  const indexed=await list()
  assert.ok(!indexed.reference)
  assert.equal(indexed.total,4)
  assert.notEqual(row(indexed).id,base.id) // A reference cannot stand in for a scanned file.
  assert.deepEqual(edit(row(indexed)),{...change,id:row(indexed).id})
  assert.equal((await search('自定义别名','team')).rows[0]?.id,row(indexed).id)
  const {epoch}=await f.call('saveSettings',{baseDir:f.baseDir,account:'另一账号',acceptor:'测试人'})
  const second=await whole(epoch)
  assert.equal(second.reference,true)
  assert.deepEqual(edit(row(second)),base)
  await assert.rejects(save(saved.stamp,[change],epoch))
})

test('查看内置地图不改变其他项目索引范围',async t=>{
  const {f,whole,list}=await fixture(t,false)
  const first=await whole()
  const {identity}=await f.session.state(f.epoch)
  const store=directoryStore(f.home,identity.profile.scope)
  const batch={...source('项目页面'),origin:'独立项目'}
  await store.apply({batch,stamp:await store.stamp()})
  const project=await list()
  assert.ok(!project.reference)
  assert.equal(project.origin,batch.origin)
  assert.equal(project.total,batch.rows.length)
  assert.ok(row(project,root+'csp/outside.csp'))
  await assert.rejects(list({stamp:first.stamp,offset:1}))
})

test('源码地图仅列本组文件，批量修改同步检索，重启和重新索引后保留，恢复映射不清空标注',async t=>{
  const {f,attach,rebuild,list,save,search}=await fixture(t)
  const before=await list(),original=row(before)
  assert.equal(before.origin,teamOrigin)
  assert.equal(before.total,4)
  assert.deepEqual(before.rows.map(r=>r.path).sort(),[entry,order,script,template].sort())
  assert.deepEqual((await list({offset:2,stamp:before.stamp})).rows,before.rows.slice(2))
  assert.deepEqual(original.ids,[55325,62095])
  assert.equal(original.custom,false)
  assert.equal((await search('紫藤工作台','team')).count,0)
  const page={...edit(original),area:'分级管理',caption:'紫藤工作台',terms:['青松入口'],ids:[55325,98765],
    description:'合成的业务说明',tags:['专用标注']}
  const js={...edit(row(before,script)),area:'执行',caption:'执行脚本',terms:['银杉脚本']}
  const form={...edit(row(before,template)),caption:'未就诊人数',terms:['白杨报表']}
  const saved=await save(before.stamp,[page,js,form])
  assert.equal(saved.changed,3)
  assert.notEqual(saved.stamp,before.stamp)
  for(const term of ['紫藤工作台','青松入口','98765'])assert.equal((await search(term,'team')).rows[0]?.id,page.id)
  assert.equal((await search('62095','team')).count,0)
  assert.equal((await search('银杉脚本')).rows[0]?.id,js.id)
  assert.equal((await search('白杨报表','reports')).rows[0]?.id,form.id)
  assert.equal((await search('专用标注','notes')).rows[0]?.description,page.description)
  const unchanged=await save(saved.stamp,[page,js])
  assert.equal(unchanged.changed,0)
  assert.equal(unchanged.stamp,saved.stamp)
  await f.restart()
  attach()
  assert.deepEqual(edit(row(await list())),page)
  await rebuild('更新后的页面')
  const rebuilt=await list()
  assert.notEqual(rebuilt.stamp,saved.stamp)
  assert.deepEqual(edit(row(rebuilt)),page)
  assert.deepEqual(edit(row(rebuilt,script)),js)
  assert.deepEqual(edit(row(rebuilt,template)),form)
  assert.equal(row(rebuilt).custom,true)
  await save(rebuilt.stamp,[{id:page.id,reset:true}])
  const reset=await list()
  assert.deepEqual(edit(row(reset)),{...edit(original),description:page.description,tags:page.tags})
  assert.equal(row(reset).custom,false)
  assert.equal((await search('62095','team')).rows[0]?.id,page.id)
  await save(reset.stamp,[edit(original)])
  assert.equal((await search('专用标注','notes')).count,0)
})

test('源码地图按编号保留参考参数，删除编号时同步清除对应参数',async t=>{
  const {list,save}=await fixture(t)
  const before=await list(),item=row(before,order)
  assert.deepEqual(item.variants,['59849 · SwitchSysPat=Y'])
  const changed={...edit(item),caption:'合成诊疗'}
  await save(before.stamp,[changed])
  const updated=await list()
  assert.deepEqual(row(updated,order).variants,item.variants)
  await save(updated.stamp,[{...changed,ids:[98765]}])
  assert.deepEqual(row(await list(),order).variants,[])
})

test('批量保存按最终归属检查参考 ID，拒绝冲突及只读字段篡改，允许互换编号并手改参数',async t=>{
  const {list,save,search}=await fixture(t)
  const before=await list(),a=edit(row(before)),b=edit(row(before,order))
  const first={...a,ids:b.ids,variants:['59849 · Model=2&EmType=Nur'],description:'已互换'}
  const second={...b,ids:a.ids,variants:['55325 · 动态参数']}
  await assert.rejects(save(before.stamp,[first,{...b,caption:'仍占用原编号'}]),/59849/)
  await assert.rejects(save(before.stamp,[{...a,ids:row(before,template).ids}]),/57266/)
  await assert.rejects(save(before.stamp,[{...a,ids:[55325,55325]}]),/重复/)
  for(const field of [{path:script},{file:'csp/outside.csp'},{canEditIds:true},{hash:'伪造'}]){
    await assert.rejects(save(before.stamp,[first,{...second,...field}]),/可编辑字段/)
  }
  assert.deepEqual(await list(),before)
  const saved=await save(before.stamp,[first,second])
  assert.equal(saved.changed,2)
  const after=await list()
  for(const [path,expected] of [[entry,first],[order,second]] as const){
    const item=row(after,path)
    assert.deepEqual({...edit(item),variants:item.variants},expected)
    for(const id of expected.ids)assert.equal((await search(String(id),'team')).rows[0]?.id,item.id)
  }
  await assert.rejects(save(saved.stamp,[{id:a.id,reset:true}]),/55325/)
  assert.deepEqual(await list(),after)
})

test('重新索引时原缺失页面恢复，若与已编辑编号冲突则保留原索引',async t=>{
  const {f,list,save,rebuild}=await fixture(t)
  const {identity}=await f.session.state(f.epoch)
  const store=directoryStore(f.home,identity.profile.scope)
  const partial=source('部分页面')
  partial.rows=partial.rows.filter(r=>r.path!==order)
  partial.stats.rows--
  await store.apply({batch:partial,stamp:await store.stamp()})
  const before=await list()
  await save(before.stamp,[{...edit(row(before)),ids:[59849]}])
  const current=await list()
  await assert.rejects(rebuild('全部页面'),/59849/)
  assert.deepEqual(await list(),current)
})

test('源码地图拒绝伪造文件、非法字段和越权编号，整批回滚并保持版本',async t=>{
  const {list,save}=await fixture(t)
  const before=await list(),item=edit(row(before)),other=edit(row(before,order))
  const valid={...item,caption:'不应写入',description:'不应保存',tags:['未提交']}
  for(const invalid of [
    {...other,id:'s-missing'}, {...other,caption:''}, {...other,area:''}, {...other,ids:[-1]},
    {...other,ids:[1.5]}, {...other,terms:[true]}, {...other,description:'token=synthetic'},
    {...other,variants:['99999 · Model=1']}, {...edit(row(before,script)),ids:[98765]},
    {...edit(row(before,template)),ids:[]}
  ]){
    await assert.rejects(save(before.stamp,[valid,invalid]),JSON.stringify(invalid))
    assert.deepEqual(await list(),before)
  }
})

test('目录标注使旧分页和编辑失效，切换账号后同路径文件的映射与标注隔离',async t=>{
  const {f,list,save,rebuild}=await fixture(t)
  const before=await list(),item=edit(row(before))
  await f.call('directoryNote',{stamp:before.stamp,id:item.id,description:'新标注',tags:['甲']})
  await assert.rejects(list({offset:1,stamp:before.stamp}))
  await assert.rejects(save(before.stamp,[{...item,caption:'过期修改'}]))
  const next=await list()
  assert.equal(row(next).description,'新标注')
  const saved=await save(next.stamp,[{...edit(row(next)),caption:'甲账号专用'}])
  const {epoch}=await f.call('saveSettings',{baseDir:f.baseDir,account:'另一账号',acceptor:'测试人'})
  await assert.rejects(list())
  await rebuild('原页面',epoch)
  const second=await list({epoch})
  assert.deepEqual(edit(row(second)),item)
  await assert.rejects(save(saved.stamp,[{...item,caption:'跨账号修改'}],epoch))
  assert.deepEqual(await list({epoch}),second)
})
