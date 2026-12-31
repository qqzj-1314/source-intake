import {randomUUID} from 'node:crypto'
import {field} from './profile'
import {singleLine,integer,resolveCase} from './case-context'
import {staleDirectory} from './directory-search'
import {inputObject,type Intake,type Params} from './intake'
import {selectSourceRoot} from './picker'
import {directoryStore} from './directory-db'
import {readNote} from './source-map-store'
import {readDirectoryInput} from './directory-input'
import type {Site} from './review-types'
import type {Batch,Kind,Filter} from './directory-types'

function siteOf(value:unknown,allowLocal=false):Site|undefined{
  if(value==null)return
  const v=inputObject(value)
  return {hospital:singleLine(v.hospital,'医院',180,true),campus:singleLine(v.campus,'院区',180),
    version:singleLine(v.version,'版本',160,!allowLocal)}
}
type Selected={scope:string;epoch:string;site?:Site;stamp:string;kind:Kind;path:string;expires:number;batch?:Batch}
type Options={folder?:typeof selectSourceRoot;load?:typeof readDirectoryInput}
const expired=()=>Error('导入预览已失效或账号已变化，请重新选择文件。')
const filters:Filter[]=['all','team','menus','linked','source','review','reports','disabled','notes','pages','indirect','recommended']

export function directoryActions(session:Intake,opts:Options={}):Intake['actions']{
  // Neither a path nor row contents submitted from an editor can select a file.
  const pending=new Map<string,Selected>()
  type Store=ReturnType<typeof directoryStore>
  type Index=Awaited<ReturnType<Store['index']>>
  const lifetime=60_000
  let snapshot:{version:string;index:Index;expires:number;timer:NodeJS.Timeout}|undefined
  function clearSnapshot(){
    if(snapshot)clearTimeout(snapshot.timer)
    snapshot=undefined
  }
  // Reuse the verified catalog while the user opens successive result rows.
  // Analyze, freeze and fetch never use the UI cache.
  async function display(store:Store,epoch:string,signal?:AbortSignal,site?:Site,expected?:string){
    signal?.throwIfAborted()
    const state=await store.displayVersion(site)
    signal?.throwIfAborted()
    if(expected!==undefined&&expected!==state.stamp)throw staleDirectory()
    const version=epoch+state.version
    if(snapshot&&version===snapshot.version&&Date.now()<snapshot.expires)return snapshot.index
    clearSnapshot() // Release a large stale snapshot before loading its replacement.
    const index=await store.index(site,state.stamp)
    signal?.throwIfAborted()
    // A concurrent read may have populated the slot while we were awaiting I/O.
    clearSnapshot()
    const timer=setTimeout(clearSnapshot,lifetime)
    timer.unref?.()
    snapshot={index,version,expires:Date.now()+lifetime,timer}
    return index
  }
  const ignore=async(p:Params)=>p.key?(await resolveCase(session,p)).practiceId:''
  const take=(token:unknown,scope:string,epoch:string)=>{
    const id=singleLine(token,'预览编号',64,true)
    const item=pending.get(id)
    if(!item||item.expires<Date.now()||item.scope!==scope||item.epoch!==epoch)throw expired()
    return {id,item}
  }
  const context=async(p:Params)=>{
    const {identity}=await session.state(p.epoch)
    const scope=identity.profile.scope,epoch=identity.settings.epoch
    return {scope,epoch,store:directoryStore(session.home,scope)}
  }
  async function finish<T>(p:Params,promise:Promise<T>){
    const result=await promise
    await session.state(p.epoch)
    return result
  }
  return {
    directoryOverview:async p=>finish(p,(await context(p)).store.overview()),
    sourceMapList:async p=>finish(p,(await context(p)).store.mapList(integer(p.offset??0,'分页位置'),singleLine(p.stamp,'目录版本',64))),
    sourceMapSave:p=>session.write(async()=>{
      const {store}=await context(p)
      const result=await finish(p,store.mapSave(singleLine(p.stamp,'目录版本',64,true),p.edits))
      clearSnapshot()
      return result
    }),
    directoryPick:async(p,signal)=>{
      const {scope,epoch,store}=await context(p)
      const site=siteOf(p.site),kind=p.kind
      if(kind!=='menu'&&kind!=='source')throw Error('请选择资料类型。')
      if(kind==='menu'&&!site)throw Error('请选择医院或填写导入范围。')
      const stamp=await store.stamp(site)
      const chosen=kind==='menu'?await session.pick(undefined,signal):await (opts.folder||selectSourceRoot)(signal)
      await session.state(epoch)
      signal?.throwIfAborted()
      if(!chosen.length)return {canceled:true}
      if(chosen.length!==1||kind==='menu'&&!/\.xlsx$/i.test(chosen[0]))throw Error('请选择一个菜单 xlsx 文件或一个源码目录。')
      for(const [token,selection] of pending)if(selection.expires<Date.now()||selection.epoch!==epoch)pending.delete(token)
      while(pending.size>=3)pending.delete(pending.keys().next().value!)
      const token=randomUUID()
      pending.set(token,{scope,epoch,site,stamp,kind,path:chosen[0],expires:Date.now()+600_000})
      return {token}
    },
    directoryInspect:async(p,signal)=>{
      const {scope,epoch,store}=await context(p)
      const {item,id}=take(p.token,scope,epoch)
      if(item.batch||!item.path)throw expired()
      const file=item.path
      item.path=''
      try{
        const batch=await (opts.load||readDirectoryInput)(item.kind,file,signal)
        if(batch.kind!==item.kind)throw expired()
        signal?.throwIfAborted()
        await session.state(epoch)
        take(id,scope,epoch)
        item.batch=batch
        return await finish(p,store.preview({...item,batch},id))
      }catch(err){pending.delete(id);throw err}
    },
    directoryDiscard:async p=>{
      const {scope,epoch}=await context(p)
      const {id}=take(p.token,scope,epoch)
      pending.delete(id)
      return {discarded:true}
    },
    directoryApply:(p,signal)=>session.write(async()=>{
      const {scope,epoch,store}=await context(p)
      const {item,id}=take(p.token,scope,epoch)
      if(!item.batch||p.confirmed!==true)throw Error('请在预览后确认本次范围和变更。')
      if(JSON.stringify(siteOf(p.site))!==JSON.stringify(item.site))throw expired()
      signal?.throwIfAborted()
      pending.delete(id)
      clearSnapshot()
      return finish(p,store.apply({...item,batch:item.batch}))
    }),
    directorySearch:async(p,signal)=>{
      const {store,epoch}=await context(p)
      const filter=(p.filter??'all') as Filter
      if(!filters.includes(filter))throw Error('请选择有效的检索范围。')
      const site=siteOf(p.site)
      const term=field(p.term,'搜索词',4000)
      const index=await display(store,epoch,signal,site)
      const ignored=await ignore(p)
      signal?.throwIfAborted()
      const page=index.search(term,filter,integer(p.offset??0,'分页位置'),20,false,ignored)
      await session.state(p.epoch)
      return page
    },
    directorySuggest:async(p,signal)=>{
      const {store,epoch}=await context(p)
      const site=siteOf(p.site)
      if(!site)throw Error('请选择已核实的医院与版本。')
      const index=await display(store,epoch,signal,site)
      const ignored=await ignore(p)
      signal?.throwIfAborted()
      const result=index.suggest(site,field(p.term,'业务入口',4000),singleLine(p.preferred,'目录条目',96),ignored)
      await session.state(p.epoch)
      return result
    },
    directoryDetail:async(p,signal)=>{
      const {store,epoch}=await context(p)
      const index=await display(store,epoch,signal,siteOf(p.site,true),singleLine(p.stamp,'目录版本',64,true))
      const result=index.detail(singleLine(p.id,'目录条目',96,true))
      await session.state(p.epoch)
      return result
    },
    directoryNote:p=>session.write(async()=>{
      const {store}=await context(p)
      const note=readNote(p.description,p.tags)
      const stamp=await finish(p,store.note(siteOf(p.site),singleLine(p.id,'目录条目',96,true),
        singleLine(p.stamp,'目录版本',64,true),note))
      return {stamp}
    })
  }
}
