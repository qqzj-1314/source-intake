import type {Site} from './review-types'
import type {LocateInput,LocateResult,Menu} from './locator-types'
import type {Detail,DirectoryPicks,Match} from './directory-types'
import {directoryStore} from './directory-db'
import {locate} from './locator-engine'
import {excluded,fold,key,safeFile} from './locator-graph'

const wire=(file:string,prefix='')=>!prefix||/\.cls$/i.test(file)?file:prefix+'/'+file
function refused(issue:string):LocateResult{
  return {entry:'',files:[],issues:[issue],links:[],regression:[],candidates:[],complete:false,firstRound:false}
}
function checkedMenu(item:Match,site:Site,entry:string):Menu{
  return {...site,id:'目录·'+(item.originalId||item.id),name:item.name,path:item.path,file:entry,params:item.params,
    script:'',permission:item.permission,enabled:true,aliases:[]}
}

// Rebuild the plan from the stored, scoped snapshot for every analyze/freeze/use.
// No repository hash is evidence for the bytes actually installed at a hospital.
function plan(input:LocateInput,detail:Detail):LocateResult{
  const q=input.query,selection=q.directory!
  const item=detail.item
  const entry=wire(item.wire,selection.prefix)
  if(!item.usable||!safeFile(entry)||q.entry!==entry||q.menuId||q.params!==item.params)
    return refused('目录入口或参数已变化，请重新选择。')
  if(item.permission&&q.permission!==item.permission)
    return refused('请先核实并填写该菜单要求的权限组。')
  if(key(item.name)&&excluded(key(q.query),key(item.name)))return refused('该菜单在需求排除范围内，请先复核。')
  if(input.menus.some(m=>[entry,item.wire,item.file].map(fold).includes(fold(m.file))&&
    (!m.enabled||m.permission&&m.permission!==q.permission||m.params&&m.params!==q.params)))
    return refused('本院已登记的菜单限制与目录冲突，请先按菜单核实权限和参数。')
  const menu=checkedMenu(item,input.site,entry)
  const result=locate({...input,menus:[...input.menus,menu],query:{...q,menuId:menu.id}})
  if(!result.entry)return result
  // Previously indexed hospital samples can reference more files than the user
  // selected. Keep that evidence visible without broadening the transfer.
  const requested=new Set([entry,...q.extras,...selection.files.map(raw=>wire(raw,selection.prefix))].map(fold))
  for(const f of result.files){
    if(f.purpose==='fetch'&&!requested.has(fold(f.file))){
      f.purpose='reference'
      f.reason='本院样本另有引用，未勾选 · '+f.reason
    }
  }
  const links=new Map(detail.deps.map(d=>[d.file,d]))
  const blocked=new Set(q.excluded.map(fold))
  for(const raw of selection.files){
    const dep=links.get(raw)
    const file=wire(raw,selection.prefix)
    if(!dep||!safeFile(file)||(!file.includes('/')&&!/\.cls$/i.test(file)))
      return refused('依赖不属于当前入口的可核实引用，请重新选择。')
    if(blocked.has(fold(file))||excluded(key(q.query),key(file.split('/').at(-1)!))){
      result.issues.push('已排除勾选的引用 · '+file)
      continue
    }
    const prior=result.files.find(f=>fold(f.file)===fold(file))
    if(prior?.purpose==='excluded'||prior?.purpose==='fetch')continue
    if(result.files.filter(f=>f.purpose==='fetch').length>=40)
      return refused('已选文件超过单批 40 个，请缩小范围后再确认。')
    const from=wire(dep.from,selection.prefix)
    const added={file,purpose:'fetch' as const,role:'dependency' as const,line:dep.line,
      reason:'本组源码 '+from+' 第 '+dep.line+' 行引用，已勾选，待核对院端版本'}
    if(prior)Object.assign(prior,added)
    else result.files.push(added)
    result.links.push({from,line:dep.line,reference:raw,to:file})
  }
  result.issues.unshift('本组目录只提供定位线索，请核实院端路径、权限与版本。',...item.flags)
  if(detail.unresolved||detail.more)result.issues.push('仍有同名、缺件或未展开的引用，取回后核对。')
  result.complete=false
  result.firstRound=true
  return result
}

export async function useDirectory(home:string,scope:string,input:LocateInput,withSuggestions=true):
  Promise<{result:LocateResult;directory?:DirectoryPicks}>{
  const store=directoryStore(home,scope)
  const {site,query}=input
  const index=await store.index(site)
  if(!index.hasSources&&!index.hasMenus&&!query.directory)return {result:locate(input)}
  // Rechecking a frozen plan still reloads and verifies the catalog. Ranking
  // unrelated entries and looking up similar requests is display-only work.
  const directory=withSuggestions?index.suggest(site,input.directoryTerm||query.query,'',input.caseId):undefined
  const choice=query.directory
  if(!choice)return {result:locate(input),directory}
  if(index.stamp!==choice.stamp)
    return {result:refused('原目录快照已更新，旧清单已失效。请重新核对入口、参数与依赖。'),directory}
  const detail=index.detail(choice.id)
  if(index.hasMenus&&detail.item.kind!=='menu'&&(!detail.item.independent||!choice.verifiedPath))
    return {result:refused('已有菜单必须从本院入口选择。未关联的子页须先核实院端路径和权限。'),directory}
  if(directory&&!directory.items.some(r=>r.id===choice.id))directory.items.unshift({...detail.item,reason:'已选目录入口'})
  return {result:plan(input,detail),directory}
}
