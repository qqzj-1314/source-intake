import type { Intake, Params } from './intake'
import { inputObject } from './intake'
import { field, digest } from './profile'
import { resolveCase, integer, singleLine, type CaseContext } from './case-context'
import { flatten } from './archive-input'
import { assess, propose, reviewTargets, validateDraft } from './review-rules'
import { reviewStore } from './review-store'
import { formatSpecification } from './review-report'
import type { Assessment, ReviewContext, ReviewView, SpecVersion, Site } from './review-types'

const changed=()=>Error('材料或核对版本已变化，请重新打开这条需求核对。')
function localDay(){
  const d=new Date()
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
}
function target(c:CaseContext,site:{campus?:unknown;version?:unknown;hospital?:unknown}):Site{
  if(site.hospital!==undefined&&site.hospital!==c.info.hospital)throw Error('仅能维护当前医院的核对依据。')
  return {hospital:c.info.hospital,campus:singleLine(site.campus,'院区'),version:singleLine(site.version,'适用版本')}
}
function storeFor(session:Intake,c:CaseContext){
  return reviewStore(session.home,c.identity.profile.scope)
}
function differences(old:SpecVersion,now:ReviewContext){
  const causes:string[]=[]
  if(old.material!==now.material)causes.push('原文、关联单或附件已有变化。')
  if(old.draft.version!==now.site.version||old.draft.campus!==now.site.campus)causes.push('院区或适用版本已变。')
  for(const line of reviewTargets(old.draft)){
    const ref=line.reference
    if(!ref)continue
    const current=now.entries.find(e=>e.key===ref.key)
    if(!current||current.revision!==ref.revision||current.retired||current.validUntil<now.today||current.checkedAt>now.today)
      causes.push(line.id+' 的核对依据已变更或失效。')
  }
  return causes
}
function staleAssessment(a:Assessment,issues:string[]):Assessment {
  return {...a,conclusion:'pending',development:[],issues:[...new Set([...issues,...a.issues])],
    recheck:[...new Set([...a.recheck,...a.lines.map(r=>r.id)])]}
}
function requireVersion(current:SpecVersion|undefined,c:CaseContext,p:Params){
  if(p.material!==c.material||p.revision!==(current?.revision??0))throw changed()
}
function limitHistory(rows:SpecVersion[]){
  let n=0
  return rows.filter((item,index)=>{
    n+=Buffer.byteLength(JSON.stringify(item))
    return index<40&&n<=320_000
  })
}
async function inspect(session:Intake,c:CaseContext,p:Params,mode:'read'|'evaluate'|'save'='read'):Promise<ReviewView>{
  const store=storeFor(session,c)
  const history=await store.versions(c.caseKey)
  const previous=history[0]
  const supplied=mode==='read'?undefined:validateDraft(p.draft)
  if(supplied)requireVersion(previous,c,p)
  const site=target(c,supplied??{campus:p.campus??previous?.draft.campus,version:p.versionName??previous?.draft.version})
  const {entries,events}=await store.catalog(site)
  const context:ReviewContext={info:c.info,material:c.material,site,entries,previous,today:localDay()}
  const causes=previous?differences(previous,context):[]
  const draft=supplied??(previous&&!causes.length?structuredClone(previous.draft):propose(context))
  if(draft.hospital!==site.hospital||draft.campus!==site.campus||draft.version!==site.version)
    throw Error('规格必须绑定当前医院、院区与版本。')
  const attachments=flatten(c.info)
  if(draft.attachments.some(id=>!attachments.some(a=>a.id===id&&a.sha256)))
    throw Error('只能核实本版已经保存的附件。')
  let assessment=assess(context,draft)
  let active:string|undefined
  if(mode==='read'&&previous){
    if(!causes.length){
      // An old unconfirmed semantic change cannot become valid by comparing it to itself.
      assessment=previous.assessment
      active=previous.digest
    }else assessment=staleAssessment(assessment,causes)
  }
  await session.state(c.handle.epoch)
  if(mode==='save'){
    const revision=(previous?.revision??0)+1
    const knowledge=digest(JSON.stringify(entries))
    const at=new Date().toISOString()
    const version={revision,material:c.material,draft,assessment,knowledge,at}
    const frozen:SpecVersion={...version,digest:digest(JSON.stringify([c.caseKey,version]))}
    if(Buffer.byteLength(JSON.stringify(frozen))>155_000)throw Error('核对内容过长，请缩短依据并保留可追溯出处。')
    const latest=await resolveCase(session,{...c.handle})
    if(latest.material!==c.material)throw changed()
    // Only persist a new version when the reviewed inputs or decision actually change.
    if(!previous||causes.length||JSON.stringify(previous.draft)!==JSON.stringify(draft)){
      await store.save(c.caseKey,frozen,revision-1)
    }
    return inspect(session,c,{})
  }
  return {draft,attachments:attachments.map(({text,...meta})=>meta),material:c.material,revision:previous?.revision??0,assessment,
    stale:!!causes.length&&mode==='read',entries,events,history:limitHistory(history),digest:active}
}
export async function requireReview(session:Intake,p:Params){
  const c=await resolveCase(session,p)
  const view=await inspect(session,c,{})
  if(!view.digest||view.digest!==p.reviewDigest||view.stale||!view.assessment.development.length||
     !['partial','development'].includes(view.assessment.conclusion))throw Error('没有有效的开发核对结论，请先确认本单依据和开发范围。')
  return {c,view,reviewDigest:view.digest}
}

async function attachment(c:CaseContext,p:Params){
  const id=field(p.attachmentId,'附件编号',320,true)
  const offset=integer(p.offset??0,'起始位置')
  const a=flatten(c.info).find(x=>x.id===id)
  if(!a?.sha256||!c.record)throw Error('请先在当前版本保存此附件。')
  const bytes=await c.archive.readAttachment(c.record.id,c.record.version,id)
  if(digest(bytes)!==a.sha256)throw Error('附件摘要异常。')
  const base={name:a.name,sha256:a.sha256,offset}
  if(/\.(txt|md|js|csv|json|xml)$/i.test(a.name)&&bytes.byteLength<=2_097_152){
    try{
      const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
      if(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(source))
        return {...base,total:source.length,content:source.slice(offset,offset+12000),unsupported:false}
    }catch{ /* Unrecognised bytes must never be interpreted as a script. */ }
  }
  return {...base,total:0,content:'',unsupported:true}
}
export function reviewActions(session:Intake):Intake['actions']{
  // Re-check the caller after every asynchronous read. The old tab must not
  // deliver a stale response after another window has switched accounts.
  const withCase=async<T>(p:Params,fn:(c:CaseContext)=>Promise<T>)=>{
    const c=await resolveCase(session,p)
    const result=await fn(c)
    await session.state(p.epoch)
    return result
  }
  return {
    reviewGet:p=>withCase(p,c=>inspect(session,c,p)),
    reviewEvaluate:p=>withCase(p,c=>inspect(session,c,p,'evaluate')),
    reviewSave:p=>session.write(()=>withCase(p,c=>inspect(session,c,p,'save'))),
    knowledgeImport:p=>session.write(()=>withCase(p,async c=>{
      const entry=inputObject(p.entry)
      const site=target(c,entry)
      if(!entry.hospital||!site.version)throw Error('请选择本院版本。')
      await storeFor(session,c).importEntry(entry,singleLine(p.actor,'登记人',80,true))
      return inspect(session,c,{campus:site.campus,versionName:site.version})
    })),
    knowledgeRestore:p=>session.write(()=>withCase(p,async c=>{
      const site=target(c,inputObject(p.site))
      await storeFor(session,c).restore(site,singleLine(p.entryKey,'知识编号',160,true),
        integer(p.revision,'恢复版本',1),singleLine(p.actor,'恢复人',80,true))
      return inspect(session,c,{campus:site.campus,versionName:site.version})
    })),
    reviewAttachment:p=>withCase(p,c=>attachment(c,p)),
    reviewReport:p=>withCase(p,async c=>{
      const revision=integer(p.revision,'规格版本',1)
      const rows=await storeFor(session,c).versions(c.caseKey)
      const v=rows.find(x=>x.revision===revision)
      if(!v)throw Error('未找到此版本的规格。')
      const current=(await inspect(session,c,{})).digest===v.digest
      return {content:formatSpecification(v,current)}
    })
  }
}
