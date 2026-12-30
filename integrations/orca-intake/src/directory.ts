import {randomUUID} from 'node:crypto'
import {field} from './profile'
import {singleLine,integer,resolveCase} from './case-context'
import {staleDirectory} from './directory-search'
import {inputObject,type Intake,type Params} from './intake'
import {selectSourceRoot} from './picker'
import {directoryStore} from './directory-db'
import {readDirectoryInput} from './directory-input'
import type {Site} from './review-types'
import type {Batch,Kind,Filter} from './directory-types'

function siteOf(value:unknown):Site|undefined{
  if(value==null)return
  const v=inputObject(value)
  return {hospital:singleLine(v.hospital,'医院',180,true),campus:singleLine(v.campus,'院区',180),
    version:singleLine(v.version,'版本',160,true)}
}
type Selected={scope:string;epoch:string;site?:Site;stamp:string;kind:Kind;path:string;expires:number;batch?:Batch}
type Options={folder?:typeof selectSourceRoot;load?:typeof readDirectoryInput}
const expired=()=>Error('导入预览已失效或账号已变化，请重新选择文件。')
const filters:Filter[]=['all','menus','linked','source','review','reports','disabled','notes','pages','indirect','recommended']

export function directoryActions(session:Intake,opts:Options={}):Intake['actions']{
  // Neither a path nor row contents submitted from an editor can select a file.
  const pending=new Map<string,Selected>()
  type Store=ReturnType<typeof directoryStore>
  type Index=Awaited<ReturnType<Store['index']>>
  let snapshot:{version:string;index:Index;expires:number}|undefined
  // Reuse the verified catalog while the user opens successive result rows.
  // Analyze, freeze and fetch never use the UI cache.
  async function display(store:Store,epoch:string,site?:Site,expected?:string){
    const state=await store.displayVersion(site)
    if(expected!==undefined&&expected!==state.stamp)throw staleDirectory()
    const version=epoch+state.version
    if(snapshot&&version===snapshot.version&&Date.now()<snapshot.expires)return snapshot.index
    const index=await store.index(site,state.stamp)
    snapshot={index,version,expires:Date.now()+60_000}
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
      snapshot=undefined
      return finish(p,store.apply({...item,batch:item.batch}))
    }),
    directorySearch:async p=>{
      const {store,epoch}=await context(p)
      const filter=(p.filter??'all') as Filter
      if(!filters.includes(filter))throw Error('请选择有效的检索范围。')
      const site=siteOf(p.site)
      const term=field(p.term,'搜索词',4000)
      const index=await display(store,epoch,site)
      const page=index.search(term,filter,integer(p.offset??0,'分页位置'),20,false,await ignore(p))
      await session.state(p.epoch)
      return page
    },
    directorySuggest:async p=>{
      const {store,epoch}=await context(p)
      const site=siteOf(p.site)
      if(!site)throw Error('请选择已核实的医院与版本。')
      const index=await display(store,epoch,site)
      const result=index.suggest(site,field(p.term,'业务入口',4000),singleLine(p.preferred,'目录条目',96),await ignore(p))
      await session.state(p.epoch)
      return result
    },
    directoryDetail:async p=>{
      const {store,epoch}=await context(p)
      const index=await display(store,epoch,siteOf(p.site),singleLine(p.stamp,'目录版本',64,true))
      const result=index.detail(singleLine(p.id,'目录条目',96,true))
      await session.state(p.epoch)
      return result
    },
    directoryNote:p=>session.write(async()=>{
      const {store}=await context(p)
      const description=field(p.description,'实际描述',600)
      if(!Array.isArray(p.tags)||p.tags.length>20)throw Error('个人标签最多 20 个。')
      const tags=[...new Set(p.tags.map(t=>singleLine(t,'标签',48,true)))]
      if(/(?:password|token|authorization|密钥|密码)\s*[:=]|Bearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY/i.test([description,...tags].join(' ')))
        throw Error('请勿在目录中登记凭据。')
      const stamp=await finish(p,store.note(siteOf(p.site),singleLine(p.id,'目录条目',96,true),
        singleLine(p.stamp,'目录版本',64,true),{description,tags}))
      return {stamp}
    })
  }
}
