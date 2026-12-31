import type {PullReader} from './pull-reader'
import type {Intake,Params} from './intake'
import {digest} from './profile'
import {resolveCase,type CaseContext} from './case-context'
import {intendedArchiveRoot} from './archive'
import {publishSources} from './project-materials'
import {requirePlan} from './locator'
import {preparationStore,type PrepStore,type Job,type CaseData} from './prepare-store'
import {conflicts} from './prepare-files'
import {projectSummary} from './prepare-summary'
import {ownerOf,sourceContext} from './locator-context'
import type {LocateContext} from './locator-types'
import type {BatchView,PreparationView,Gateway,Importer,GatewaySite,RemoteTarget,RawSource} from './prepare-types'
import type {Plan} from './locator-types'

export type Dependencies={
  pullReader?:PullReader
  importer:Importer;gateway:Gateway;open:(root:string,file:string)=>Promise<void>
  readLocal:(paths:string[])=>Promise<RawSource[]>
  checkpoint?:(name:string,job:Job)=>void
}
const later=()=>Error('单据、归属或目录已变化，请先刷新核对。')
export {ownerOf}
export const rootOf=(c:CaseContext)=>c.record?.root??intendedArchiveRoot(c.identity.profile,c.info,c.handle.projectName)
export const siteOf=(c:CaseContext,source:LocateContext):GatewaySite=>({
  hospital:c.info.hospital,campus:source.site.campus,version:source.site.version||source.digest,baseDir:c.identity.profile.baseDir,root:rootOf(c)
})
export const siteHash=(site:GatewaySite)=>digest(JSON.stringify(site))
export const hasReceipt=(job:Job)=>job.receipt?.status==='applied'
export const activeTask=(job:Job)=>!!job.context&&['waiting','submitting','uncertain'].includes(job.state)
export function jobOf(data:CaseData,id:unknown){
  const result=data.jobs.find(x=>x.id===id)
  if(!result)throw Error('此批次不属于当前单据。')
  return result
}
export function matches(c:CaseContext,job:Job){
  return !!c.record&&job.archiveId===c.record.id&&job.version===c.record.version&&job.root===c.record.root&&job.material===c.material
}
export function newJob(c:CaseContext,id:string,kind:Job['kind'],entry:string,requested:string[]):Job{
  if(!c.record||c.record.fingerprint!==c.material)throw later()
  return {id,archiveId:c.record.id,version:c.record.version,kind,material:c.material,root:c.record.root,
    at:new Date().toISOString(),state:'draft',message:'本次范围已登记。',entry,requested,
    files:[],missing:[],discovered:[],unresolved:[],attempts:0,started:Date.now()}
}
export function invalidated(job:Job,state:CaseData){
  return state.jobs.some(child=>child.parent===job.id&&child.state!=='reverted')
}
export function openable(job:Job,c:CaseContext){
  return hasReceipt(job)&&matches(c,job)&&['imported','opening','opened'].includes(job.state)
}
function batchView(job:Job,c:CaseContext,state:CaseData,currentPlan?:string,currentDevice?:string):BatchView{
  const stale=!matches(c,job)||(job.kind==='hospital'&&(!currentPlan||job.planId!==currentPlan||
    !currentDevice||job.target?.id!==currentDevice))
  const laterBatch=invalidated(job,state)
  const canOpen=openable(job,c)
  const ready=!stale&&!laterBatch&&job.state==='opened'&&!!canOpen&&
    !job.missing.length&&!job.discovered.length&&!job.unresolved.length&&
    (job.kind==='local'||job.ack==='confirmed')
  return {id:job.id,planId:job.planId,kind:job.kind,at:job.at,state:job.state,message:job.message,
    entry:job.entry,requested:job.requested,items:job.receipt?.items??job.prepared?.items??job.files,parent:job.parent,
    task:job.context?.taskId,ack:job.ack,batchId:job.receipt?.batchId,device:job.target?.label,
    missing:job.missing,discovered:job.discovered,unresolved:job.unresolved,
    ready,stale,canOpen,canRevert:!!canOpen&&!laterBatch&&!!job.receipt?.items.some(i=>i.state==='written'),
    canPoll:!stale&&(activeTask(job)||job.ack==='unknown'),
    canApply:!stale&&job.files.length>0&&job.state==='staged'&&job.ack!=='unknown',
    canRetry:!stale&&(['imported','opening','applying','reverting'].includes(job.state)||
      (['draft','offline'].includes(job.state)&&!job.context))}
}
export class PrepRun{
  message?:string
  targets:RemoteTarget[]=[]
  pullTargets?:PreparationView['pullTargets']
  constructor(readonly session:Intake,public c:CaseContext,readonly store:PrepStore,readonly data:CaseData,
    readonly deps:Dependencies,readonly signal?:AbortSignal){}
  async save(stage:string,job?:Job,raw?:RawSource[]){
    await this.store.save(this.data,stage,job,raw)
    if(this.c.record&&job?.receipt&&['imported','reverted','check-revert'].includes(stage)){
      try{publishSources(this.c.record,this.data.jobs)}
      catch{this.message='批次已登记，源码清单.md 未能更新。请检查项目目录后重新打开本单。'}
    }
  }
  async source(){
    return (await sourceContext(this.session,this.c,this.data)).context
  }
  async targetSite(){
    return siteOf(this.c,await this.source())
  }
  async view():Promise<PreparationView>{
    const {c,data}=this
    await this.session.state(c.handle.epoch)
    const review=data.device||data.jobs.some(x=>x.kind==='hospital')?await this.source():undefined
    const device=review?.digest&&data.device?.siteHash===siteHash(siteOf(c,review))
      ?data.device.target:undefined
    // A new analysis can withdraw a frozen plan without changing the spec.
    // Verify the active selection once locally. Old receipts remain inspectable.
    let currentPlan:string|undefined
    if (device && review?.digest && data.jobs.some(j=>j.kind==='hospital')) {
      try {
        const result=await this.session.actions.locateGet({...c.handle,reviewDigest:review.digest}) as {frozen?:Plan}
        currentPlan=result.frozen?.id
      } catch { /* An unavailable index cannot authorize a job or confer readiness. */ }
    }
    const local=data.material===c.material?data.local:[]
    const candidates=data.material===c.material?data.candidates??[]:[]
    const issues=conflicts(local)
    const batches:BatchView[]=[]
    let size=0
    for(const j of data.jobs){
      const b=batchView(j,c,data,currentPlan,device?.id)
      size+=Buffer.byteLength(JSON.stringify(b))
      if(size>680000||batches.length>=50)break
      batches.push(b)
    }
    const current=batches[0]
    if(current?.canOpen&&!current.stale&&current.state!=='opening')current.project=await projectSummary(batches,this.store)
    const label=(x:RemoteTarget)=>[x.label,x.environment,x.namespace,'设备 '+x.deviceId.slice(-8)].filter(Boolean).join(' · ')
    const pull=data.material===c.material?data.pull:undefined
    return {handle:c.handle,pullTargets:this.pullTargets,
      pullPending:pull&&{label:pull.label,files:pull.context.patterns,task:pull.context.taskId},
      targets:this.targets.slice(0,60).map(x=>({id:x.id,label:[x.label,'设备 '+x.deviceId.slice(-8)].join(' · '),online:x.online,
      environment:x.environment,namespace:x.namespace})),targetId:device?.id,targetLabel:device&&label(device),
      root:c.record?.root,revision:data.revision,local,candidates,conflicts:issues,batches,selected:batches[0]?.id,ready:!!batches[0]?.ready,
      message:this.message??(data.material&&data.material!==c.material&&(data.local.length||data.candidates?.length)?'材料已更新，请重新选取本地文件。':undefined)}
  }
  async refresh(){
    const current=await resolveCase(this.session,{...this.c.handle})
    if(ownerOf(current)!==ownerOf(this.c)||current.material!==this.c.material||rootOf(current)!==rootOf(this.c))throw later()
    this.c=current
  }
  async ensureFiled(selected?:unknown){
    await this.refresh()
    const c=this.c
    const download=Array.isArray(selected)&&selected.length>0
    if(download&&(c.handle.key.startsWith('archive-')||c.info.source!=='BOS'))throw later()
    const info=download?{...structuredClone(this.session.ticket(c.handle.key,c.identity).info),hospital:c.info.hospital}:c.info
    const files=download?await this.session.collectFiles({selected,epoch:c.handle.epoch},info,c.identity,this.signal):undefined
    if(download)await this.refresh()
    const saved=!download&&c.record?.fingerprint===c.material?c.record:
      await c.archive.file(info,{files,expectedVersion:c.record?.version??0,expectedId:c.record?.id,projectName:c.handle.projectName})
    if(saved.root!==rootOf(c)||!download&&saved.fingerprint!==c.material)throw later()
    if(!c.handle.key.startsWith('archive-'))this.session.ticket(c.handle.key,c.identity).existing=saved
    this.c=await resolveCase(this.session,{...c.handle,key:'archive-'+saved.id,archiveId:saved.id,version:saved.version})
    if(this.c.record?.id!==saved.id||this.c.material!==saved.fingerprint||rootOf(this.c)!==saved.root)throw later()
    // Only a local import may carry its selection across the attachment download
    // in this same user action. Device plans remain bound to their original snapshot.
    if(download)this.data.material=this.c.material
  }
  async guard(job:Job,checkPlan=true):Promise<Plan|undefined>{
    await this.refresh()
    if(!matches(this.c,job))throw later()
    if(job.kind==='hospital'&&checkPlan){
      if(!job.target||this.data.device?.target.id!==job.target.id)throw later()
      return (await requirePlan(this.session,{...this.c.handle,planId:job.planId,reviewDigest:job.reviewDigest})).plan
    }
  }
  async assertCurrent(){await this.session.state(this.c.handle.epoch)}
  checkpoint(phase:string,job:Job){this.deps.checkpoint?.(phase,job)}
}

export function prepSession(session:Intake,deps:Dependencies){
  return async function run<T>(p:Params,signal:AbortSignal|undefined,write:boolean,fn:(r:PrepRun)=>Promise<T>){
    const initial=await resolveCase(session,p)
    const scope=ownerOf(initial)
    const store=preparationStore(session.home,scope)
    async function invoke(){
      // Only a writer waited for the queue and the case lock. A read can use
      // the snapshot just resolved above and still checks the epoch on return.
      const c=write?await resolveCase(session,p):initial
      if(ownerOf(c)!==scope||c.material!==initial.material)throw later()
      const r=new PrepRun(session,c,store,await store.read(),deps,signal)
      const answer=await fn(r)
      await r.assertCurrent()
      return answer
    }
    return write?session.write(()=>store.exclusive(invoke)):invoke()
  }
}
