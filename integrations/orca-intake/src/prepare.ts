import path from 'node:path'
import {digest,field} from './profile'
import {integer} from './case-context'
import type {Intake,Params} from './intake'
import type {RawSource} from './prepare-types'
import {activeTask,jobOf,newJob,prepSession,siteOf,siteHash,invalidated,openable,type Dependencies,type PrepRun} from './prepare-core'
import {directoryStore} from './directory-db'
import {directoryQuery} from './directory-query'
import {safeFile} from './locator-graph'
import {conflicts,describeSource,readSelection,sameName} from './prepare-files'
import {listDevices,pollJob,startJob,submitJob,supplement} from './prepare-remote'
import {importBatch,openBatch,revertBatch} from './prepare-import'

function localRevision(run:PrepRun,p:Params){
  if(integer(p.revision,'选源版本')!==run.data.revision||run.c.material!==run.data.material)
    throw Error('材料或已选文件有变化，请刷新后检查清单。')
}
async function appendLocal(run:PrepRun,raw:RawSource[]){
  const current=run.data.material===run.c.material?run.data.local:[]
  const result=[...current]
  let duplicates=0
  for(const src of raw){
    const meta=describeSource(src)
    if(!path.isAbsolute(meta.origin))throw Error('缺少本机选择记录，不能添加。')
    const old=result.find(i=>i.sha256===meta.sha256)
    if(old&&!result.some(i=>sameName(i.file,meta.file)&&i.sha256!==meta.sha256)){duplicates++;continue}
    if(!result.some(i=>i.sha256===meta.sha256&&i.file===meta.file))result.push(meta)
  }
  if(result.length>40||result.reduce((n,i)=>n+i.bytes,0)>16*1024*1024)
    throw Error('本批不能超过 40 个文件或 16 MiB。原选择已保留。')
  await run.refresh()
  run.data.local=result
  run.data.material=run.c.material
  run.data.directory=path.dirname(raw[raw.length-1].origin)
  await run.save('local-append',undefined,raw)
  if(duplicates)run.message='已忽略 '+duplicates+' 个内容相同的重复文件。'
}
async function importLocal(run:PrepRun,p:Params){
  const {data}=run
  const entry=field(p.entry,'入口文件',360,true)
  const id=digest(JSON.stringify(['local',run.c.identity.profile.scope,run.c.caseKey,run.c.material,p.revision,entry]))
  if(data.jobs.some(j=>j.id===id)){run.message='本批已经登记，请查看原批次。';return}
  localRevision(run,p)
  if(!data.local.some(x=>x.file===entry))throw Error('请从已选文件中指定入口。')
  const issues=conflicts(data.local)
  if(issues.length)throw Error(issues[0])
  if(data.jobs.some(j=>activeTask(j)||j.ack==='unknown'||['opening','applying','reverting'].includes(j.state)))throw Error('本单另有未核实的原任务或写入操作，请先恢复。')
  await run.ensureFiled()
  const job=newJob(run.c,id,'local',entry,data.local.map(x=>x.file))
  job.files=data.local
  job.state='staged'
  data.jobs.unshift(job)
  data.local=[]
  await run.save('stage-local',job)
  run.checkpoint('afterStage',job)
  await importBatch(run,job)
}
async function resume(run:PrepRun,p:Params){
  const job=jobOf(run.data,p.batch)
  if(activeTask(job)||job.ack==='unknown')return pollJob(run,job)
  if(['imported','opening'].includes(job.state))return openBatch(run,job)
  if(['applying','staged'].includes(job.state))return importBatch(run,job)
  if(['offline','draft'].includes(job.state)&&job.kind==='hospital'&&!job.context)return submitJob(run,job)
  if(job.state==='reverting'&&job.prepared){
    await run.guard(job,false)
    const r=await run.deps.importer.reconcile(job.prepared)
    if(r?.status==='reverted'){
      job.state='reverted'
      job.receipt=r
      job.message='已核实本批撤销完成。'
    }else{
      job.state='blocked'
      if(r)job.receipt=r
      job.message='未能确认全部撤销，请保留现场并核对。没有重复移动文件。'
    }
    await run.save('check-revert',job)
    return
  }
  run.message='现有批次未重复执行，请查看状态和原件。'
}

// A recommendation, a selected file or an import alone is never a training example.
// Bind the user's confirmation to a fresh local diff and a specific approved review.
async function changedFile(r:PrepRun,p:Params){
  const job=jobOf(r.data,p.batch)
  if(!openable(job,r.c)||invalidated(job,r.data)||!['imported','opened'].includes(job.state))return
  const review=await r.review()
  if(!review.digest||review.stale||!review.assessment.development.length)return
  const site=siteOf(r.c,review)
  if(!site.hospital||!site.version||job.kind==='hospital'&&
    (job.reviewDigest!==review.digest||!job.binding||siteHash(site)!==siteHash(job.binding.site)))return
  return {store:directoryStore(r.session.home,r.c.identity.profile.scope),site,job,review:review.digest}
}

export function preparationActions(session:Intake,deps:Dependencies):Intake['actions']{
  const run=prepSession(session,deps)
  function action(op:(r:PrepRun,p:Params)=>Promise<void>):Intake['actions'][string]{
    return (p,signal)=>run(p,signal,true,async r=>{await op(r,p);return r.view()})
  }
  return {
    prepareGet:(p,s)=>run(p,s,false,r=>r.view()),
    prepareRead:(p,s)=>run(p,s,false,async r=>{
      if(!p.batch&&r.data.material!==r.c.material)throw Error('材料已改变，请重新选择。')
      const view=await readSelection(r.store,r.data,p,deps.importer)
      if(p.mode==='diff'&&safeFile(view.file)){
        const ctx=await changedFile(r,p)
        if(ctx){
          const {store,site,job,review}=ctx
          const recorded=await store.recorded(site,r.c.practiceId,job.id,view.file)
          if(recorded||view.changeHash)view.practice={recorded,review,scope:[site.hospital,site.campus,site.version].filter(Boolean).join(' · ')}
        }
      }
      return view
    }),
    prepareRemember:(p,s)=>run(p,s,true,async r=>{
      if(p.confirmed!==true||typeof p.remove!=='boolean')throw Error('请在查看原件差异后确认是否记录。')
      const job=jobOf(r.data,p.batch)
      await r.guard(job,false)
      const view=await readSelection(r.store,r.data,{...p,mode:'diff',line:1},deps.importer)
      const ctx=await changedFile(r,p)
      if(!ctx||ctx.review!==p.review||!safeFile(view.file)||!p.remove&&(!view.changeHash||view.changeHash!==p.changeHash))
        throw Error('范围、文件或工作副本已变化，请重新查看差异。')
      await r.assertCurrent()
      s?.throwIfAborted()
      await ctx.store.remember(ctx.site,r.c.practiceId,job.id,r.c.info.number,view.file,directoryQuery(r.c.info),p.remove)
      return {recorded:!p.remove}
    }),
    preparePick:async(p,s)=>{
      // A modal dialog holds no DB lock. Do not accept a selection back into
      // another tab's changed list after it has been open for some time.
      const before=await run(p,s,false,async r=>({directory:r.data.directory,revision:r.data.revision,material:r.c.material}))
      const paths=await session.pick(before.directory,s)
      if(!paths.length)return run(p,s,false,r=>r.view())
      const raw=await deps.readLocal(paths)
      return run(p,s,true,async r=>{
        if(!raw.length||s?.aborted||before.revision!==r.data.revision||before.material!==r.c.material)
          throw Error('选择已取消或本单有变化，原清单未被替换。')
        await appendLocal(r,raw)
        return r.view()
      })
    },
    prepareRemove:action(async(r,p)=>{
      localRevision(r,p)
      const before=r.data.local.length
      r.data.local=r.data.local.filter(i=>i.file!==p.file||i.sha256!==p.sha256)
      if(before===r.data.local.length)throw Error('文件或摘要已变化，未移除。')
      await r.save('local-remove')
    }),
    prepareImport:action(importLocal),
    prepareTargets:action(async r=>listDevices(r)),
    prepareBind:action(async(r,p)=>listDevices(r,field(p.targetId,'目标',180,true))),
    prepareStart:action(startJob),
    prepareSupplement:action(supplement),
    prepareResume:action(resume),
    prepareOpen:action(async(r,p)=>openBatch(r,jobOf(r.data,p.batch),field(p.file,'文件',360,true))),
    prepareRevert:action(async(r,p)=>{
      if(p.confirmed!==true)throw Error('请先确认撤销本批操作。')
      await revertBatch(r,jobOf(r.data,p.batch))
    })
  }
}
