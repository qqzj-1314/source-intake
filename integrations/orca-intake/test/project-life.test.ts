import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join,basename,dirname} from 'node:path'
import {mkdir, readFile, readdir, rename, writeFile, symlink, link} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {deskFixture,readyDraft} from './desk-fixture'
import {resolveCase} from '../src/case-context'
import {ownerOf,rootOf} from '../src/prepare-core'
import {preparationStore,type Job} from '../src/prepare-store'
import {projectName,suggestedName,displayRoot} from '../src/project-name'
import {pathKey} from '../src/archive-disk'
import {siteSnapshot} from '../src/gateway-target'
import {openState} from '../src/local'
import type {CaseRow} from '../src/case-types'

const identify=(r:CaseRow)=>({archiveId:r.archiveId,version:r.version})
const reset=(r:CaseRow)=>({...identify(r),workspaceStamp:r.workspaceStamp,key:r.key,projectName:r.projectName,confirmed:true})
const confirm=(r:CaseRow,token:string)=>({...identify(r),token,confirmed:true})
type Desk=Awaited<ReturnType<typeof deskFixture>>
const file=(f:Desk)=>f.call<CaseRow>('file',f.handle)
async function discard(f:Desk,r:CaseRow){
  const p=await f.call('discardPreview',identify(r))
  return f.call<CaseRow>('discardArchive',confirm(r,p.token))
}

test('项目目录按标题命名，手工可编辑，预览、自动建档和网关使用相同路径',async t=>{
  const f=await deskFixture(t)
  const name='会诊查询全年数据'
  const target=join(f.baseDir,f.hospital,name)
  assert.equal(displayRoot(f.baseDir,f.hospital,name),target)
  const c=await resolveCase(f.session,{...f.handle,projectName:name})
  assert.equal(rootOf(c),target)
  assert.equal(siteSnapshot({root:target,baseDir:f.baseDir,hospital:f.hospital,campus:'',version:'V1'}).root,target)
  assert.throws(()=>siteSnapshot({root:target,baseDir:f.baseDir,hospital:'其他医院',campus:'',version:'V1'}))
  for(const projectName of ['','..','../../cases','x\\y','a:b','CON','COM1.txt','LPT²','文件.','项目\u202e名','木'.repeat(81),22])
    await assert.rejects(f.call('file',{...f.handle,projectName}),/项目名称/)
  assert.equal(existsSync(f.baseDir),false)
  const saved=await f.call('file',{...f.handle,projectName:name})
  assert.equal(saved.root,target)
  assert.equal(saved.projectName,name)
  assert.equal(saved.workspace,undefined)
  assert.equal(suggestedName('会诊 / 统计:*导出?'), '会诊 统计 导出')
  assert.equal(projectName(undefined,'nul.txt'),'_nul.txt')
  const blank=await f.call('manual',{title:'手工项目',hospital:f.hospital})
  const manual=await f.call('file',{key:blank.key,hospital:f.hospital})
  assert.equal(basename(manual.root),'手工项目')
  assert.match(manual.info.number,/^MANUAL-/)
  assert.equal((await f.call('recent')).rows.length,2)
})

test('删除整份本地项目后待处理仍保留原文、附件和历史，重建同名目录不复用旧核对',async t=>{
  const f=await deskFixture(t)
  f.info.attachments=[{id:'png',name:'标注.png',sourceNumber:f.info.number,state:'pending',critical:false}]
  const before=await f.call('file',{...await f.select(),selected:['png']})
  const h={...identify(before),key:before.key,hospital:f.hospital,epoch:f.epoch}
  const a=await f.get(h)
  assert.equal((await f.store(a,readyDraft(a),h)).revision,1)
  const local=join(before.root,'自己写的文件.js')
  await writeFile(local,'保留的手工修改')
  const link=await f.call('detail',{number:f.info.number})
  const preview=await f.call('discardPreview',identify(before))
  assert.equal(preview.root,before.root)
  assert.equal(preview.missing,false)
  assert.ok(existsSync(local))
  assert.deepEqual((await f.call('recent',{pending:true})).rows,[])
  const pending=await f.call('discardArchive',confirm(before,preview.token))
  assert.equal(existsSync(before.root),false)
  assert.equal(pending.workspace,'pending')
  assert.equal(dirname(dirname(pending.recycledTo)),join(f.baseDir,'.工作台回收站'))
  assert.equal(await readFile(join(pending.recycledTo,basename(local)),'utf8'),'保留的手工修改')
  assert.deepEqual((await f.call('recent')).rows,[])
  assert.equal((await f.call('recent',{pending:true})).rows[0].info.summary,f.info.summary)
  assert.equal((await f.call('search')).rows[0].workspace,'pending')
  assert.equal((await f.call('detail',{number:f.info.number})).workspace,'pending')
  await assert.rejects(f.call('file',{key:link.key,hospital:f.hospital}))
  await assert.rejects(f.call('discardArchive',confirm(before,preview.token)))
  await assert.rejects(f.get(h))
  await f.restart()
  const old=(await f.call('recent',{pending:true})).rows[0]
  const after=await f.call('refile',reset(old))
  assert.equal(after.version,1)
  assert.notEqual(after.archiveId,before.archiveId)
  assert.equal(after.root,before.root)
  assert.deepEqual((await readdir(after.root)).sort(),['requirements','需求说明.md','附件','补充说明.md'].sort())
  assert.equal((await f.call('recent')).rows.length,1)
  assert.equal((await f.call('recent',{pending:true})).rows.length,0)
  const {archive}=await f.session.state(f.epoch)
  for(const id of [before.archiveId,after.archiveId])
    assert.deepEqual(Buffer.from(await archive.readAttachment(id,1,'png')),f.source.file)
  assert.equal((await archive.get(before.archiveId,1)).info.summary,f.info.summary)
  const fresh={...h,...identify(after),key:after.key}
  const current=await f.get(fresh)
  assert.equal(current.revision,0)
  assert.deepEqual(current.history,[])
  assert.equal((await f.get(await f.select())).revision,0)
  await assert.rejects(f.call('refile',reset(old)))
  await assert.rejects(f.get(h))
  const again=await discard(f,after)
  const redo=await f.call('refile',reset(again))
  assert.equal(redo.root,before.root)
  assert.notEqual(redo.archiveId,after.archiveId)
  assert.equal((await archive.list('all')).length,1)
  assert.equal(await readFile(join(pending.recycledTo,basename(local)),'utf8'),'保留的手工修改')
})

test('旧版目录连医院父目录一起移走后可直接按标题重新建档，保留移走的文件',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  const old=join(f.baseDir,f.hospital,'2101-89abcdef0123')
  await rename(r.root!,old)
  const db=await openState(f.home)
  try{db.prepare('UPDATE intake_archives SET root=?,path_key=? WHERE id=?').run(old,pathKey(old),r.archiveId!)}
  finally{db.close()}
  let row=(await f.call('recent')).rows[0]
  assert.equal(row.workspace,undefined)
  assert.equal(row.root,old)
  const away=join(f.parent,'已移走')
  await rename(dirname(old),away)
  row=(await f.call('recent')).rows[0]
  assert.equal(row.workspace,'missing')
  assert.equal(row.projectName,f.info.title)
  assert.ok(!existsSync(dirname(old)))
  const next=await f.call('refile',reset(row))
  assert.equal(next.root,join(f.baseDir,f.hospital,f.info.title))
  assert.ok(existsSync(join(away,basename(old),'需求说明.md')))
  assert.equal(existsSync(old),false)
  assert.equal(existsSync(join(f.baseDir,'.工作台回收站')),false)
  assert.equal((await f.call('recent')).rows.length,1)
  assert.equal((await f.call('recent',{pending:true})).rows.length,0)
})

test('目录已手工删除时只重置状态，若同名位置已有其他项目必须改名',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  await rename(r.root!,join(f.parent,'原目录备份'))
  const preview=await f.call('discardPreview',identify(r))
  assert.equal(preview.missing,true)
  const p=await f.call('discardArchive',confirm(r,preview.token))
  assert.equal(p.workspace,'pending')
  assert.equal(p.recycledTo,undefined)
  assert.ok(!existsSync(join(f.baseDir,'.工作台回收站')))
  await mkdir(r.root!)
  await writeFile(join(r.root!,'外部'),'另一个项目')
  await assert.rejects(f.call('refile',reset(p)),/目录已存在/)
  await assert.rejects(f.call('refile',{...reset(p),projectName:'..'}),/项目名称/)
  await assert.rejects(f.call('refile',{...reset(p),confirmed:false}))
  assert.equal((await f.call('recent',{pending:true})).rows.length,1)
  const next=await f.call('refile',{...reset(p),projectName:'重做版'})
  assert.equal(next.root,join(f.baseDir,f.hospital,'重做版'))
  assert.equal(await readFile(join(r.root!,'外部'),'utf8'),'另一个项目')
})

test('删除必须逐单确认，拒绝跨单、跨窗口、参数混入、复用和失效的确认',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  const sibling=await f.call('manual',{title:'其他工作',hospital:f.hospital,number:'222'})
  const other=await f.call('file',{key:sibling.key,hospital:f.hospital})
  const token=async()=>(await f.call('discardPreview',identify(r))).token
  for (const extra of [{confirmed:false},{root:other.root},{path:r.root},{archiveId:other.archiveId},{version:2},{epoch:'outdated'}]){
    const approval=await token()
    await assert.rejects(f.call('discardArchive',{...confirm(r,approval),...extra}))
    await assert.rejects(f.call('discardArchive',confirm(r,approval)))
  }
  const window=f.start()
  try{
    await assert.rejects(window.actions.discardArchive({...confirm(r,await token()),epoch:f.epoch}))
  }finally{await window.close()}
  const expired=await token()
  const future=Date.now()+121_000
  const now=t.mock.method(Date,'now',()=>future)
  await assert.rejects(f.call('discardArchive',confirm(r,expired)))
  now.mock.restore()
  const stale=await token()
  await writeFile(join(r.root!,'还在编辑'),'刚写的')
  await assert.rejects(f.call('discardArchive',confirm(r,stale)),/变化/)
  assert.equal((await f.call('recent')).rows.length,2)
  assert.ok(existsSync(other.root))
  assert.ok(existsSync(r.root!))
  const approved=await token()
  const results=await Promise.allSettled([1,2].map(()=>f.call('discardArchive',confirm(r,approved))))
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
  assert.equal((await f.call('recent')).rows[0].archiveId,other.archiveId)
  assert.ok(existsSync(other.root))
})

test('拒绝替换目录、失效归属标记、硬链接与回收站重定向，保留所有原文件',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  const original=join(f.parent,'原项目')
  const doc=join(r.root!,'需求说明.md')
  const bytes=await readFile(doc)
  const p=await f.call('discardPreview',identify(r))
  await rename(r.root!,original)
  await mkdir(r.root!)
  await writeFile(doc,'这个位置换了其他内容')
  await assert.rejects(f.call('discardArchive',confirm(r,p.token)))
  await assert.rejects(f.call('discardPreview',identify(r)),/归属/)
  assert.equal((await f.call('recent')).rows[0].workspace,'blocked')
  assert.equal(await readFile(doc,'utf8'),'这个位置换了其他内容')
  await rename(r.root!,join(f.parent,'其他项目'))
  await symlink(original,r.root!,'junction')
  await assert.rejects(f.call('discardPreview',identify(r)),/归属/)
  await rename(r.root!,join(f.parent,'链接测试'))
  await rename(original,r.root!)
  const external=join(f.parent,'外部')
  await mkdir(external)
  await symlink(external,join(f.baseDir,'.工作台回收站'),'junction')
  await assert.rejects(discard(f,r),/归属/)
  assert.deepEqual(await readdir(external),[])
  await link(doc,join(external,'硬链接'))
  await assert.rejects(f.call('discardPreview',identify(r)),/归属/)
  assert.deepEqual(await readFile(doc),bytes)
  assert.equal((await f.call('recent',{pending:true})).rows.length,0)
})

test('移动后登记失败时原子退回项目，保留最近处理和原路径',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  const doc=join(r.root!,'需求说明.md')
  const bytes=await readFile(doc)
  const db=await openState(f.home)
  try{
    db.exec("CREATE TRIGGER simulated_failure BEFORE INSERT ON intake_retired BEGIN SELECT RAISE(ABORT,'test'); END")
  }finally{db.close()}
  await assert.rejects(discard(f,r))
  assert.equal((await f.call('recent')).rows[0].archiveId,r.archiveId)
  assert.deepEqual(await readFile(doc),bytes)
  assert.equal((await f.call('recent',{pending:true})).rows.length,0)
})

test('进行中的项目和待对账批次不会被删除或重置',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  const c=await resolveCase(f.session,{...identify(r),key:r.key,epoch:f.epoch,hospital:f.hospital})
  const store=preparationStore(f.home,ownerOf(c))
  for (const job of [{state:'applying'},{state:'waiting'},{state:'opening'},{state:'uncertain'},
      {state:'staged',ack:'unknown'},{state:'submitting'},{state:'reverting'}]){
    const data=await store.read()
    data.jobs=[job as Job]
    await store.save(data,'test')
    await assert.rejects(discard(f,r),/批次/)
    assert.ok(existsSync(r.root!))
  }
  await rename(r.root!,join(f.parent,'移走'))
  const gone=(await f.call('recent')).rows[0]
  await assert.rejects(f.call('refile',reset(gone)),/批次/)
  const data=await store.read()
  data.jobs=[{state:'opened'} as Job]
  await store.save(data,'test')
  const fresh=await f.call('refile',reset(gone))
  const next=await resolveCase(f.session,{...c.handle,...identify(fresh),key:fresh.key})
  assert.notEqual(ownerOf(c),ownerOf(next))
  assert.equal(c.practiceId,next.practiceId)
  assert.equal((await preparationStore(f.home,ownerOf(next)).read()).jobs.length,0)
  assert.equal((await store.read()).jobs.length,1)
})

test('重新建档失败不会留下空项目或丢失上一条待处理，BOS 预览可另选最新材料',async t=>{
  const f=await deskFixture(t)
  const before=await file(f)
  const pending=await discard(f,before)
  const db=await openState(f.home)
  try{
    db.exec("CREATE TRIGGER reject_snapshot BEFORE INSERT ON intake_versions BEGIN SELECT RAISE(ABORT,'test'); END")
    await assert.rejects(f.call('refile',reset(pending)))
    assert.equal(existsSync(before.root!),false)
    assert.equal((await f.call('recent',{pending:true})).rows[0].archiveId,before.archiveId)
    db.exec('DROP TRIGGER reject_snapshot')
  }finally{db.close()}
  f.info.bosStatus='活动'
  f.info.summary='重新核对后的需求目标'
  f.info.attachments=[{id:'new',name:'更新.txt',sourceNumber:f.info.number,state:'pending',critical:true}]
  const prev=await f.call('detail',{number:f.info.number})
  assert.equal(prev.workspace,'pending')
  await assert.rejects(f.call('refile',{...reset(prev),selected:['unknown']}),/附件/)
  const saved=await f.call('refile',{...reset(prev),selected:['new']})
  assert.equal(saved.info.summary,f.info.summary)
  assert.equal(saved.info.bosStatus,'活动')
  assert.equal(saved.info.attachments[0].state,'stored')
  assert.equal((await f.call('search',{statusFilter:'work'})).rows[0].archiveId,saved.archiveId)
  assert.equal((await f.call('recent',{pending:true})).rows.length,0)
})

test('不同账号与其他窗口不能删除或重复重建同一份档案，过期预览不会绑定新项目',async t=>{
  const f=await deskFixture(t)
  const r=await file(f)
  const {archive,identity}=await f.session.state(f.epoch)
  const {createArchive}=await import('../src/archive')
  const other=createArchive(f.home,{...identity.profile,scope:'另一账号'})
  await assert.rejects(other.inspect(r.archiveId!,1))
  await assert.rejects(other.discard(r.archiveId!,1,r.workspaceStamp!))
  const w=f.start()
  try{
    const old=await w.actions.detail({number:f.info.number,epoch:f.epoch}) as CaseRow
    const otherPreview=await w.actions.discardPreview({...identify(r),epoch:f.epoch}) as {token:string}
    const p=await discard(f,r)
    const attempts=await Promise.allSettled([w.actions.refile({...reset(p),epoch:f.epoch}),f.call('refile',reset(p))])
    assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
    await assert.rejects(w.actions.file({key:old.key,epoch:f.epoch,hospital:f.hospital}))
    await assert.rejects(w.actions.discardArchive({...confirm(r,otherPreview.token),epoch:f.epoch}))
    const active=await archive.list('all')
    assert.equal(active.length,1)
    assert.notEqual(active[0].id,r.archiveId)
    assert.ok(existsSync(active[0].root))
  }finally{await w.close()}
})

test('实际导入后同名重建，不沿用设备、冻结范围、导入批次或工作副本，回收站保留修改',async t=>{
  const {setupRig}=await import('./prepare-rig')
  const {js}=await import('./prepare-cases')
  const x=await setupRig(t)
  const f=x.f
  const projectName='会诊历史查询改造'
  const request=await x.authorize(js,[js],{...x.h,projectName})
  const ready=await request.start()
  assert.equal(ready.ready,true,JSON.stringify(ready.batches.map(x=>x.message)))
  const r=(await f.call('recent')).rows[0]
  assert.equal(r.root,join(f.baseDir,f.hospital,projectName))
  const rel=join('frontend',js)
  await writeFile(join(r.root,rel),'编辑后的工作副本')
  const p=await discard(f,r)
  assert.equal(await readFile(join(p.recycledTo,rel),'utf8'),'编辑后的工作副本')
  const next=await f.call('refile',reset(p))
  assert.equal(next.root,r.root)
  assert.equal(existsSync(join(next.root,rel)),false)
  const h={...ready.handle,key:next.key,...identify(next)}
  await assert.rejects(x.prep(ready.handle,'prepareRevert',{batch:ready.batches[0].id,confirmed:true}))
  const blank=await x.prep(h)
  assert.equal(blank.targetId,undefined)
  assert.equal(blank.ready,false)
  assert.deepEqual(blank.batches,[])
  assert.deepEqual(blank.local,[])
  assert.equal((await f.get(h)).revision,0)
  await assert.rejects(x.prep(h,'prepareStart',request.params))
  assert.equal(x.state.puts.length,1)
  assert.equal(await readFile(join(p.recycledTo,rel),'utf8'),'编辑后的工作副本')
})
