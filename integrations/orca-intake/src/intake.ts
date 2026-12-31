import { randomUUID } from 'node:crypto'
import { createArchive } from './archive'
import { workspace, stale } from './archive-disk'
import { projectName } from './project-name'
import { changeProject, confirmations } from './project-operations'
import { caseIdentity, integer } from './case-context'
import { preparationStore } from './prepare-store'
import { projectRoundPath, publishSources } from './project-materials'
import { flatten } from './archive-input'
import { createBos } from './bos'
import { byStatus } from './inbox-status'
import { field, digest, profiles, type Identity } from './profile'
import { openState, privateHome } from './local'
import { selectFiles } from './picker'
import { openWorkspaceFile, type WorkspaceHost } from './workspace'
import { legacyPreview } from './legacy'
import type { ArchiveRecord, CaseInfo, CaseRow, Listings, DiscardPreview } from './case-types'
import type { OrcaWorkerApi } from 'orca/worker'

export type Params = Record<string,unknown>
type Ticket = {info:CaseInfo;epoch:string;until:number;existing?:ArchiveRecord}
export {inputObject} from './input-fields.ts'
export function publicInfo({raw,linked,...safe}:CaseInfo):CaseInfo {
  return {...safe,linked:linked.map(publicInfo)}
}
export function archiveRow(r:ArchiveRecord):CaseRow {
  return {key:'archive-'+r.id,archiveId:r.id,root:r.root,archivedAt:r.updatedAt,version:r.version,info:publicInfo(r.info),...workspace(r)}
}
const pageLimit = 100
function boundedRows<T>(rows:T[], convert:(item:T)=>CaseRow, offset=0){
  const out:CaseRow[]=[]
  let size=0
  for(let i=offset;i<rows.length && out.length<pageLimit;i++){
    const row=convert(rows[i])
    size+=Buffer.byteLength(JSON.stringify(row))
    if(size>768_000)break
    out.push(row)
  }
  return out
}
type InboxSnapshot = Listings & {token:string}
function listPage(saved:InboxSnapshot,filter:string,next?:unknown):Listings {
  const {rows:all,token,...rest}=saved
  const {matches,statuses}=byStatus(all,filter)
  // A cursor only continues this exact view of this account's snapshot.
  const prefix=digest(JSON.stringify([token,filter]))+':'
  let offset=0
  if(next!==undefined){
    const cursor=field(next,'下一页',72,true)
    offset=Number(cursor.slice(prefix.length))
    if(!Number.isSafeInteger(offset)||offset<1||offset>=matches.length||cursor!==prefix+offset)
      throw Error('列表已更新，请重新查询。')
  }
  const rows=boundedRows(matches,row=>row,offset)
  if(!rows.length&&offset<matches.length)throw Error('单条列表资料过大，请按单号直接查询。')
  const end=offset+rows.length
  return {...rest,rows,total:matches.length,statuses,snapshot:token,...(end<matches.length?{next:prefix+end}:{})}
}
function number(v:unknown) {
  const s=field(v,'单号',20,true)
  if(!/^[1-9]\d{0,19}$/.test(s))throw Error('请输入正确的数字需求序号。')
  return s
}
const localTimeout=(e:unknown)=>{
  const msg=e instanceof Error?e.message:''
  return msg && msg.length<240 && /[\u4e00-\u9fa5]/.test(msg)&&!/(?:https?:|Bearer|[A-Za-z]:\\|TOKEN|GATEWAY|[\w\-]{30,})/i.test(msg)?msg:'BOS 请求未完成，请核对连接和账号后重试。'
}
function day(value:unknown){
  const date=field(value,'日期',10)
  if(!date)return ''
  const ms=Date.parse(date)
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==date)throw Error('请输入有效日期。')
  return date
}

export function intake(host:OrcaWorkerApi, deps:{home?:string;env?:NodeJS.ProcessEnv;bos?:typeof createBos;pick?:typeof selectFiles}={}) {
  const home=deps.home??privateHome()
  const auth=profiles(host,deps.env)
  const approvals=confirmations()
  const tickets=new Map<string,Ticket>()
  const cache=new Map<string,InboxSnapshot>()
  let client:ReturnType<typeof createBos>|undefined, clientKey=''
  let changes=Promise.resolve()
  const write=<T>(fn:()=>Promise<T>)=>{
    const pending=changes.then(fn)
    changes=pending.then(()=>{},()=>{})
    return pending
  }
  const getBos=(identity:Identity)=>{
    if(!identity.settings.configured)throw Error('当前没有完整的 BOS 凭据，可在设置中配置，或先手工建档。')
    if(!client||clientKey!==identity.settings.epoch){
      const old=client
      client=(deps.bos||createBos)(identity.pair)
      clientKey=identity.settings.epoch
      if(old)void old.close().catch(()=>{})
    }
    return client
  }
  const state=async(epoch:unknown)=>{
    const identity=await auth.requireCurrent(epoch)
    return {identity,archive:createArchive(home,identity.profile)}
  }
  async function createPreview(info:CaseInfo,identity:Identity,warning?:string){
    const {settings,profile}=identity
    const store=createArchive(home,profile)
    const existing=(await store.matching(info.source,[info.number])).get(info.number)
    const suggested=existing?.info.hospital || (info.group?await store.suggest(info.group):'')
    const key=randomUUID()
    await auth.requireCurrent(settings.epoch)
    for(const [k,v] of tickets) if(v.until<Date.now())tickets.delete(k)
    if(tickets.size>=100)tickets.delete(tickets.keys().next().value!)
    tickets.set(key,{info:structuredClone(info),epoch:settings.epoch,existing,until:Date.now()+30*60_000})
    const issues:string[]=warning?[warning]:[]
    if(info.hospital && suggested && info.hospital!==suggested)issues.push('来源医院与已登记的归属不一致，请先核对。')
    return {key,...(existing?workspace(existing):{}),info:publicInfo(info),suggested,issues,archiveId:existing?.id,root:existing?.root,version:existing?.version,archivedAt:existing?.updatedAt}
  }
  function ticket(key:unknown,id:Identity){
    const item=tickets.get(String(key))
    if(!item||item.epoch!==id.settings.epoch||item.until<Date.now())throw Error('预览已过期，请重新打开这条需求。')
    return item
  }
  async function timeline(phase:string,scope:string,started:number,outcome:string){
    const db=await openState(home)
    try{
      db.exec('CREATE TABLE IF NOT EXISTS intake_events(run TEXT PRIMARY KEY,scope TEXT,stage TEXT,started INTEGER,elapsed INTEGER,outcome TEXT) STRICT')
      db.prepare('INSERT INTO intake_events VALUES(?,?,?,?,?,?)').run(randomUUID(),scope,phase,started,Math.max(0,Date.now()-started),outcome)
    }finally{db.close()}
  }
  async function lookup<T>(identity:Identity,stage:string,fn:()=>Promise<T>){
    const now=Date.now()
    let status='failed'
    try {
      const result=await fn()
      await auth.requireCurrent(identity.settings.epoch)
      status='ok'
      return result
    }catch(e){throw Error(localTimeout(e))}
    finally{await timeline(stage,identity.profile.scope,now,status)}
  }
  async function recent(p:Params):Promise<Listings>{
    const {identity,archive}=await state(p.epoch)
    // The extra row detects truncation without inspecting more project directories.
    const all=await archive.list(p.pending===true?'pending':'active',pageLimit+1)
    const rows=boundedRows(all,archiveRow)
    await auth.requireCurrent(p.epoch)
    return {rows,at:new Date().toISOString(),account:identity.settings.account,...(rows.length<all.length?{error:'当前显示最近 '+rows.length+' 条，更多档案可按单号查找。'}:{})}
  }
  async function search(p:Params,signal?:AbortSignal):Promise<Listings>{
    const {identity,archive}=await state(p.epoch)
    const {acceptor,account,epoch}=identity.settings
    if(!acceptor)throw Error('请先在设置中填写 BOS 接受人。')
    const query=field(p.query,'搜索内容',200)
    const date=day(p.date),date2=day(p.date2)
    if(date&&date2&&date>date2)throw Error('开始日期不能晚于结束日期。')
    const key=digest(JSON.stringify([epoch,acceptor,query,date,date2]))
    const filter=field(p.statusFilter,'BOS 状态',43)||'all'
    if(p.next!==undefined||p.snapshot!==undefined){
      const saved=cache.get(key)
      if(!saved||(p.snapshot!==undefined&&p.snapshot!==saved.token))throw Error('列表已更新，请重新查询。')
      await auth.requireCurrent(epoch)
      return listPage(saved,filter,p.next)
    }
    try{
      const items=await lookup(identity,'list',()=>getBos(identity).list(acceptor,{query,date:date||undefined,date2:date2||undefined},signal))
      const active=await archive.matching('BOS',items.map(item=>item.number))
      const all=items.map(info=>{
        const existing=active.get(info.number)
        return {info:publicInfo(info),workspace:existing?workspace(existing).workspace:undefined,key:'list-'+info.number,archiveId:existing?.id,root:existing?.root,version:existing?.version}
      })
      const saved={rows:all,account,at:new Date().toISOString(),token:randomUUID()}
      const result=listPage(saved,filter)
      await auth.requireCurrent(epoch)
      if(cache.size>=10&&!cache.has(key))cache.delete(cache.keys().next().value!)
      cache.set(key,saved)
      return result
    }catch(e){
      await auth.requireCurrent(epoch)
      const previous=cache.get(key)
      if(previous)return {...listPage(previous,filter),stale:true,error:localTimeout(e)}
      throw e
    }
  }
  async function detail(p:Params,signal?:AbortSignal){
    const {identity}=await state(p.epoch)
    const requested=number(p.number)
    const info=await lookup(identity,'detail',()=>getBos(identity).detail(requested,signal))
    if(info.number!==requested)throw Error('返回单号与所查不一致。')
    return createPreview(info,identity)
  }
  async function manual(p:Params){
    const {identity}=await state(p.epoch)
    return createPreview({number:field(p.number,'单号',90)||'MANUAL-'+randomUUID().slice(0,12),
      source:'manual',title:field(p.title,'标题',400,true),hospital:field(p.hospital,'医院',160),
      summary:field(p.summary,'描述',80_000),linked:[],attachments:[]},identity)
  }
  async function legacy(p:Params,signal?:AbortSignal){
    const {identity}=await state(p.epoch)
    const paths=await (deps.pick||selectFiles)(undefined,signal)
    if(!paths.length)return null
    if(paths.length!==1)throw Error('请选择一个旧档案的 requirement.json。')
    return createPreview(await legacyPreview(paths[0]),identity,'旧档案仅导入文字，按本地材料记录。未跟随文件中记录的路径或链接。')
  }
  async function file(p:Params,signal?:AbortSignal) {
    const {identity,archive}=await state(p.epoch)
    const t=ticket(p.key,identity)
    const info=structuredClone(t.info)
    const hospital=field(p.hospital,'医院',160,true)
    if(info.source==='BOS' && info.hospital && info.hospital!==hospital)throw Error('与来源医院不一致，请重新核对。')
    info.hospital=hospital
    const linkId=field(p.linkId,'关联档案',128)
    const linked=linkId?await archive.get(linkId):null
    if(linked&&(info.source!=='BOS'||linked.info.source!=='manual'||linked.info.hospital!==hospital))throw Error('只能将同医院的手工档案关联到这条 BOS 需求。')
    const name=p.projectName===undefined?undefined:projectName(p.projectName,info.title)
    const files=await collectFiles(p,info,identity,signal)
    const record=await archive.file(info,{remember:p.remember===true,linkId:linkId||undefined,files,
      expectedId:linked?.id??t.existing?.id,expectedVersion:linked?.version??t.existing?.version??0,projectName:name})
    t.existing=record
    cache.clear()
    return archiveRow(record)
  }
  async function collectFiles(p:Params,info:CaseInfo,identity:Identity,signal?:AbortSignal){
    const selected=p.selected??[]
    const eligible=flatten(info)
    if(!Array.isArray(selected)||selected.length>20||selected.some(id=>!eligible.some(a=>a.id===id)))throw Error('所选附件不属于这次预览。')
    const files:Record<string,Uint8Array>=Object.create(null)
    let size=0
    for(const a of eligible){
      if(!selected.includes(a.id))continue
      if(signal?.aborted)throw Error('已取消下载。')
      await auth.requireCurrent(p.epoch)
      try {
        const data=await getBos(identity).download(a.id,signal)
        size+=data.byteLength
        if(size>64*1024*1024)throw Error('附件超过大小限制。')
        files[a.id]=data
      }catch{a.state='failed'}
    }
    if(signal?.aborted)throw Error('已取消建档。')
    await auth.requireCurrent(p.epoch)
    return files
  }
  async function inspected(p:Params){
    const {identity,archive}=await state(p.epoch)
    const {record,state:location}=await archive.inspect(field(p.archiveId,'档案',128,true),integer(p.version,'版本',1))
    await auth.requireCurrent(p.epoch)
    return {identity,archive,record,location}
  }
  async function discardPreview(p:Params):Promise<DiscardPreview>{
    const {identity,record,location}=await inspected(p)
    if(record.retiredAt||!location.workspaceStamp)throw stale()
    return {root:record.root,number:record.info.number,title:record.info.title,hospital:record.info.hospital,
      missing:location.workspace==='missing',token:approvals.issue(identity.settings.epoch,record,location.workspaceStamp)}
  }
  async function change(p:Params,kind:'discard'|'refile',signal?:AbortSignal){
    const expected=kind==='discard'?approvals.take(p):field(p.workspaceStamp,'项目状态',64,true)
    if(p.confirmed!==true||p.root!==undefined||p.path!==undefined)throw stale()
    const {identity,archive,record,location}=await inspected(p)
    if(location.workspaceStamp!==expected)throw stale()
    let fresh:CaseInfo|undefined, files:Record<string,Uint8Array>|undefined, name=''
    if(kind==='refile'){
      if(location.workspace!=='missing'&&location.workspace!=='pending')throw stale()
      name=projectName(p.projectName,record.info.title)
      if(p.key!=='archive-'+record.id){
        const t=ticket(p.key,identity)
        if(t.existing?.id!==record.id||t.existing.version!==record.version)throw stale()
        fresh=structuredClone(t.info)
        if(fresh.hospital&&fresh.hospital!==record.info.hospital)throw Error('来源医院已变化，请先核实。')
        fresh.hospital=record.info.hospital
        files=await collectFiles(p,fresh,identity,signal)
      }
    }
    const saved=await changeProject(home,identity.profile.scope,record,async()=>{
      await auth.requireCurrent(p.epoch)
      if(signal?.aborted)throw Error('操作已取消。')
      return kind==='discard'?archive.discard(record.id,record.version,expected):
        archive.refile(record.id,record.version,expected,name,fresh,files)
    })
    for(const [key,t] of tickets)if(t.existing?.id===record.id||
       t.info.source===record.info.source&&t.info.number===record.info.number)tickets.delete(key)
    cache.clear()
    return archiveRow(saved)
  }
  async function projectNotes(p:Params,save=false){
    const {identity,archive}=await state(p.epoch)
    const id=field(p.archiveId,'档案',128,true)
    const version=integer(p.version,'版本',1)
    const editRound=p.editRound===undefined?undefined:integer(p.editRound,'修改次数',1)
    if(!save&&editRound===undefined&&!p.refreshNotes){
      const {record}=await archive.inspect(id,version)
      if(record.retiredAt)throw stale()
      const owner=digest(JSON.stringify([identity.profile.scope,caseIdentity(record.info,record).caseKey]))
      const data=await preparationStore(home,owner).read()
      if(data.jobs.length)publishSources(record,data.jobs)
    }
    await auth.requireCurrent(p.epoch)
    const result=await archive.projectNotes(id,version,save?{notes:p.notes,stamp:p.stamp}:undefined,editRound,p.refreshNotes===true)
    await auth.requireCurrent(p.epoch)
    if(result.notes.length>60000)throw Error('补充说明超过 60000 字，请直接在对应目录中编辑修改说明.md。')
    return result
  }
  const actions:Record<string,(p:Params,signal?:AbortSignal)=>Promise<unknown>>={
    settings:async()=>(await auth.current()).settings,
    saveSettings:p=>write(async()=>{
      const result=await auth.update(p)
      approvals.clear()
      tickets.clear()
      cache.clear()
      const old=client; client=undefined
      if(old)await old.close().catch(()=>{})
      return result
    }),
    recent,search,detail,legacy,manual,file:(p,s)=>write(()=>file(p,s)),
    projectNotes:p=>write(()=>projectNotes(p)),
    saveProjectNotes:p=>write(()=>projectNotes(p,true)),
    openProjectRound:async p=>{
      const {record,location}=await inspected(p)
      if(location.workspace||record.retiredAt)throw stale()
      const file=projectRoundPath(record,integer(p.round,'修改次数',1))
      await auth.requireCurrent(p.epoch)
      await openWorkspaceFile(record.root,file,{host:host as unknown as WorkspaceHost,register:true})
      return {path:file}
    },
    discardPreview,discardArchive:(p,s)=>write(()=>change(p,'discard',s)),
    refile:(p,s)=>write(()=>change(p,'refile',s)),
    workspaceStatus:async p=>(await inspected(p)).location,
    openCase:async p=>{
      const {archive}=await state(p.epoch)
      const saved=await archive.get(field(p.archiveId,'档案',128,true))
      await auth.requireCurrent(p.epoch)
      await archive.projectNotes(saved.id,saved.version)
      await openWorkspaceFile(saved.root,'需求说明.md',{host:host as unknown as WorkspaceHost,register:true})
      return {path:saved.root}
    }
  }
  return {home,state,write,ticket,collectFiles,actions,host,pick:deps.pick||selectFiles,close:async()=>{await client?.close()}}
}
export type Intake=ReturnType<typeof intake>
