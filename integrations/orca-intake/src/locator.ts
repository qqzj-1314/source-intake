import {inputObject,type Intake,type Params} from './intake'
import {sourceContext} from './locator-context'
import {resolveCase,singleLine,integer} from './case-context'
import {digest,field} from './profile'
import {openState} from './local'
import {readSamples} from './locator-source'
import {safeFile,searchSources} from './locator-engine'
import {useDirectory} from './directory-plan'
import {directoryQuery} from './directory-query'
import {locatorStore} from './locator-store'
import type {LocatorView,LocateQuery,Menu,Plan,SourceExcerpt} from './locator-types'

function versionMismatch(){return Error('资料、源码来源或文件范围已变，请重新计算清单。')}
async function verifiedSource(session:Intake,p:Params){
  const c=await resolveCase(session,p)
  const {context,query}=await sourceContext(session,c)
  if(context.digest!==p.reviewDigest)throw Error('取码材料或原开发核对记录已变化，请重新打开源码定位。')
  return {c,context,query,reviewDigest:context.digest}
}
type Verified=Awaited<ReturnType<typeof verifiedSource>>
function queryFor(v:Verified):LocateQuery{
  return parseLocateQuery({query:v.query})
}
function names(input:unknown,label:string){
  if(!Array.isArray(input)||input.length>40||input.some(x=>typeof x!=='string'||!safeFile(x)))
    throw Error(label+'仅接受至多 40 个精确的本机源码名，不能包含通配符、越级目录或非源码文件。')
  const unique=new Set(input.map(x=>x.toLowerCase()))
  if(unique.size!==input.length)throw Error(label+'中有重名文件。')
  return [...input] as string[]
}
export function parseLocateQuery(value:unknown):LocateQuery{
  const p=inputObject(value)
  const entry=singleLine(p.entry,'入口',360)
  if(entry&&!safeFile(entry))throw Error('请指定精确的源码入口，不接受目录、通配符和链接。')
  const extras=names(p.extras??[],'补入')
  const excluded=names(p.excluded??[],'排除')
  const selection=p.directory===undefined?undefined:inputObject(p.directory)
  const prefix=singleLine(selection?.prefix,'院端 Web 前缀',140)
  if(prefix&&!safeFile(prefix+'/Check.csp'))throw Error('院端 Web 前缀只能使用安全的相对目录。')
  const directory=selection?{
    id:singleLine(selection.id,'目录编号',96,true),
    stamp:singleLine(selection.stamp,'目录版本',64,true),
    files:names(selection.files??[],'勾选引用'),...(prefix?{prefix}:{}),
    ...(selection.verifiedPath===true?{verifiedPath:true}:{})
  }:undefined
  if(directory&&directory.files.length>39)throw Error('入口外最多选择 39 个引用。')
  if([entry,...extras].some(item=>excluded.some(x=>x.toLowerCase()===item.toLowerCase())))
    throw Error('同一文件不能同时选取和排除。')
  return {query:field(p.query,'业务入口',4000),entry,menuId:singleLine(p.menuId,'菜单标识',160),
    params:singleLine(p.params,'菜单参数',1024),permission:singleLine(p.permission,'权限组',240),extras,excluded,
    ...(directory?{directory}:{})}
}

function siteOf(v:Verified){return v.context.site}
function library(session:Intake,v:Verified){
  return locatorStore(session.home,v.c.identity.profile.scope,siteOf(v),v.c.caseKey)
}
async function refresh(session:Intake,v:Verified){
  return verifiedSource(session,{...v.c.handle,reviewDigest:v.reviewDigest})
}
// An explicit recalculation with a different scope withdraws the old selection.
// Merely looking at an archive never revokes or creates an authorization.
async function withdrawal(home:string,id:string,record=false){
  const db=await openState(home)
  try{
    db.exec('CREATE TABLE IF NOT EXISTS withdrawn_plans(id TEXT PRIMARY KEY,at TEXT NOT NULL) STRICT')
    if(record)db.prepare('INSERT OR IGNORE INTO withdrawn_plans VALUES(?,?)').run(id,new Date().toISOString())
    return !!db.prepare('SELECT 1 FROM withdrawn_plans WHERE id=?').get(id)
  }finally{db.close()}
}
function trimHistory(rows:Plan[]){
  let size=0
  return rows.filter((v,i)=>i<12&&(size+=Buffer.byteLength(JSON.stringify(v)))<=210_000)
}
async function analyze(session:Intake,v:Verified,p:Params,mode:'get'|'analyze'|'freeze'|'verify'):Promise<LocatorView>{
  const store=library(session,v)
  const catalog=await store.catalog()
  if(mode==='analyze'&&p.catalogDigest!==catalog.digest)throw versionMismatch()
  const history=await store.history(v.c.caseKey)
  const latest=history[0]
  const revision=latest?.revision??0
  const sameReview=latest?.reviewDigest===v.reviewDigest
  const query=mode==='get'||mode==='verify'?(sameReview?latest.query:queryFor(v)):parseLocateQuery(p.query)
  const site=siteOf(v)
  const directoryTerm=query.query===queryFor(v).query?directoryQuery(v.c.info,query.query):query.query
  const {result,directory}=await useDirectory(session.home,v.c.identity.profile.scope,
    {site,menus:catalog.menus,sources:catalog.sources,query,directoryTerm,caseId:v.c.practiceId},mode!=='verify')
  if(Buffer.byteLength(JSON.stringify(result))>141_000)throw Error('命中内容太多，请补充入口或缩小本地样本范围。')
  const analysis=digest(JSON.stringify([v.c.identity.profile.scope,v.c.caseKey,v.reviewDigest,catalog.digest,query,result]))
  const matches=sameReview&&latest.catalog===catalog.digest&&JSON.stringify(query)===JSON.stringify(latest.query)&&
    JSON.stringify(result)===JSON.stringify(latest.result)
  if(sameReview&&!matches&&mode==='analyze')await withdrawal(session.home,latest.id,true)
  const frozen=matches&&!(await withdrawal(session.home,latest.id))?latest:undefined
  if(mode==='freeze'){
    if((p.revision!==revision&&!(frozen&&p.revision===revision-1))||p.analysis!==analysis)throw versionMismatch()
    if(!result.entry||!safeFile(result.entry))throw Error('入口不唯一或不可用，请先明确业务入口。')
    const files=names(result.files.filter(x=>x.purpose==='fetch').map(x=>x.file),'计划')
    if(!files.length||!files.includes(result.entry))throw Error('计划必须包含已确认的入口文件。')
    if((!result.complete||result.firstRound||result.issues.length>0)&&p.confirmed!==true)
      throw Error('首轮或未齐清单须先核对已知文件和未决项。')
    const note=field(p.reason,'调整依据',1200)
    if((query.extras.length||query.excluded.length)&&!note)throw Error('请说明手动调整文件范围的依据。')
    if(!frozen){
      const reason=note||result.candidates.find(m=>m.file===result.entry)?.reason||'用户确认了精确入口及本轮范围'
      const plan:Plan={id:digest(JSON.stringify([analysis,revision+1,reason])),revision:revision+1,at:new Date().toISOString(),
        catalog:catalog.digest,site,reviewDigest:v.reviewDigest,files,entry:result.entry,previous:latest?.id,
        query,result,reason,development:v.context.development,...(!v.context.development.length?{sourceOnly:true}:{})}
      await refresh(session,v)
      await store.save(v.c.caseKey,plan,revision)
      return analyze(session,v,{},'get')
    }
  }
  return {query,result,analysis,revision,frozen,stale:!!latest&&!frozen,history:trimHistory(history),directory,
    catalog:{revision:catalog.revision,at:catalog.at,digest:catalog.digest,menus:catalog.menus,
      files:catalog.sources.map(({text,...meta})=>meta)}}
}

export async function requirePlan(session:Intake,p:Params){
  const v=await verifiedSource(session,p)
  const view=await analyze(session,v,{},'verify')
  if(!view.frozen||!p.planId||p.planId!==view.frozen.id)throw versionMismatch()
  return {...v,plan:view.frozen}
}

export function locatorActions(session:Intake):Intake['actions'] {
  async function verified<T>(p:Params,fn:(v:Verified)=>Promise<T>){
    const v=await verifiedSource(session,p)
    const result=await fn(v)
    await session.state(p.epoch)
    return result
  }
  async function catalogFor(v:Verified,p:Params){
    const catalog=await library(session,v).catalog()
    if(catalog.digest!==p.catalogDigest)throw versionMismatch()
    return catalog
  }
  return {
    locateContext:async p=>{
      const c=await resolveCase(session,p)
      const {context}=await sourceContext(session,c)
      await session.state(p.epoch)
      return context
    },
    locateGet:p=>verified(p,v=>analyze(session,v,p,'get')),
    locateAnalyze:p=>session.write(()=>verified(p,v=>analyze(session,v,p,'analyze'))),
    locateFreeze:p=>session.write(()=>verified(p,v=>analyze(session,v,p,'freeze'))),
    locatePick:(p,signal)=>verified(p,async v=>{
      const revision=integer(p.catalogRevision,'样本版本')
      if((await library(session,v).catalog()).revision!==revision)throw versionMismatch()
      const paths=await session.pick(undefined,signal)
      if(!paths.length)return analyze(session,v,{},'get')
      const sources=await readSamples(paths)
      return session.write(async()=>{
        await refresh(session,v)
        if(signal?.aborted)throw Error('已取消选择。')
        await library(session,v).append({sources,replace:p.replace===true},revision)
        return analyze(session,v,{},'get')
      })
    }),
    locateMenus:p=>session.write(()=>verified(p,async v=>{
      if(!Array.isArray(p.menus)||!p.menus.length||p.menus.length>2000)
        throw Error('请选择需要登记的菜单，一次最多 2000 个。')
      const menus=p.menus as Menu[]
      const site=siteOf(v)
      if(menus.some(m=>!m||m.hospital!==site.hospital||m.version!==site.version||m.campus!==site.campus))
        throw Error('菜单医院、院区或版本与核对目标不一致。')
      await library(session,v).append({menus,replace:p.replace===true},integer(p.catalogRevision,'菜单版本'))
      return analyze(session,v,{},'get')
    })),
    locateSearch:p=>verified(p,async v=>{
      const data=await catalogFor(v,p)
      const term=singleLine(p.term,'搜索词',200,true)
      return searchSources(data.sources,term)
    }),
    locateRead:p=>verified(p,async v=>{
      const data=await catalogFor(v,p)
      const file=singleLine(p.file,'文件名',360,true)
      const src=data.sources.find(s=>s.file===file)
      if(!src||!src.sha256||src.sha256!==p.sha256)throw Error('该文件不属于当前授权样本或摘要已经改变。')
      if(src.unknownEncoding)throw Error('编码未确认，无法准确显示对应行。')
      const line=integer(p.line,'行号',1)
      const lines=src.text.split(/\r\n|\n|\r/)
      if(line>lines.length)throw Error('行号超出当前可预览范围。')
      const start=Math.max(1,line-15)
      const result:SourceExcerpt={file,sha256:src.sha256,start,total:lines.length,
        lines:lines.slice(start-1,line+24).map(s=>s.length>3000?s.slice(0,3000)+' …（此行已截断）':s)}
      return result
    })
  }
}
