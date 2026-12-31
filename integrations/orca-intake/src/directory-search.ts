import {posix} from 'node:path'
import {excluded,fold,key,safeFile} from './locator-graph.ts'
import type {Dep,Detail,DirectoryPage,DirectoryPicks,Entry,Filter,Match,Note,Practice,PriorHit} from './directory-types'
import {contentHits,manualContent,priorMatches,type TextHit} from './directory-content.ts'
import {shortlist,similarity,trailIndex} from './directory-evidence.ts'
import type {Site} from './review-types'

export type Annotated = Entry & Partial<Note> & {localMap?:Entry['team']}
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
    else if(term.length>=2&&words.some(w=>w.includes(term))){
      // Generic captions on buttons (also parsed as JS titles) often occur in
      // dozens of places. Require corroboration for a substring of a long request.
      const weak=/标题/.test(r)||term.length<3&&!/标签|描述|文件|路径/.test(r)
      take((weak?470:1000)+Math.min(term.length,28)*14+priority,r+'出现在需求中')
    }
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

type Rank={score:number;reason:string;evidence?:string[]}
type Ranked={row:Annotated;rank:Rank;order:number}

function explanations(h:TextHit){
  const grouped=new Map<number,string[]>()
  h.terms.forEach((term,i)=>{
    const line=h.lines[i]
    grouped.set(line,[...grouped.get(line)||[],term])
  })
  return posix.basename(h.file)+' · '+[...grouped].map(([n,terms])=>
    (n?'第 '+n+' 行 ':'')+terms.join('、')).join(' · ')
}

// File and page searches work on the visible snapshot only. Paths are search
// strings, never filesystem reads or a substitute for a verified route.
const fileEnd=/\.(?:csp|js|css|cls|raq|rpx)$/
function manualRows(scope:Annotated[],term:string,boundSite:boolean){
  let text=fold(term.trim()).replaceAll('\\','/').replace(/(\.(?:csp|js|css|cls|raq|rpx))[?#].*$/s,'$1')
  if(/^(?:https?:\/\/|[a-z]:\/|\/)/.test(text)&&fileEnd.test(text))
    text=text.match(/\/((?:src\/(?:frontend|backend)|csp|scripts|styles|css)\/.+)$/)?.[1]||
      (text.startsWith('/')?text:posix.basename(text))
  const literal=(word:string)=>word.includes('/')||fileEnd.test(word)
  // A module abbreviation and a field can occur in different places, e.g.
  // “MDT签到” can match an MDT filename and the 签到 button in that page.
  const words=[...new Set(text.replace(/^\.?\//,'').split(/\s+/).filter(Boolean)
    .flatMap(word=>literal(word)?[word]:word.split(/(?<=[a-z])(?=[\u3400-\u9fff])|(?<=[\u3400-\u9fff])(?=[a-z])/)))]
  const content=manualContent(words.filter(word=>!literal(word)))
  const results:Ranked[]=[]
  for(const row of scope){
    const fields:[string,string][]=[]
    function add(label:string,...values:(string|undefined)[]){
      for(const value of values)if(value)fields.push([label,fold(value)])
    }
    add('文件名',row.name)
    add('入口路径',row.file)
    add('完整路径',row.path)
    const paths=fields.slice()
    add('页面标题',row.title)
    const page=row.localMap||row.team
    if(page){
      add('本组业务词',page.caption,...page.terms)
      add('本组模块',page.area)
      if(!boundSite)add('参考表参数',...(page.variants||[]))
    }
    add('个人标签',...(row.tags||[]))
    add('实际描述',row.description)
    const missing:string[]=[],reasons=new Set<string>()
    let score=0
    for(const word of words){
      const choices=literal(word)?paths:fields
      const exact=!boundSite&&page?.ids.some(id=>String(id)===word)?['本组菜单编号']:choices.find(([,v])=>v===word)
      const found=exact||choices.find(([,v])=>v.includes(word))
      if(!found){missing.push(word);continue}
      reasons.add(found[0]+(exact?'完全匹配':'包含检索词'))
      score+=exact?2000:1000
    }
    const hit=missing.length?content(row,missing):undefined
    if(missing.length&&!hit)continue
    if(hit){
      reasons.add(/\.csp$/i.test(row.file)?'页面文字':'源码内容')
      score+=Math.min(100,hit.weight)
    }
    const rank={score,reason:[...reasons].join(' · '),...(hit?{evidence:[explanations(hit)]}:{})}
    results.push({row,rank,order:score})
  }
  return results.sort((a,b)=>b.order-a.order||a.row.path.localeCompare(b.row.path,'zh-CN'))
}
export function directoryIndex(menus:Annotated[],repo:Annotated[],stamp:string,prior:Practice[]=[],reserved:string[]=[]){
  const byFile=index(repo,r=>r.file)
  const curated=repo.some(r=>r.team)
  const boundSite=!!menus.length||!!reserved.length
  const held=new Set(reserved)
  if(curated)prior=prior.filter(p=>byFile.get(fold(p.file))?.length===1)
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
  const routes=index(mapped,r=>resolve(r)[0].file)
  const menuFiles=index(menus.filter(m=>m.file),r=>posix.basename(r.file))
  const pages=repo.filter(x=>/\.csp$/i.test(x.file))
  // A past edit to a shared library is evidence for that file only.
  // It must not promote every page that imports it above a direct hit.
  const owners=new Map<string,number>()
  if(prior.length)for(const page of pages){
    const names=new Set(page.refs?.map(ref=>fold(ref.file)))
    for(const file of names)owners.set(file,(owners.get(file)||0)+1)
  }
  const trail=trailIndex(repo,byFile)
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
    localPages:pages.length,indexedPages:pages.filter(x=>x.signals).length,
    indirect:pages.filter(x=>!routes.has(fold(x.file))).length,
    references:pages.filter(x=>!routes.has(fold(x.file))&&trail.known.has(fold(x.file))).length,
  }
  function item(row:Annotated,rank:Rank={score:0,reason:''}):Match{
    const {refs,hash,signals,localMap,...data}=row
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
    const bound=boundSite&&row.kind==='source'
    const basename=fold(posix.basename(wire))
    const independent=bound&&eligible(row,target)&&/\.csp$/i.test(wire)&&!menuFiles.has(basename)&&!held.has(basename)
    const usable=eligible(row,target)&&(!bound||independent)
    if(independent)flags.push('未直连菜单 · 须核实本院路径和权限')
    else if(bound&&eligible(row,target))flags.push(/\.csp$/i.test(wire)?'请通过已登记的医院菜单选择':'仅供核对，可按完整路径手工补入')
    if(target?.signals?.limited)flags.push('仅索引部分内容')
    const aliases=routes.get(fold(wire))?.length||0
    const team=localMap||target?.team
    return {...data,...(team?{team}:{}),flags,wire,repo:target?.path||'',linked:links.length,usable,...rank,
      ...(rank.evidence?{evidence:[...rank.evidence]}:{}),
      ...(independent?{independent:true}:{}),...(aliases>1?{aliases}:{}),
      description:row.description||'',tags:[...(row.tags||[])]}
  }

  function rankRows(term:string,filter:Filter,compact:boolean,priorHits:PriorHit[]){
    const query=key(term)
    const words=term.split(/[，,。；;！!？?\r\n]+/).map(key).filter(Boolean).slice(0,100)
    const scope=filter==='team'?pages.filter(p=>p.team?.ids.length):
      filter==='reports'&&!menus.length?repo:filter==='pages'||filter==='indirect'?pages:filter==='source'?repo:
      filter==='notes'||(filter==='all'&&(query||!menus.length))?[...menus,...repo]:menus
    const results:Ranked[]=[]
    const literal=curated&&/^[\p{L}\p{N}_.$@+/-]+\.(?:csp|js|css|cls|raq|rpx)$/iu.test(term.trim())
    const hits=query.length>=2&&!literal&&filter!=='team'?contentHits(repo,term):new Map<string,TextHit>()
    const history=new Map(priorHits.map(r=>[fold(r.file),r]))
    const pagesOnly=filter==='pages'||filter==='indirect'
    const max=new Map<string,number>()
    for(const h of hits.values()){
      const ext=fold(posix.extname(h.file))
      max.set(ext,Math.max(max.get(ext)||0,h.weight))
    }
    const relative=(h?:TextHit)=>h?h.weight/(max.get(fold(posix.extname(h.file)))||1):0
    const boosts=new Map<string,Rank>()
    function lexical(src:Annotated):Rank{
      const cached=boosts.get(src.id)
      if(cached)return cached
      const own=hits.get(src.id),isPage=/\.csp$/i.test(src.file)
      const evidence:string[]=[]
      let script:TextHit|undefined,reused=history.get(fold(src.file))
      if(isPage&&!pagesOnly)for(const ref of src.refs||[]){
        const file=byFile.get(fold(ref.file))
        if(file?.length!==1)continue
        if(owners.get(fold(ref.file))===1)reused??=history.get(fold(ref.file))
        if(!/\.js$/i.test(ref.file))continue
        const linked=hits.get(file[0].id)
        if(linked&&(!script||linked.weight>script.weight))script=linked
      }
      if(own)evidence.push(explanations(own))
      if(script)evidence.push(explanations(script))
      if(reused)evidence.unshift('本院历史需求 '+reused.number+' · '+reused.file)
      const page=relative(own),js=relative(script)
      const caption=src.title&&own?.terms.some(t=>t.length>=4&&fold(src.title!).includes(t))
      const weight=isPage?Math.max(page+.24*js,js*.76+page*.28)+(caption ? .22 : 0):page*.52
      const score=reused?1700+Math.round(160*weight):weight?Math.round(410+980*weight):0
      const reason=reused?'本院历史改动':script&&js>page?'关联脚本内容':isPage?'页面文字':'源码内容'
      const result={score,reason,evidence}
      boosts.set(src.id,result)
      return result
    }
    for(const row of scope){
      if(literal&&![row.file,row.name,row.report,row.path,...resolve(row).map(r=>r.file)]
        .some(v=>fold(v).includes(fold(term.trim()))))continue
      if(filter==='indirect'&&routes.has(fold(row.file)))continue
      if(filter==='linked'&&(!row.file||row.report||resolve(row).length!==1))continue
      if(filter==='reports'&&row.state!=='report'&&!row.report)continue
      if(filter==='disabled'&&row.state!=='disabled')continue
      if(filter==='notes'&&!row.tags?.length&&!row.description)continue
      if(filter==='review'&&row.state!=='broken'&&row.state!=='dynamic'&&
          !(row.state==='ready'&&(resolve(row).length!==1||(byCaption.get(key(row.name))?.length||0)>1)))continue
      if(compact&&boundSite&&row.kind==='source'&&
        (held.has(fold(posix.basename(row.file)))||routes.has(fold(row.file))||resolve(row).length!==1||!row.file))continue
      const linked=query&&row.kind==='menu'&&!row.report?resolve(row):[]
      const src=row.kind==='source'?row:linked.length===1?linked[0]:undefined
      const rank:Rank=score(row,words,query,src===row?undefined:src)
      const page=src?.team||src?.localMap
      if(query&&page){
        const fields=[page.caption,...page.terms]
        if(key(page.caption)&&excluded(query,key(page.caption)))continue
        const hit=fields.filter(text=>key(text).length>=2&&query.includes(key(text))&&!excluded(query,key(text)))
          .sort((a,b)=>b.length-a.length)[0]
        const exactId=!boundSite&&page.ids.some(id=>query===String(id))
        const broad=key(page.area).includes(query)||fields.some(text=>key(text).includes(query))||
          !boundSite&&page.variants?.some(text=>key(text).includes(query))
        const value=exactId?2100:hit&&key(hit)===query?2060:hit?
          (key(hit).length<3?870:1660+Math.min(180,key(hit).length*20)):broad?800:0
        if(value>rank.score)Object.assign(rank,{score:value,reason:exactId?'本组菜单编号':hit?'本组业务词 · '+hit:'本组模块 · '+page.area})
      }
      if(query&&src&&src.state==='ready'&&byFile.get(fold(src.file))?.length===1){
        if([row.name,row.file,src.file,src.name,src.title].some(t=>{
          const word=t&&key(t)
          return word&&excluded(query,word)
        }))continue
        const text=lexical(src)
        if(text.evidence?.length)rank.evidence=text.evidence
        if(rank.score>=1640||rank.score>=1000&&(/标签|描述|文件名|文件路径/.test(rank.reason)||label(row.name).length>=3&&rank.reason.startsWith('菜单名'))){
          if(rank.score<1640)rank.score+=430
          rank.score+=Math.min(50,Math.round(text.score/30))
        }else if(text.score>rank.score)Object.assign(rank,text)
      }
      if(query&&!rank.score)continue
      let order=rank.score
      if(curated&&compact&&row.kind==='source'&&!row.team&&rank.score<1640)order-=220
      if(curated&&page?.ids.length&&rank.score<2000)order+=30
      if(compact&&menus.length&&row.kind==='source'&&!/\.csp$/i.test(row.file)&&rank.reason==='源码内容')order-=145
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
    results.sort((a,b)=>b.order-a.order||(a.row.row||0)-(b.row.row||0)||
      (filter==='team'?a.row.team!.area.localeCompare(b.row.team!.area,'zh-CN'):0)||a.row.path.localeCompare(b.row.path,'zh-CN'))
    if(compact){
      // A literal destination shared by several strong pages is useful evidence
      // for a child form. It stays an independent, reviewable candidate.
      const inbound=new Map<string,Map<string,{from:string;line:number}>>()
      const companions=new Set<string>()
      const seeds=new Set<string>()
      for(const {row,rank} of results){
        if(seeds.size>=4)break
        if(rank.score<1100)continue
        const [root,...other]=resolve(row)
        if(other.length||!root||!eligible(row,root)||!/\.csp$/i.test(root.file))continue
        if(seeds.has(root.id))continue
        seeds.add(root.id)
        const visited=new Set<string>()
        const refs=[root,...(root.refs||[]).flatMap(r=>{
          const linked=byFile.get(fold(r.file))
          return /\.js$/i.test(r.file)&&linked?.length===1&&linked[0].state==='ready'?linked:[]
        })]
        for(const from of refs){
          const jumps=from.signals?.traces.filter(t=>t.kind==='navigation'&&safeFile(t.file))||[]
          for(const t of jumps){
            const k=fold(t.file)
            if(visited.has(k)||k===fold(root.file)||menuFiles.has(fold(posix.basename(t.file)))||byFile.get(k)?.length!==1)continue
            visited.add(k)
            if(jumps.length===1&&similarity(root.file,t.file)>=.64&&
              (from===root||similarity(root.file,from.file)>=.60))companions.add(k)
            const origins=inbound.get(k)||new Map<string,{from:string;line:number}>()
            origins.set(fold(from.file),{from:from.file,line:t.line})
            inbound.set(k,origins)
          }
        }
      }
      for(const [file,origins] of inbound){
        if(origins.size<2&&!companions.has(file))continue
        const row=byFile.get(file)![0]
        if(!eligible(row,row)||[row.name,row.file,row.title].some(t=>t&&key(t)&&excluded(query,key(t))))continue
        const prior=results.find(x=>x.row===row)
        if(!prior?.rank.evidence?.length)continue
        const order=1160+Math.min(150,origins.size*50)+Math.round(Math.min(130,prior.rank.score*.11))
        if(prior.order>=order)continue
        const rank={score:order,reason:origins.size>1?'多个候选指向同一子页':'同名模块的跳转页面',
          evidence:[...origins.values()].slice(0,3).map(t=>posix.basename(t.from)+' 第 '+t.line+' 行 · 跳转线索，待核实')}
        Object.assign(prior,{rank,order})
      }
      results.sort((a,b)=>b.order-a.order)
      // Collapse repeats of a route only in suggestions. The full catalog
      // keeps every row including its parameters, group and disabled status.
      const seen=new Set<string>()
      const focused=curated&&results.some(r=>r.rank.score>=1640&&r.rank.reason.startsWith('本组'))
      return results.filter(({row,rank})=>{
        if(focused&&rank.score<1100)return false
        const candidates=resolve(row)
        const id=candidates.length===1&&eligible(row,candidates[0])?fold(candidates[0].file):row.id
        if(seen.has(id))return false
        seen.add(id)
        return true
      })
    }
    return results
  }

  // Only retain the last ranking in this verified snapshot. Paging changes
  // neither BM25 weights nor order, but filters and the ignored case do.
  let last:{term:string;filter:Filter;compact:boolean;ignore:string;results:Ranked[];history:PriorHit[]}|undefined
  function ranking(term:string,filter:Filter,compact:boolean,ignore:string){
    if(filter==='recommended'){
      filter=menus.length?'all':curated&&!term.trim()?'team':'source'
      compact=!!term.trim()
    }
    if(last&&last.term===term&&last.filter===filter&&last.compact===compact&&last.ignore===ignore)return last
    last=undefined
    const manual=!compact&&!!term.trim()&&(filter==='pages'||filter==='source')
    const history=manual?[]:priorMatches(prior,term,ignore)
    const results=manual?manualRows(filter==='pages'?pages:repo,term,boundSite):rankRows(term,filter,compact,history)
    const value={term,filter,compact,ignore,results,history}
    if(results.length<=10_000)last=value
    return value
  }
  function pageRows(results:Ranked[],offset:number,limit:number){
    return results.slice(offset,offset+limit).map(({row,rank})=>item(row,rank))
  }
  function search(term:string,filter:Filter='all',offset=0,limit=20,compact=false,ignore=''):DirectoryPage{
    const {results}=ranking(term,filter,compact,ignore)
    return {...numbers,stamp,offset,count:results.length,rows:pageRows(results,offset,limit)}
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
    const first=candidates.length===1?candidates[0]:undefined
    const aliases=(routes.get(fold(match.wire))||[]).slice(0,20)
      .map(({name,path,row,permission,params,state})=>({name,path,row,permission,params,state}))
    const brief=shortlist(match.wire,deps)
    const clues=first?trail.clues(first,deps,brief).filter(c=>!curated||c.kind!=='missing'):[]
    return {item:match,deps,more,unresolved,alternatives,stamp,...(linkedNote?{linkedNote}:{}),
      shortlist:brief,clues:clues.slice(0,60),clueCount:clues.length,menus:aliases}
  }
  function suggest(site:Site,term:string,preferred='',ignore=''):DirectoryPicks{
    const hasMenus=boundSite
    const {results,history}=ranking(term,hasMenus?'all':'source',true,ignore)
    const items=pageRows(results,0,8)
    if(preferred){
      const selected=detail(preferred).item
      if(!selected.usable||selected.kind!==(hasMenus?'menu':'source')&&!selected.independent)throw staleDirectory()
      const i=items.findIndex(row=>row.id===preferred)
      if(i>=0)items.splice(i,1)
      items.unshift({...selected,reason:'从完整目录选入，待核对'})
    }
    return {site,hasMenus,items,stamp,total:results.length,query:term,
      history:history.map(hit=>({...hit})),needsIndex:!!pages.length&&!numbers.indexedPages}
  }
  return {stamp,hasMenus:boundSite,hasSources:!!repo.length,numbers,search,detail,suggest}
}
