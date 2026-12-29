import {posix} from 'node:path'
import {excluded,fold,key,safeFile} from './locator-graph.ts'
import type {Dep,Detail,DirectoryPage,DirectoryPicks,Entry,Filter,Match,Note} from './directory-types'
import type {Site} from './review-types'

export type Annotated = Entry & Partial<Note>
export const staleDirectory=()=>Error('目录或标签已更新，请刷新并重新选择对应入口。')
const component=/^(?:websys\.default(?:\.hisui)?|dhccpmrunqianreport(?:group)?)\.csp$/i
const label=(s:string)=>key(s).slice(0,512)
function index(rows:Annotated[],fn:(x:Entry)=>string){
  const map=new Map<string,Annotated[]>()
  for(const r of rows){
    const name=fold(fn(r))
    if(!name)continue
    const values=map.get(name)||[]
    values.push(r)
    map.set(name,values)
  }
  return map
}

function score(row:Annotated,words:string[],query:string,source?:Annotated){
  if(!query)return {score:0,reason:''}
  let top=0,reason=''
  const filename=row.file&&posix.basename(row.file)
  const take=(n:number,r:string)=>{if(n>top){top=n;reason=r}}
  const check=(v:string|undefined,r:string,priority:number)=>{
    if(!v)return
    const term=label(v)
    if(!term||excluded(query,term))return
    if(term===query)take(2000+priority,r+'完全匹配')
    else if(term.length>=2&&words.includes(term))
      take(1640+Math.min(term.length,100)+priority,r+'与需求中的完整短语匹配')
    else if(term.length>=2&&words.some(w=>w.includes(term)))
      take(1000+Math.min(term.length,28)*14+priority,r+'出现在需求中')
    else if(term.includes(query))take(600+priority-Math.min(term.length,100),r+'包含检索词')
  }
  check(row.name,row.kind==='menu'?'菜单名':'文件名',80)
  check(row.title,'页面标题',64)
  check(row.code,'内部名称',75)
  check(row.originalId,'菜单编号',4)
  check(row.file,'入口路径',70)
  check(filename,'入口文件',72)
  check(row.report,'报表名',76)
  check(row.path,'完整路径',68)
  check(row.params,'菜单参数',60)
  check(row.description,'实际描述',54)
  for(const tag of row.tags||[])check(tag,'个人标签',78)
  if(source){
    check(source.title,'关联页面标题',60)
    check(source.path,'本组相对路径',63)
    check(source.file,'本组入口',67)
    check(source.description,'本组文件描述',51)
    for(const tag of source.tags||[])check(tag,'本组文件标签',74)
  }
  if(!top&&query.length>=3){
    // Similar terms are hints only. A token crossing a sentence is not an exact hit.
    for(const value of [row.name,row.title,row.description,...(row.tags||[])]){
      if(!value||!/[一-龥]/.test(value))continue
      const word=label(value).slice(0,80)
      if(word.length<3||excluded(query,word))continue
      let common=0
      for(let i=1;i<word.length;i++)if(query.includes(word.slice(i-1,i+1)))common++
      if(common>=2&&common*3>=word.length-1)take(Math.round(350*common/(word.length-1)),'业务词相近，需核实')
    }
  }
  return {score:top,reason}
}

export function directoryIndex(menus:Annotated[],repo:Annotated[],stamp:string){
  const byFile=index(repo,r=>r.file)
  const byName=index(repo,r=>r.name)
  const byStem=index(repo,r=>r.report.replace(/\.(?:raq|rpx)$/i,''))
  const byCaption=index(menus.filter(m=>m.state==='ready'),r=>key(r.name))
  const resolve=(m:Annotated):Annotated[]=>{
    if(m.kind==='source')return m.file?byFile.get(fold(m.file))||[]:[m]
    if(m.report)return byName.get(fold(m.report))||[]
    if(!m.file||m.state==='report'||component.test(posix.basename(m.file)))return []
    return (m.file.includes('/')?byFile:byName).get(fold(m.file))||[]
  }
  const mapped=menus.filter(m=>!m.report&&resolve(m).length===1)
  const eligible=(row:Annotated,target?:Annotated)=>{
    const wire=target?.file||''
    return !!target&&!!wire&&safeFile(wire)&&(wire.includes('/')||/\.cls$/i.test(wire))&&
      target.state==='ready'&&row.state==='ready'&&!component.test(posix.basename(wire))
  }
  const numbers={
    matched:mapped.length,pages:menus.filter(m=>/\.csp$/i.test(m.file)).length,
    selectable:mapped.filter(m=>eligible(m,resolve(m)[0])).length,
    distinct:new Set(mapped.map(m=>fold(resolve(m)[0].file))).size,
    reportsMatched:menus.filter(m=>m.report&&resolve(m).length===1).length,
  }
  function item(row:Annotated,rank={score:0,reason:''}):Match{
    const {refs,hash,...data}=row
    const links=resolve(row)
    const target=links.length===1?links[0]:undefined
    const flags=[...row.flags]
    if(links.length>1)flags.push('本组存在多个同名目标')
    if(!links.length&&row.report&&byStem.has(fold(row.report.replace(/\.(?:raq|rpx)$/i,''))))flags.push('同名模板扩展名不一致')
    if(!links.length&&component.test(posix.basename(row.file)))flags.push('公共入口，需核实业务组件')
    if(row.kind==='menu'&&(byCaption.get(key(row.name))?.length||0)>1)flags.push('多个同名菜单，核对路径与参数')
    if(target?.state==='unsupported')flags.push('本组文件不可自动定位')
    const wire=target?.file||''
    // A matching repository file is a clue, not permission to download a hospital file.
    const usable=eligible(row,target)
    return {...data,flags,wire,repo:target?.path||'',linked:links.length,usable,...rank,
      description:row.description||'',tags:row.tags||[]}
  }

  function search(term:string,filter:Filter='all',offset=0,limit=20):DirectoryPage{
    const query=key(term)
    const words=term.split(/[，,。；;！!？?\r\n]+/).map(key).filter(Boolean).slice(0,100)
    const scope=filter==='source'?repo:filter==='notes'||(filter==='all'&&(query||!menus.length))?[...menus,...repo]:menus
    const results:{row:Annotated;rank:{score:number;reason:string};order:number}[]=[]
    for(const row of scope){
      if(filter==='linked'&&(!row.file||row.report||resolve(row).length!==1))continue
      if(filter==='reports'&&row.state!=='report'&&!row.report)continue
      if(filter==='disabled'&&row.state!=='disabled')continue
      if(filter==='notes'&&!row.tags?.length&&!row.description)continue
      if(filter==='review'&&row.state!=='broken'&&row.state!=='dynamic'&&
          !(row.state==='ready'&&(resolve(row).length!==1||(byCaption.get(key(row.name))?.length||0)>1)))continue
      const linked=query&&row.kind==='menu'&&!row.report?resolve(row):[]
      const rank=score(row,words,query,linked.length===1?linked[0]:undefined)
      if(query&&!rank.score)continue
      let order=rank.score
      if(row.state==='disabled')order-=filter==='disabled'?0:1600
      else if(row.state==='group')order-=500
      else if(row.kind==='menu'){
        order+=18
        if(resolve(row).length===1)order+=4
        if(row.state==='broken'||row.state==='dynamic'||row.state==='unsupported')order-=60
        if(query&&row.params&&query.includes(key(row.params)))order+=115
        if(query&&row.permission&&query.includes(key(row.permission)))order+=80
        // A parent helps break ties. Its contribution must stay below the
        // difference between a full caption and a concatenated parent path.
        if(query&&row.path.split(' / ').slice(0,-1).some(part=>key(part).length>1&&query.includes(key(part))))order+=7
      }
      results.push({row,rank,order})
    }
    results.sort((a,b)=>b.order-a.order||(a.row.row||0)-(b.row.row||0)||a.row.path.localeCompare(b.row.path,'zh-CN'))
    const rows=results.slice(offset,offset+limit).map(({row,rank})=>item(row,rank))
    return {...numbers,stamp,offset,count:results.length,rows}
  }

  function detail(id:string):Detail{
    const row=(id.startsWith('m-')?menus:repo).find(m=>m.id===id)
    if(!row)throw staleDirectory()
    const match=item(row)
    const candidates=resolve(row)
    const alternatives=candidates.length>1?candidates.map(r=>r.path).slice(0,12):[]
    if(!candidates.length&&row.report){
      alternatives.push(...(byStem.get(fold(row.report.replace(/\.(?:raq|rpx)$/i,'')))||[]).slice(0,12).map(r=>r.path))
    }
    const deps:Dep[]=[]
    let unresolved=0,more=false
    if(candidates.length===1&&match.wire){
      const first=candidates[0]
      const queue=[{target:first,depth:0}]
      const seen=new Set([fold(first.file)])
      for(const {target,depth} of queue){
        if(depth>=2)continue
        for(const ref of target.refs||[]){
          const k=fold(ref.file)
          if(seen.has(k))continue
          const found=byFile.get(k)
          if(found?.length!==1||found[0].state!=='ready'||!safeFile(found[0].file)){unresolved++;continue}
          const next=found[0]
          if(deps.length>=60){more=true;break}
          seen.add(k)
          deps.push({file:next.file,from:target.file,repo:next.path,line:ref.line,depth:depth+1})
          queue.push({target:next,depth:depth+1})
        }
      }
    }
    const source=row.kind==='menu'&&candidates.length===1?candidates[0]:undefined
    const linkedNote=source&&{title:source.title||'',description:source.description||'',tags:source.tags||[]}
    return {item:match,deps,more,unresolved,alternatives,stamp,...(linkedNote?{linkedNote}:{})}
  }
  function suggest(site:Site,term:string,preferred=''):DirectoryPicks{
    const hasMenus=!!menus.length
    const page=search(term,hasMenus?'menus':'source',0,8)
    const items=page.rows
    if(preferred){
      const selected=detail(preferred).item
      if(!selected.usable||selected.kind!==(hasMenus?'menu':'source'))throw staleDirectory()
      const i=items.findIndex(row=>row.id===preferred)
      if(i>=0)items.splice(i,1)
      items.unshift({...selected,reason:'从完整目录选入，待核对'})
    }
    return {site,hasMenus,items,stamp,total:page.count}
  }
  return {numbers,search,detail,suggest}
}
