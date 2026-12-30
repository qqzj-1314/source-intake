import type {Intake,Params} from './intake'
import {digest} from './profile'
import {resolveCase,type CaseContext} from './case-context'
import {intendedArchiveRoot} from './archive'
import {requirePlan} from './locator'
import {preparationStore,type PrepStore,type Job,type CaseData} from './prepare-store'
import {conflicts} from './prepare-files'
import type {ReviewView} from './review-types'
import type {BatchView,PreparationView,Gateway,Importer,GatewaySite,RemoteTarget,RawSource} from './prepare-types'
import type {Plan} from './locator-types'

export type Dependencies={
  importer:Importer;gateway:Gateway;open:(root:string,file:string)=>Promise<void>
  readLocal:(paths:string[])=>Promise<RawSource[]>
  checkpoint?:(name:string,job:Job)=>void
}
const later=()=>Error('单据、归属或目录已变化，请先刷新核对。')
export const ownerOf=(c:CaseContext)=>digest(JSON.stringify([c.identity.profile.scope,c.caseKey]))
export const rootOf=(c:CaseContext)=>c.record?.root??intendedArchiveRoot(c.identity.profile,c.info,c.handle.projectName)
export const siteOf=(c:CaseContext,view:ReviewView):GatewaySite=>({
  hospital:c.info.hospital,campus:view.draft.campus,version:view.draft.version,baseDir:c.identity.profile.baseDir,root:rootOf(c)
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
  constructor(readonly session:Intake,public c:CaseContext,readonly store:PrepStore,readonly data:CaseData,
    readonly deps:Dependencies,readonly signal?:AbortSignal){}
  save(stage:string,job?:Job,raw?:RawSource[]){return this.store.save(this.data,stage,job,raw)}
  async review(){
    return await this.session.actions.reviewGet({...this.c.handle}) as ReviewView
  }
  async targetSite(){
    const review=await this.review()
    if(!review.digest||review.stale||!review.assessment.development.length)throw Error('请先核实开发范围。')
    return siteOf(this.c,review)
  }
  async view():Promise<PreparationView>{
    const {c,data}=this
    await this.session.state(c.handle.epoch)
    const review=data.device||data.jobs.some(x=>x.kind==='hospital')?await this.review():undefined
    const device=review?.digest&&review.assessment.development.length&&data.device?.siteHash===siteHash(siteOf(c,review))
      ?data.device.target:undefined
    // A new analysis can withdraw a frozen plan without changing the spec.
    // Verify the active selection once locally. Old receipts remain inspectable.
    let currentPlan:string|undefined
    if (device && review?.digest && !review.stale && data.jobs.some(j=>j.kind==='hospital')) {
      try {
        const result=await this.session.actions.locateGet({...c.handle,reviewDigest:review.digest}) as {frozen?:Plan}
        currentPlan=result.frozen?.id
      } catch { /* An unavailable index cannot authorize a job or confer readiness. */ }
    }
    const local=data.material===c.material?data.local:[]
    const issues=conflicts(local)
    const batches:BatchView[]=[]
    let size=0
    for(const j of data.jobs){
      const b=batchView(j,c,data,currentPlan,device?.id)
      size+=Buffer.byteLength(JSON.stringify(b))
      if(size>680000||batches.length>=50)break
      batches.push(b)
    }
    const label=(x:RemoteTarget)=>[x.label,x.environment,x.namespace,'设备 '+x.deviceId.slice(-8)].filter(Boolean).join(' · ')
    return {handle:c.handle,targets:this.targets.slice(0,60).map(x=>({id:x.id,label:[x.label,'设备 '+x.deviceId.slice(-8)].join(' · '),online:x.online,
      environment:x.environment,namespace:x.namespace})),targetId:device?.id,targetLabel:device&&label(device),
      root:c.record?.root,revision:data.revision,local,conflicts:issues,batches,selected:batches[0]?.id,ready:!!batches[0]?.ready,
      message:this.message??(data.material&&data.material!==c.material&&data.local.length?'材料已更新，请重新选取本地文件。':undefined)}
  }
  async refresh(){
    const current=await resolveCase(this.session,{...this.c.handle})
    if(ownerOf(current)!==ownerOf(this.c)||current.material!==this.c.material||rootOf(current)!==rootOf(this.c))throw later()
    this.c=current
  }
  async ensureFiled(){
    await this.refresh()
    const c=this.c
    const saved=c.record?.fingerprint===c.material?c.record:
      await c.archive.file(c.info,{expectedVersion:c.record?.version??0,expectedId:c.record?.id,projectName:c.handle.projectName})
    if(saved.root!==rootOf(c)||saved.fingerprint!==c.material)throw later()
    if(!c.handle.key.startsWith('archive-'))this.session.ticket(c.handle.key,c.identity).existing=saved
    this.c=await resolveCase(this.session,{...c.handle,key:'archive-'+saved.id,archiveId:saved.id,version:saved.version})
    if(this.c.record?.id!==saved.id||this.c.material!==c.material||rootOf(this.c)!==saved.root)throw later()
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
      const c=await resolveCase(session,p)
      if(ownerOf(c)!==scope||c.material!==initial.material)throw later()
      const r=new PrepRun(session,c,store,await store.read(),deps,signal)
      const answer=await fn(r)
      await r.assertCurrent()
      return answer
    }
    return write?session.write(()=>store.exclusive(invoke)):invoke()
  }
}
