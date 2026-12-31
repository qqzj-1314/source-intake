import {setTimeout as delay} from 'node:timers/promises'
import {digest} from './profile'
import type {Params} from './intake'
import {requirePlan} from './locator'
import {safeFile} from './locator-engine'
import {newJob,siteHash,siteOf,activeTask,jobOf,invalidated,type PrepRun} from './prepare-core'
import {acceptSources,invalidResult} from './prepare-files'
import {importBatch} from './prepare-import'
import type {Job} from './prepare-store'
import type {RemoteTarget,RemoteContext,RemoteBinding} from './prepare-types'
import type {Plan} from './locator-types'

function changed(){return Object.assign(Error('已确认的设备、目录或授权范围有变化，请重新核对。'),{code:'TARGET_CHANGED'})}
function code(err:unknown){return String((err as {code?:string})?.code||'')}
function sameDevice(a:RemoteTarget,b:RemoteTarget){
  return a.deviceId===b.deviceId&&a.routeId===b.routeId&&a.namespace===b.namespace&&
    a.hospital===b.hospital&&a.environment===b.environment&&a.policy===b.policy
}
function invalid(e:unknown){return ['INVALID_RESULT','HASH_MISMATCH','OUT_OF_REQUEST_SCOPE','RESULT_INVALID','TASK_CONFLICT','DECRYPT_FAILED'].includes(code(e))}
export function assertNoOther(run:PrepRun){
  if(run.data.pull&&!run.data.pull.saved&&run.data.material===run.c.material)throw Error('请先继续收取本单的医院源码。')
  if(run.data.jobs.some(j=>activeTask(j)||j.ack==='unknown'||['opening','applying','reverting'].includes(j.state)))
    throw Error('本单还有待核对的原任务或导入操作，请先恢复。')
}
function validateContext(job:Job,ctx:RemoteContext,binding:RemoteBinding){
  const t=binding.target
  if(!ctx?.taskId||ctx.projectRoot!==job.root||ctx.routeId!==t.routeId||ctx.deviceId!==t.deviceId||
     ctx.namespace!==t.namespace||JSON.stringify(ctx.patterns)!==JSON.stringify(job.requested))throw changed()
}
function scopedFiles(files:string[]){
  if(!files.length||files.length>40||files.some(x=>!safeFile(x)))throw invalidResult()
  if(files.some(x=>!x.includes('/')&&!/\.cls$/i.test(x)))throw Error('院端 Web 文件须包含获准的相对目录，例如 csp/med/Demo.js。请先核对完整路径。')
}
export async function listDevices(run:PrepRun,targetId?:unknown){
  if(targetId!==undefined)assertNoOther(run)
  const current=await run.source()
  if(!current.development.length){
    const scope=await run.session.actions.locateGet({...run.c.handle,reviewDigest:current.digest}) as {frozen?:Plan}
    if(!scope.frozen||scope.frozen.reviewDigest!==current.digest)throw Error('请先确认本单取码清单。')
  }
  const site=siteOf(run.c,current)
  const devices=await run.deps.gateway.targets(site,run.signal)
  await run.refresh()
  const hash=siteHash(site)
  if(hash!==siteHash(await run.targetSite()))throw changed()
  run.targets=devices
  if(targetId!==undefined){
    const candidates=devices.filter(x=>x.id===targetId)
    if(candidates.length!==1)throw changed()
    run.data.device={target:candidates[0],siteHash:hash}
    await run.save('select-device')
    run.message='已选择目标。只有确认具体文件清单并开始时才会提交。'
  }else if(!devices.length)run.message='尚未找到此医院的已配对设备，可先建档或手动补入本地源码。'
}

export async function pollJob(run:PrepRun,job:Job){
  const {binding,context}=job
  if(!binding||!context||(!activeTask(job)&&job.ack!=='unknown'))throw Error('此批没有可继续查询的原任务。')
  validateContext(job,context,binding)
  const guard=async()=>{await run.guard(job)}
  await guard()
  const onlyAck=job.ack==='unknown'
  let persisted=false
  let failure:unknown
  try{
    const status=await run.deps.gateway.poll(binding,context,async result=>{
      if(onlyAck||persisted||job.ack||job.files.length)throw invalidResult()
      await guard()
      const raw=result.files
      if(!result.ok&&raw.length)throw invalidResult()
      const validated=acceptSources(job.requested,raw)
      const next:Job={...job,...validated,state:result.ok?'staged':'blocked',ack:'unknown',
        message:result.ok?'已核验并持久保存院版原件，正在确认中转清理状态。':'原任务未能提供文件，请核实缺项。'}
      const index=run.data.jobs.indexOf(job)
      if(index<0)throw invalidResult()
      run.data.jobs[index]=next
      try{await run.save('verified-before-ack',next,raw)}
      finally{run.data.jobs[index]=job}
      Object.assign(job,next)
      persisted=true
      run.checkpoint('beforeAck',job)
    },onlyAck,guard,run.signal)
    if((persisted||onlyAck)&&status==='confirmed'){
      job.ack='confirmed'
      job.message=job.state==='staged'?'原件与回执已保存。':'原任务没有可用结果，请核实后决定是否补取。'
    }else if(!persisted&&!onlyAck&&status==='waiting'){
      job.state='waiting'
      job.message='等待原任务返回。可稍后只查询这次请求。'
    }else if(status==='expired'||status==='failed'){
      job.state='blocked'
      job.ack=status
      job.message='原任务已过期或无法完整对账，未新发请求。请保留任务号并人工核实。'
    }else if(!persisted&&!onlyAck){
      job.state='uncertain'
      job.message='未能核实原任务结果，请只查原任务。'
    }
  }catch(e){failure=e}
  if(failure&&invalid(failure)){
    job.state='quarantined'
    job.message='返回范围、归属或文件摘要不符，已隔离本批，没有导入。'
  }else if(job.ack==='unknown'){
    job.message='原件或失败回执已落盘，中转清理回执待查。仅查询原任务，不重复下载或提交。'
  }else if(failure){
    job.state='uncertain'
    job.message=code(failure)==='TARGET_CHANGED'?'设备或路由绑定已变化，请核对原任务。':'查询未完成，已保留原任务号。请只查询原任务。'
  }
  await run.save('poll-'+job.state,job)
  if(job.ack==='confirmed'&&job.state==='staged')await importBatch(run,job)
}

export async function submitJob(run:PrepRun,job:Job){
  if(job.context||job.submitted||!job.target||!['draft','offline'].includes(job.state))throw Error('已有提交凭据，不能重发。')
  const target=job.target
  const site=await run.targetSite()
  if(run.data.device?.target.id!==target.id||run.data.device.siteHash!==siteHash(site))throw changed()
  const guard=async()=>{await run.guard(job)}
  await guard()
  scopedFiles(job.requested)
  job.attempts++
  try{
    const binding=await run.deps.gateway.bind(site,target,guard,run.signal)
    if(binding.root!==job.root||!sameDevice(binding.target,target)||siteHash(binding.site)!==siteHash(site)||!binding.signature)throw changed()
    job.binding=binding
    job.target=binding.target
    run.data.device={siteHash:siteHash(site),target:binding.target}
    await run.save('bound',job)
    await run.deps.gateway.submit(binding,job.requested,async context=>{
      if(job.context)throw changed()
      await guard()
      validateContext(job,context,binding)
      job.context=structuredClone(context)
      job.submitted=true
      job.state='submitting'
      job.message='已保存原任务号，请勿重复提交。'
      await run.save('before-put',job)
      run.checkpoint('beforePut',job)
    },guard,run.signal)
    if(!job.context)throw invalidResult()
  }catch(e){
    if(job.context){
      job.state='uncertain'
      job.message='已记录原任务号，提交回执未核实。仅查询原任务，不会再提交。'
    }else if(code(e)==='DEVICE_OFFLINE'){
      job.state='offline'
      job.message='设备离线，已保留档案，尚未发起取码。设备上线后可重试。'
    }else{
      job.state=invalid(e)?'quarantined':'blocked'
      job.message=code(e)==='TARGET_CHANGED'?'设备、路由、目录或授权发生变化，未提交。请重新核对。':
        '提交前检查未通过，未发起取码，请核对本机配对、范围与设备。'
    }
    await run.save('submit-'+job.state,job)
    return
  }
  job.state='waiting'
  job.message='只读取码已提交，后续仅查询原任务。'
  await run.save('submitted',job)
  run.checkpoint('afterSubmit',job)
  const end=Date.now()+16_000
  for(let attempt=0;attempt<8;attempt++){
    if(run.signal?.aborted)return
    await pollJob(run,job)
    if((job.state as string)!=='waiting'||Date.now()>=end)return
    await delay(Math.min(2200,450*(attempt+1)),undefined,{signal:run.signal}).catch(()=>{})
  }
}

function remoteId(run:PrepRun,plan:Plan,parent?:Job,files=plan.files){
  return digest(JSON.stringify(['hospital',run.c.caseKey,run.c.identity.profile.scope,plan.id,parent?.id,files]))
}
export async function startJob(run:PrepRun,p:Params){
  const {plan,context}=await requirePlan(run.session,{...run.c.handle,reviewDigest:p.reviewDigest,planId:p.planId})
  const id=remoteId(run,plan)
  if(run.data.jobs.some(j=>j.id===id)){
    run.message='本清单已有记录，已保留原任务。'
    return
  }
  assertNoOther(run)
  const chosen=run.data.device
  const site=siteOf(run.c,context)
  if(!chosen||chosen.target.id!==p.targetId||chosen.siteHash!==siteHash(site))throw changed()
  scopedFiles(plan.files)
  await run.ensureFiled()
  if(siteHash(site)!==siteHash(siteOf(run.c,context)))throw changed()
  const job:Job={...newJob(run.c,id,'hospital',plan.entry,plan.files),target:chosen.target,
    reviewDigest:plan.reviewDigest,planId:plan.id}
  await run.guard(job)
  run.data.jobs.unshift(job)
  await run.save('archive-and-start',job)
  await submitJob(run,job)
}
export async function supplement(run:PrepRun,p:Params){
  const parent=jobOf(run.data,p.batch)
  if(parent.kind!=='hospital'||p.confirmed!==true||!parent.target||!parent.binding||
    !['opened','imported','blocked'].includes(parent.state)||parent.ack!=='confirmed')
    throw Error('仅可补取已核对原任务的明确缺项。')
  const plan=await run.guard(parent)
  if(!plan)throw changed()
  const allowed=[...new Set([...parent.missing,...parent.discovered])]
  const files=p.files
  if(!Array.isArray(files)||!files.length||files.some(x=>!allowed.includes(x)||!safeFile(x))||
    new Set(files.map(x=>x.toLowerCase())).size!==files.length)
    throw Error('补取清单只能包含本批确认过的缺项和新增引用。')
  const names=allowed.filter(x=>files.includes(x))
  scopedFiles(names)
  const id=remoteId(run,plan,parent,names)
  if(run.data.jobs.some(x=>x.id===id)){run.message='本次补取已有对应的任务。';return}
  if(invalidated(parent,run.data))throw Error('已有后续批次，请从最新结果继续。')
  if(run.data.device?.target.id!==parent.target.id)throw changed()
  assertNoOther(run)
  const job:Job={...newJob(run.c,id,'hospital',names.includes(parent.entry)?parent.entry:names[0],names),
    target:parent.target,parent:parent.id,planId:plan.id,reviewDigest:plan.reviewDigest}
  run.data.jobs.unshift(job)
  await run.save('start-supplement',job)
  await submitJob(run,job)
}
