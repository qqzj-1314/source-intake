import path from 'node:path'
import {digest,field} from './profile'
import {integer,singleLine} from './case-context'
import type {Intake,Params} from './intake'
import {PASTE_JSON_BYTES,PASTE_MAX_BYTES,type RawSource} from './prepare-types'
import {pasteUploads} from './prepare-paste'
import {declaredClass} from './importer-files'
import {sourceName} from './locator-source'
import {activeTask,jobOf,newJob,prepSession,siteOf,siteHash,invalidated,openable,type Dependencies,type PrepRun} from './prepare-core'
import {directoryStore} from './directory-db'
import {directoryQuery} from './directory-query'
import {safeFile} from './locator-graph'
import {conflicts,describeSource,readSelection,sameName} from './prepare-files'
import {assertNoOther,listDevices,pollJob,startJob,submitJob,supplement} from './prepare-remote'
import {listPullTargets,pullSources,resumePull} from './prepare-pull'
import {importBatch,openBatch,revertBatch} from './prepare-import'

function localRevision(run:PrepRun,p:Params,allowNew=false){
  if(integer(p.revision,'选源版本')!==run.data.revision||!allowNew&&run.c.material!==run.data.material)
    throw Error('材料或已选文件有变化，请刷新后检查清单。')
  // A new selection must not reattach bytes or names from older materials.
  if(run.c.material!==run.data.material){
    run.data.material=run.c.material
    run.data.local=[]
    run.data.candidates=[]
    delete run.data.pull
  }
}
const pasteOrigin='手工粘贴'
function pastedSource(p:Params,assembled?:string):RawSource{
  const text=assembled??p.text
  if(typeof text!=='string'||!text.trim())throw Error('请先粘贴源码，不能只有空白。')
  if(assembled===undefined&&(text.length>PASTE_JSON_BYTES||Buffer.byteLength(JSON.stringify(text))>PASTE_JSON_BYTES))
    throw Error('单次粘贴内容过大，请保存为文件后选择本地文件。')
  if(/[\0\uD800-\uDFFF]/u.test(text))throw Error('源码含空字符或不完整的 Unicode 字符，请检查后再粘贴。')
  let file=field(p.file,'源码文件名',360)
  if(file)sourceName(file,'request')
  if(!file||/\.cls$/i.test(file)){
    const name=declaredClass(text.replace(/^\uFEFF/,''))
    if(!name)throw Error(file?'无法唯一识别 Class 声明，请粘贴一个完整的类。':'请填写源码文件名，或粘贴含唯一 Class 声明的类。')
    const stem=file.slice(0,-4)
    if(file&&stem!==name&&stem!==name.split('.').at(-1))
      throw Error('文件名与类声明不一致，请核对 '+name+'.cls。')
    file=sourceName(name+(file.slice(-4)||'.cls'),'request')
  }
  const data=Buffer.from(text,'utf8')
  return {file,data,sha256:digest(data),origin:pasteOrigin}
}
async function appendLocal(run:PrepRun,raw:RawSource[],paste=false){
  const result=[...run.data.local]
  let duplicates=0
  for(const src of raw){
    const meta=describeSource(src)
    if(paste){
      if(meta.origin!==pasteOrigin||meta.state==='unknown')throw Error('粘贴的源码含无效字符，请检查内容或选择本地文件。')
    }else if(!path.isAbsolute(meta.origin))throw Error('缺少本机选择记录，不能添加。')
    // Preserve the disk picker's content deduplication. Identical pasted
    // boilerplate can belong to distinct paths, but never stage a pair twice.
    const matches=result.filter(i=>sameName(i.file,meta.file))
    if(matches.some(i=>i.sha256===meta.sha256)||!paste&&!matches.length&&
       result.some(i=>path.isAbsolute(i.origin)&&i.sha256===meta.sha256)){
      duplicates++
      continue
    }
    result.push(meta)
  }
  if(result.length>40||result.reduce((n,i)=>n+i.bytes,0)>PASTE_MAX_BYTES)
    throw Error('本批不能超过 40 个文件或 16 MiB。原选择已保留。')
  await run.refresh()
  run.data.local=result
  if(!paste)run.data.directory=path.dirname(raw[raw.length-1].origin)
  await run.save(paste?'local-paste':'local-append',undefined,raw)
  if(duplicates)run.message='已忽略 '+duplicates+' 个内容相同的重复文件。'
}
async function importLocal(run:PrepRun,p:Params){
  const {data}=run
  const entry=field(p.entry,'入口文件',360,true)
  const id=digest(JSON.stringify(['local',run.c.identity.profile.scope,run.c.caseKey,run.c.material,p.revision,entry]))
  if(data.jobs.some(j=>j.id===id)){run.message='本批已经登记，请查看原批次。';return}
  localRevision(run,p)
  if(data.pull&&!data.pull.saved)throw Error('请先继续收取本单的医院源码。')
  if(!data.local.some(x=>x.file===entry))throw Error('请从已选文件中指定入口。')
  const issues=conflicts(data.local)
  if(issues.length)throw Error(issues[0])
  if(data.jobs.some(j=>activeTask(j)||j.ack==='unknown'||['opening','applying','reverting'].includes(j.state)))throw Error('本单另有未核实的原任务或写入操作，请先恢复。')
  await run.ensureFiled(p.selected)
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
// Bind the user's confirmation to a fresh local diff and a specific versioned source.
async function changedFile(r:PrepRun,p:Params){
  const job=jobOf(r.data,p.batch)
  if(!openable(job,r.c)||invalidated(job,r.data)||!['imported','opened'].includes(job.state))return
  const review=await r.source()
  if(!review.site.version)return
  const site=siteOf(r.c,review)
  if(!site.hospital||!site.version||job.kind==='hospital'&&
    (job.reviewDigest!==review.digest||!job.binding||siteHash(site)!==siteHash(job.binding.site)))return
  return {store:directoryStore(r.session.home,r.c.identity.profile.scope),site,job,review:review.digest}
}

export function preparationActions(session:Intake,deps:Dependencies):Intake['actions']{
  const run=prepSession(session,deps)
  const uploads=pasteUploads()
  function action(op:(r:PrepRun,p:Params)=>Promise<void>):Intake['actions'][string]{
    return (p,signal)=>run(p,signal,true,async r=>{await op(r,p);return r.view()})
  }
  return {
    prepareGet:(p,s)=>run(p,s,false,r=>r.view()),
    prepareSourceSite:action(async(r,p)=>{
      assertNoOther(r)
      if(r.data.pull || r.data.jobs.some(j=>j.state==='staged'||j.state==='offline'||j.state==='draft'))
        throw Error('请先处理本单未完成的取码任务。')
      const current=await r.source()
      if(current.digest!==p.reviewDigest)throw Error('源码来源或材料已更新，请重新打开本单。')
      const campus=singleLine(p.campus,'源码院区',180)
      const version=singleLine(p.sourceVersion,'源码版本',160)
      if(campus===current.site.campus&&version===current.site.version)return
      await r.refresh()
      r.data.sourceSite={campus,version,material:r.c.material,serial:r.data.revision+1}
      delete r.data.device
      await r.save('source-site')
    }),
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
    prepareCandidates:action(async(r,p)=>{
      localRevision(r,p,true)
      if(!Array.isArray(p.files)||p.files.length>40)throw Error('本单最多保留 40 个待补文件。')
      const files:string[]=[]
      for(const value of p.files){
        const file=sourceName(value,'request')
        if(!files.some(existing=>sameName(existing,file)))files.push(file)
      }
      await r.refresh()
      r.data.candidates=files
      await r.save('local-candidates')
    }),
    preparePullTargets:(p,s)=>run(p,s,false,async r=>{await listPullTargets(r);return r.view()}),
    preparePull:action(async(r,p)=>{
      localRevision(r,p,true)
      await pullSources(r,p)
    }),
    preparePullResume:action(async(r,p)=>{
      localRevision(r,p)
      await resumePull(r,p.task)
    }),
    preparePasteBegin:(p,s)=>run(p,s,false,async r=>{
      localRevision(r,p,true)
      return uploads.begin(r,p)
    }),
    preparePastePart:async p=>uploads.part(p),
    preparePasteCancel:async p=>uploads.cancel(p),
    preparePaste:action(async(r,p)=>{
      localRevision(r,p,true)
      const assembled=p.upload===undefined?undefined:uploads.finish(r,p)
      await appendLocal(r,[pastedSource(p,assembled)],true)
    }),
    preparePick:async(p,s)=>{
      // A modal dialog holds no DB lock. Do not accept a selection back into
      // another tab's changed list after it has been open for some time.
      const before=await run(p,s,false,async r=>({directory:r.data.directory,revision:r.data.revision,material:r.c.material}))
      const paths=await session.pick(before.directory,s)
      if(!paths.length)return run(p,s,false,r=>r.view())
      const raw=await deps.readLocal(paths)
      return run(p,s,true,async r=>{
        if(!raw.length||s?.aborted||before.material!==r.c.material)
          throw Error('选择已取消或本单有变化，原清单未被替换。')
        localRevision(r,before,true)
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
