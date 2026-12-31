import {button,call,describe,el,field,fold,hint,icon,input,onEnter,stamp,status,warning,type Context} from './inbox-dom'
import type {CaseInfo} from './case-types'
import type {Site} from './review-types'
import {sameSite} from './review-ui-fields'
import {directoryQuery} from './directory-query'
import {localChoices,localSelection,type LocalTarget} from './directory-local'
import {safeFile} from './source-file'
import type {Clue,Detail,DirectoryOverview,DirectoryPage,Filter,IndexStats,Kind,Match,Preview} from './directory-types'

// A target belongs only to the currently mounted, approved development review.
// The worker validates site, snapshot and file scope again before creating a plan.
type Target={site:Site;term:string;handle?:import('./review-types').CaseHandle;resume:(preferred:string)=>void}
type FolderSearch={browse:string;origin:string;stats:IndexStats}
export const directoryTargets=new WeakMap<Element,()=>Target|undefined>()
const scoped=(site?:Site)=>site?{site}:{}
export function count(n:number){return n.toLocaleString('zh-CN')}
export function siteLabel(site?:Site){
  return site?[site.hospital,site.campus,site.version].filter(Boolean).join(' · '):'本组源码'
}
function option(value:string,text:string){
  const o=el('option','',text)
  o.value=value
  return o
}
export function badge(row:Match){
  const copy=row.state==='disabled'?'停用标记':row.state==='broken'?'路径缺失':row.state==='report'?'报表':
    row.state==='dynamic'?'动态入口':row.state==='group'?'上级菜单':row.linked>1?'同名待选':
    row.independent?'独立子页':row.kind==='source'?row.name.split('.').pop()?.toUpperCase()||'源码':row.usable?'已关联':'待核实'
  return el('span','dx-badge '+(row.usable?'dx-linked':row.state==='disabled'?'dx-disabled':''),copy)
}
export function reasons(row:Match){
  const out=el('div','dx-chips')
  const hints=[row.params,row.permission&&'权限组 '+row.permission,...row.flags].filter(Boolean)
  for(const name of hints)out.append(el('span','dx-chip',name))
  for(const tag of row.tags)out.append(el('span','dx-tag',tag))
  if(row.aliases)out.append(el('span','dx-tag',row.aliases+' 个菜单共用'))
  return out
}
export function evidence(row:Match){
  const block=el('div','dx-evidence')
  for(const line of row.evidence||[])block.append(el('div','',line))
  block.hidden=!block.childElementCount
  return block
}
function groupClues(clues:Clue[],key:(c:Clue)=>string){
  const groups=new Map<string,Clue[]>()
  for(const c of clues){
    const id=key(c)
    const group=groups.get(id)
    if(group)group.push(c)
    else groups.set(id,[c])
  }
  return groups
}
const clueTarget=(c:Clue)=>c.kind==='reverse'?c.from:c.file
export function trails(data:Detail,find?:(term:string)=>void,supplement?:(file:string)=>void,localMissing?:(file:string)=>HTMLElement|undefined){
  const box=el('div','dx-trails')
  const clues=data.clues||[]
  if(data.clueCount&&data.clueCount>clues.length)box.append(hint('共 '+data.clueCount+' 条线索，优先显示入口和主要脚本的前 '+clues.length+' 条。可单独检索其他文件。'))
  const labels={navigation:'跳转页面',missing:'本组缺件',ambiguous:'存在同名',call:'后台调用',configuration:'配置决定',reverse:'引用此页'}
  const weak=clues.filter(c=>c.kind!=='call')
  for(const [title,items] of [['待核实的跳转与缺件',weak],['后台调用',clues.filter(c=>c.kind==='call')]] as const){
    if(!items.length)continue
    // Match the directory's full-path comparison without importing its Node-only graph.
    const grouped=groupClues(items,c=>c.kind+'|'+clueTarget(c).normalize('NFKC').toLowerCase())
    const group=fold(title+' · '+grouped.size+' 组（'+items.length+' 条线索）')
    group.append(hint('只展示静态线索。请确认实际分支、权限及院端版本，不会自动勾选。'))
    for(const refs of grouped.values()){
      const c=refs[0]
      const line=el('div','dx-ref')
      const head=el('div','dx-trail-head')
      const name=clueTarget(c)
      const target=c.kind==='configuration'?({ChartBook:'页签簿与当前安全组',EMCGrpNode:'工作站节点配置','data-url':'运行时页签地址'} as Record<string,string>)[c.file]:name
      const method=c.method&&refs.every(r=>r.method===c.method)?c.method:''
      head.append(el('span','dx-chip',labels[c.kind]),el('code','dx-path',(target||name)+(method?' · '+method:'')))
      if(find&&c.kind!=='configuration')head.append(button('在目录中查找',()=>find(name),'link','search'))
      const missing=refs.find(r=>r.kind==='missing'&&r.method&&/\.cls$/i.test(r.file))
      if(supplement&&missing)head.append(button('作为手工补入候选',()=>supplement(missing.file),'link'))
      const pick=c.kind==='missing'?localMissing?.(name):undefined
      if(pick)head.append(pick)
      line.append(head)
      const origins=refs.length>3?el('details','dx-origins'):line
      if(origins!==line){
        origins.append(el('summary','',refs.length+' 条线索 · 查看来源和行号'))
        line.append(origins)
      }
      for(const [from,hits] of groupClues(refs,r=>r.from)){
        const locations=hits.map(r=>(!method&&r.method?r.method+' ':'')+'第 '+r.line+' 行')
        origins.append(hint((c.kind==='reverse'?'':from+' · ')+locations.join('、')))
      }
      group.append(line)
    }
    box.append(group)
  }
  if(data.menus?.length&&(data.item.kind==='source'||data.menus.length>1)){
    const group=fold('本院菜单位置 · '+(data.item.aliases||data.menus.length))
    for(const m of data.menus)group.append(hint([m.path,'第 '+m.row+' 行',m.permission,m.params,
      m.state==='ready'?'':'须另核状态'].filter(Boolean).join(' · ')))
    if((data.item.aliases||0)>data.menus.length)group.append(hint('仅列出前 20 条。可在完整目录查看其余菜单。'))
    box.append(group)
  }
  return box
}
export function related(data:Detail){
  const block=el('section','dx-related')
  const {item}=data
  const add=(name:string,text?:string)=>{
    if(!text)return
    const line=el('div','dx-property')
    line.append(hint(name),el('code','',text))
    block.append(line)
  }
  if(item.kind==='menu'){
    add('菜单位置',item.path)
    add('导出行号',String(item.row))
    add('菜单 ID',item.originalId)
    add('内部名称',item.code)
    add('页面入口',item.file)
    add('入口参数',item.params)
    add('报表名称',item.report)
  }
  if(item.team){
    add('本组模块',[item.team.area,item.team.caption].filter(Boolean).join(' / '))
    if(item.kind==='source'&&item.team.ids.length)add('参考菜单 ID',item.team.ids.join('、'))
    if(item.kind==='source'&&item.team.variants?.length)add('参考表参数',item.team.variants.join('，'))
    if(item.team.terms.length)add('业务别名',item.team.terms.join('、'))
  }
  if(item.kind==='source'&&/\.csp$/i.test(item.file))add('页面标题',item.title)
  add('本组路径',item.repo|| (item.kind==='source'?item.path:''))
  add('页面标题',data.linkedNote?.title)
  add('本组描述',data.linkedNote?.description)
  add('本组标签',data.linkedNote?.tags.join(' · '))
  if(item.usable)add('院端候选',item.wire)
  if(data.alternatives.length){
    block.append(hint('以下同名文件仅供比对'))
    for(const name of data.alternatives)block.append(el('code','dx-path',name))
  }
  if(item.state==='report')block.append(hint('报表只核对文件名和扩展名，不进入源码取回范围。'))
  if(!item.linked&&item.state==='ready')block.append(hint('当前本组索引未找到唯一对应文件，可核对版本或手动补入。'))
  return block
}

function paneTitle(title:string,back:()=>void){
  const head=el('div','dx-head')
  head.append(button('返回需求',back,'quiet','back'),el('h1','',title))
  return head
}

export function directoryPane(target:HTMLElement,ctx:Context,initial?:CaseInfo,review?:Target,useReview=false,local?:LocalTarget){
  let overview:DirectoryOverview={sites:[],annotated:0}
  let site:Site|undefined, filter:Filter='all', serial=0,detailSeq=0,busy=false
  let folder:(FolderSearch & {previous:Filter;query:string})|undefined
  function releaseFolder(){
    if(!folder)return
    const {browse,previous,query:before}=folder
    folder=undefined
    filter=previous
    query.value=before
    void call(ctx,'directoryDiscard',{token:browse}).catch(()=>undefined)
  }
  let changed=false
  function back(preferred=''){
    if(busy||!ctx.current())return
    releaseFolder()
    ctx.back()
    if(changed||preferred)review?.resume(preferred)
  }
  const head=paneTitle('源码目录',()=>back())
  const choose=button('索引本组源码',()=>void preview('source',site),'secondary','folder')
  const upload=button('导入医院菜单',()=>menuForm(),'primary','plus')
  head.append(choose,upload)
  const area=el('div','dx-area')
  const feedback=el('div','dx-message')
  feedback.setAttribute('aria-live','polite')
  const term=(initial||useReview)&&review?.term||(initial?directoryQuery(initial):'')
  const defaultPrompt='输入需求、字段、按钮、菜单、类名或标签'
  const query=input('检索菜单、页面和文件',term,defaultPrompt)
  query.maxLength=4000
  const filterMenu=el('select','ib-input')
  filterMenu.setAttribute('aria-label','检索范围')
  const picker=el('select','ib-input')
  picker.setAttribute('aria-label','医院与版本')
  const toolbar=el('div','dx-tools')
  const shortcuts=el('div','dx-shortcuts')
  const findPages=button('手动搜 CSP',()=>manualSearch('pages'),'secondary','search')
  const findFiles=button('搜全部源码',()=>manualSearch('source'),'secondary')
  const browse=button('补查本地目录',()=>void browseFolder(),'secondary','folder')
  browse.title='临时搜索所选源码目录，包括未收录的子页，不更改本组索引'
  const leave=button('返回原目录',()=>{
    releaseFolder()
    message()
    list()
  },'link','back')
  const reset=button('恢复本单推荐',()=>{
    releaseFolder()
    query.value=term
    filter=filterMenu.value='recommended'
    message()
    list()
  },'link','refresh')
  shortcuts.append(findPages,findFiles,browse,leave,reset)
  const controls=el('div','dx-query')
  const metrics=el('div','dx-metrics')
  const columns=el('div','dx-columns')
  const listing=el('section','dx-list')
  const detail=el('section','dx-detail')
  detail.setAttribute('aria-label','目录资料')
  const rows=el('div','dx-rows')
  const pages=el('div','dx-pager')
  const searchButton=button('查询',()=>void search(0),'secondary','search')
  controls.append(icon('search'),query,button('清除检索',()=>{query.value='';void search(0);query.focus()},'quiet dx-clear','close'))
  toolbar.append(picker,controls,filterMenu,searchButton)
  listing.append(rows,pages)
  columns.append(listing,detail)
  target.replaceChildren(head,feedback,area)
  const active=()=>ctx.current()&&target.isConnected
  const boundSite=()=>review&&overview.sites.find(x=>x.site&&sameSite(x.site,review.site))?.site
  const message=(node?:HTMLElement)=>{feedback.replaceChildren(...(node?[node]:[]))}
  const selections=new Map<string,ReturnType<typeof localSelection>>()
  let picks:ReturnType<typeof localSelection>|undefined
  function selectionForScope(){
    if(!local||site&&(site.hospital!==local.hospital||review&&!sameSite(site,review.site)))return
    const scope=site?JSON.stringify([site.hospital,site.campus,site.version]):''
    const prior=selections.get(scope)
    if(prior)return prior
    const selection=localSelection(target,local,async (files,hospital)=>{
      if(!active()||picks!==selection||!selection.bar.isConnected)return
      let saved=false
      await exclusive(async()=>{
        message(status('正在保存本单待补文件名…'))
        await local.save(files,hospital)
        saved=true
      })
      if(saved&&active()){
        back()
        local.focus()
      }
    })
    selections.set(scope,selection)
    return selection
  }
  function eligible(row:Match){
    const path=row.wire||row.file
    return row.state==='ready'&&row.linked<=1&&safeFile(path)&&
      (folder?row.linked===1:!overview.source?.stats.teamVersion||row.linked===1&&(!site||row.usable||!/\.csp$/i.test(path)))
  }
  function manualSearch(range:'pages'|'source'){
    if(query.value===term)query.value=''
    filter=filterMenu.value=range
    message()
    void search(0)
    query.focus()
    query.select()
  }
  function refreshShortcuts(){
    findPages.setAttribute('aria-pressed',String(filter==='pages'))
    findFiles.setAttribute('aria-pressed',String(filter==='source'))
    reset.hidden=!term||filter==='recommended'&&query.value===term
    query.placeholder=filter==='pages'?'搜 CSP 文件名、标题、页面文字，如 MDT 签到':
      filter==='source'?'搜文件名、相对路径、类名或源码关键词':defaultPrompt
  }
  query.addEventListener('input',refreshShortcuts)
  function showError(e:unknown){if(active())message(warning(describe(e)))}
  async function browseFolder(){
    await exclusive(async()=>{
      message(status('选择含 csp 文件夹的模块目录，或选择源码根目录。仅临时查找，不替换本组索引。'))
      const pick=await call<{token?:string}>(ctx,'directoryPick',{kind:'source'})
      if(!active())return
      if(!pick.token)return message()
      message(status('正在本机临时索引所选目录，保留原目录和已选文件…'))
      const result=await call<FolderSearch>(ctx,'directoryBrowse',{token:pick.token})
      if(!active())return
      folder={...result,previous:filter,query:query.value}
      if(query.value===term)query.value=''
      filter=filter==='source'?'source':'pages'
      message(hint('临时查找包含地图外文件。仅可补入文件名，不会更新索引或医院菜单。'))
      list()
    })
    if(active()&&folder)query.focus()
  }
  function metricsFor(page:DirectoryPage){
    if(folder){
      const {stats}=folder
      metrics.replaceChildren(hint('临时目录 · '+count(stats.rows)+' 个文件 · '+count(stats.pages)+' 个 CSP 页面 · 闲置 15 分钟后释放'))
      return
    }
    const current=overview.sites.find(s=>s.site&&site&&sameSite(s.site,site))
    const pairs:[string,number][]=[['本组文件',overview.source?.stats.rows||0],['已索引页面',page.indexedPages||0]]
    const team=overview.source?.stats
    if(!current&&team?.teamVersion)pairs.push(['本组入口',team.entries||0],['参考菜单行',team.menuRows||0])
    if(current)pairs.push(['菜单记录',current.stats.rows],['直连菜单',page.matched],['可核对入口',page.selectable],
      ['独立页面',page.distinct],['菜单外页面',page.indirect||0],['同名报表',page.reportsMatched])
    metrics.replaceChildren()
    for(const [key,n] of pairs){
      const box=el('div')
      box.append(el('strong','',count(n)),hint(key))
      metrics.append(box)
    }
    const info=fold('索引详情')
    if(team?.teamVersion)info.append(hint('159 本组源码地图 · 参考菜单 ID 可在源码地图中维护。选择医院后按本院路径、参数和权限核对。'))
    for(const meta of [current,overview.source]){
      if(!meta)continue
      const s=meta.stats
      info.append(hint((meta.kind==='menu'?'菜单表 · ':'源码目录 · ')+meta.origin+' · '+stamp(meta.at)+
        (meta.kind==='menu'?' · 停用标记 '+s.disabled+' 条 · 父级异常 '+s.unresolved+' 条':
          ' · 跳过 '+s.skipped+' 个 · 编码待核实 '+s.undecoded+' 个')))
    }
    info.append(hint('当前账号标注 '+count(overview.annotated)+' 项，已记录改动 '+count(overview.remembered||0)+' 项。直连按唯一文件名或路径计算，可核对入口已排除停用、动态和不完整记录。'))
    if(current)info.append(hint('全部 '+count(page.localPages||0)+' 个本组页面中，'+count(page.indirect||0)+' 个没有直连菜单。其中 '+count(page.references||0)+' 个在其他页面或脚本中有跳转线索。'))
    const limit=overview.source?.stats.limited
    if(limit)info.append(hint(count(limit)+' 个文件只索引部分内容，需对照原件。'))
    if(page.localPages&&!page.indexedPages)metrics.append(hint('旧目录暂无页面文字。重新索引原项目即可补齐，原路径的标注会保留。'))
    metrics.append(info)
  }
  function list(reset=false){
    ++serial;++detailSeq
    head.hidden=false
    picker.replaceChildren(option('','仅本组源码'))
    overview.sites.forEach((x,i)=>picker.append(option(String(i),siteLabel(x.site))))
    const index=site?overview.sites.findIndex(x=>x.site&&site&&sameSite(x.site,site)):-1
    picker.value=index>=0?String(index):''
    site=overview.sites[index]?.site
    choose.hidden=upload.hidden=browse.hidden=picker.disabled=!!folder
    leave.hidden=!folder
    if(folder)picker.replaceChildren(option('','临时目录 · '+folder.origin))
    const items=[['recommended','按需求推荐'],['all','全部'],['menus','医院菜单'],['linked','已关联菜单'],['review','需复核'],['reports','报表'],['disabled','有停用标记'],
      ['source','本组源码'],['pages','CSP 页面'],['indirect','菜单外页面'],['notes','有个人标注']]
    const localFilters=['source','pages','notes','recommended']
    if(!site&&overview.source?.stats.teamVersion){
      items.splice(1,0,['team','本组菜单'])
      localFilters.push('team','reports')
    }
    filterMenu.replaceChildren(...items.filter(([key])=>folder?key==='pages'||key==='source':site||localFilters.includes(key)).map(([key,name])=>option(key,name)))
    if(reset||!items.some(([k])=>k===filter)||!site&&!localFilters.includes(filter))
      filter=query.value.trim()?'recommended':site?'all':overview.source?.stats.teamVersion?'team':'source'
    filterMenu.value=filter
    picks=selectionForScope()
    area.replaceChildren(shortcuts,toolbar,metrics,columns)
    if(picks)area.append(picks.bar)
    if(!folder&&!overview.source&&!overview.sites.length){
      const intro=el('div','dx-intro')
      intro.append(icon('folder'),el('h2','','建立本地源码目录'),
        el('p','','先选择本组源码根目录，再导入医院的菜单文件。两步可以分开进行。'),
        hint('在本机索引菜单、相对路径、标题、检索词摘要和引用。不会复制整套源码，也不会连接医院。'))
      const line=el('div','dx-actions')
      line.append(button('选择源码根目录',()=>void preview('source',undefined),'primary','folder'),
        button('选择菜单表',()=>menuForm(),'secondary','file'),
        button('补查本地目录',()=>void browseFolder(),'secondary','search'))
      intro.append(line)
      area.replaceChildren(intro,...(picks?[picks.bar]:[]))
      return
    }
    void search(0)
  }
  picker.addEventListener('change',()=>{site=picker.value===''?undefined:overview.sites[Number(picker.value)].site;message();list(true)})
  filterMenu.addEventListener('change',()=>{
    const range=filterMenu.value as Filter
    if(range==='pages'||range==='source')return manualSearch(range)
    filter=range;message();void search(0)
  })
  onEnter(query,()=>void search(0))
  async function exclusive(action:()=>Promise<void>){
    if(busy)return
    await ctx.report(async()=>{
      busy=true
      target.setAttribute('aria-busy','true')
      head.inert=area.inert=true
      try{await action()}catch(e){showError(e)}finally{
        head.inert=area.inert=busy=false
        target.removeAttribute('aria-busy')
      }
    })
  }
  async function search(offset:number,preferred=''){
    const turn=++serial
    ++detailSeq
    refreshShortcuts()
    picks?.preview()
    columns.classList.remove('dx-reading')
    const term=query.value.trim()
    rows.replaceChildren(status('正在检索本地目录…'))
    pages.replaceChildren()
    detail.replaceChildren()
    try{
      const scope=folder?{browse:folder.browse}:scoped(site)
      const data=await call<DirectoryPage>(ctx,'directorySearch',{...(!folder&&review?.handle),...scope,filter,offset,term})
      if(!active()||turn!==serial)return
      rows.replaceChildren()
      metricsFor(data)
      const previous=button('上一页',()=>void search(Math.max(0,offset-20)))
      const next=button('下一页',()=>void search(offset+20))
      previous.disabled=!offset;next.disabled=offset+data.rows.length>=data.count
      pages.append(previous,hint((data.count?count(offset+1)+'–'+count(offset+data.rows.length)+' / ':'')+count(data.count)+' 项'),next)
      if(!data.rows.length){
        const empty=el('div','dx-empty')
        empty.append(el('p','',offset?'这一页已没有结果，请返回上一页。':
          filter==='pages'?'没有匹配的 CSP 页面。试试部分文件名、页面标题或更短的关键词。':
          '没有匹配的条目，试试业务关键词、文件名或其他范围。'))
        if(filter==='pages')empty.append(button('在全部源码中查找',()=>manualSearch('source'),'link','search'))
        if(!folder)empty.append(hint('地图未收录的页面，可点「补查本地目录」搜索整个模块。'))
        if(picks)empty.append(hint('已知路径，可在下方点「手填文件名」补入本单。'))
        rows.append(empty)
        if(!folder)detail.append(hint('可在「索引本组源码」中更新本机索引。'))
        return
      }
      const nodes:HTMLButtonElement[]=[]
      for(const row of data.rows){
        const title=el('div','dx-row-name')
        const titleText=row.kind==='source'&&row.team?.caption||row.name
        title.append(el('strong','',titleText),badge(row))
        const node=button('',()=>{columns.classList.add('dx-reading');void show(row.id)},'dx-row')
        node.setAttribute('aria-label',titleText+' '+(row.originalId||row.path))
        node.append(title,el('code','dx-path',row.report||row.file||row.code||'—'))
        if(row.kind==='menu')node.append(hint(row.path))
        else if(row.team)node.append(hint(row.team.area+(row.team.ids.length?' · '+row.team.ids.join('、'):row.report?' · 待核对':/\.csp$/i.test(row.file)?' · 子页':'')))
        else if(row.title&&/\.csp$/i.test(row.file))node.append(hint(row.title))
        if(row.reason||row.tags.length)node.append(hint([row.reason,row.tags.join(' · ')].filter(Boolean).join(' · ')))
        if(row.evidence?.length)node.append(el('div','dx-proof',row.evidence[0]))
        nodes.push(node)
        if(picks&&(filter==='pages'||filter==='source')&&eligible(row)){
          const line=el('div','dx-select-row')
          line.append(picks.check(row.wire||row.file,''),node)
          rows.append(line)
        }else rows.append(node)
      }
      rows.scrollTop=0
      async function show(id:string){
        const seq=++detailSeq
        picks?.preview()
        nodes.forEach((n,i)=>n.setAttribute('aria-current',String(data.rows[i].id===id)))
        detail.replaceChildren(status('正在读取条目…'))
        try{
          const info=await call<Detail>(ctx,'directoryDetail',{...scope,id,stamp:data.stamp})
          if(!active()||turn!==serial||seq!==detailSeq)return
          renderDetail({...info,item:{...info.item,evidence:data.rows.find(r=>r.id===id)?.evidence}},offset)
        }catch(e){
          if(active()&&seq===detailSeq)detail.replaceChildren(warning(describe(e),()=>void search(0),'刷新目录'))
        }
      }
      await show(data.rows.find(r=>r.id===preferred)?.id||data.rows[0].id)
    }catch(e){if(active()&&turn===serial)rows.replaceChildren(warning(describe(e),()=>void search(0)))}
  }
  function renderDetail(data:Detail,offset:number){
    const row=data.item
    detail.scrollTop=0
    const title=el('div','dx-row-name')
    title.append(el('h2','',row.name),badge(row))
    detail.replaceChildren(button('返回检索结果',()=>columns.classList.remove('dx-reading'),'quiet dx-back','back'),
      title,reasons(row),evidence(row),related(data))
    const selectable=eligible(row)
    if(selectable&&filter==='recommended')picks?.preview(row.wire||row.file)
    const selection=picks&&selectable?localChoices(data,picks):undefined
    if(selection){
      detail.append(selection.panel)
    }else if(selectable&&(!review||local&&!picks)){
      detail.append(hint(local?'请选择本单的医院和版本，或切换到「仅本组源码」后带回。':
        initial?'请先返回需求，确认归属医院、项目名称及建档状态后再带回源码。':
        '请先打开一条需求，再从「用本单检索源码目录」带回文件名并粘贴代码。'))
    }else if(!folder&&picks&&site&&row.kind==='source'&&!row.usable&&row.linked===1&&/\.csp$/i.test(row.file)){
      detail.append(hint('请在本院菜单中核对入口，或切换到「仅本组源码」查找本组文件。'))
    }
    if(!selection&&data.shortlist?.length){
      const focus=el('div','dx-focus')
      focus.append(el('strong','','优先核对'))
      for(const file of data.shortlist)focus.append(el('code','dx-path',file))
      detail.append(focus)
    }
    if(!folder&&review&&row.usable){
      const canBring=boundSite()?site&&sameSite(site,review.site)&&(row.kind==='menu'||row.independent):!site&&row.kind==='source'
      const tools=el('div','dx-actions')
      if(canBring)tools.append(button('回到本单核对',()=>back(row.id),'secondary','back'),
        hint('只带回候选，核对后再勾选关联文件。'))
      else tools.append(hint('仅可带回本单范围的入口 · '+siteLabel(review.site)+(boundSite()?' · 请选择本院菜单。':' · 请切换到仅本组源码。')))
      detail.append(tools)
    }
    detail.append(trails(data,name=>{
      filter='source';filterMenu.value=filter;query.value=name;void search(0)
    },undefined,selection?.missing))
    if(!selection&&(data.deps.length||data.unresolved)){
      const files=fold('关联文件 · '+data.deps.length)
      files.open=true
      files.append(hint('来自本组静态引用，最多展示两层，不代表医院实际运行版本。'))
      for(const dep of data.deps){
        const line=el('div','dx-ref')
        line.append(el('code','dx-path',dep.file),hint(dep.from+' · 第 '+dep.line+' 行'))
        files.append(line)
      }
      if(data.more||data.unresolved)files.append(hint('另有未展开或尚未匹配的引用，请核实。'))
      detail.append(files)
    }
    if(folder)return
    const description=el('textarea','ib-input')
    description.rows=3
    description.maxLength=600
    description.value=row.description
    description.setAttribute('aria-label','实际描述')
    description.placeholder='例如页面用途、业务别名和要注意的条件'
    const tags=input('个人标签',row.tags.join('，'),'用逗号分隔，如 急诊，分诊台')
    const save=button('保存标注',()=>void exclusive(async()=>{
      const note=tags.value.split(/[,，、;；]/).map(x=>x.trim()).filter(Boolean)
      await call(ctx,'directoryNote',{...scoped(site),id:row.id,stamp:data.stamp,description:description.value,tags:note})
      if(!active())return
      changed=true
      overview=await call<DirectoryOverview>(ctx,'directoryOverview')
      if(!active())return
      const reading=columns.classList.contains('dx-reading')
      message(status('标注已保存，可通过标签或实际描述检索。'))
      await search(offset,row.id)
      if(reading&&detail.querySelector('.dx-notes'))columns.classList.add('dx-reading')
    }),'secondary','check')
    const edits=el('div','dx-notes')
    edits.append(field('实际描述',description),field('个人标签',tags),
      hint(row.kind==='source'?'本账号下的本组资料，供不同医院查询。':'仅适用当前医院和版本，重新导入同一入口时保留。'),save)
    detail.append(edits)
  }
  function menuForm(){
    ++serial;++detailSeq;message()
    const areaBox=el('section','dx-form')
    const defaults=site||review?.site
    const hospital=input('导入医院',defaults?.hospital||initial?.hospital||'','医院完整名称')
    const campus=input('导入院区',defaults?.campus||'','单院可留空')
    const version=input('导入版本',defaults?.version||'','现场版本，如 V1')
    const pair=el('div','ib-pair')
    pair.append(field('院区（可选）',campus),field('版本',version))
    const actions=el('div','dx-actions')
    const start=button('选择菜单 xlsx',()=>{
      const selected={hospital:hospital.value.trim(),campus:campus.value.trim(),version:version.value.trim()}
      if(!selected.hospital||!selected.version){message(warning('请先填好医院和版本。'));return}
      void preview('menu',selected)
    },'primary','file')
    actions.append(start,button('取消',()=>{message();list()}))
    areaBox.append(el('h2','','导入医院菜单'),el('p','','核对医院和版本。每次导入更新该范围的菜单快照，其他医院的资料会保留。'),
      field('医院',hospital),pair,hint('原始导出需含 ID、Caption、SubMenuOf 和 LinkUrl。仅从工作簿读取列值。'),actions)
    area.replaceChildren(areaBox)
    hospital.focus()
  }
  async function preview(kind:Kind,scope?:Site){
    await exclusive(async()=>{
      message(status('请在本机窗口选择'+(kind==='menu'?'医院菜单表。':'本组项目根目录。')))
      const selection=await call<{token?:string}>(ctx,'directoryPick',{...scoped(scope),kind})
      if(!active())return
      if(!selection.token){message(hint('已取消选择，原目录未变化。'));return}
      message(status(kind==='menu'?'正在核对菜单路径和参数…':'正在读取文件名、标题和引用。大型目录可能需要几十秒…'))
      const data=await call<Preview>(ctx,'directoryInspect',{token:selection.token})
      if(!active())return
      ++serial;++detailSeq;message()
      head.hidden=true
      const box=el('section','dx-form')
      box.append(el('h2','',kind==='menu'?'核对菜单变更':'核对源码索引'),
        el('p','',kind==='menu'?siteLabel(scope)+' · '+data.origin:data.origin+' · 当前账号的本组索引'),
        hint(kind==='source'?'在本机保存相对路径、摘要、标题、检索词摘要和调用位置。更新本组索引会影响本账号各医院的匹配结果。':
          '仅替换选中医院与版本的菜单。停用、重名、权限和报表需要单独核实。'))
      const facts=el('div','dx-delta')
      for(const [key,n] of Object.entries({'新增':data.added,'改动':data.updated,'移除':data.removed,'不变':data.unchanged})){
        const unit=el('div')
        unit.append(el('strong','',count(n)),hint(key))
        facts.append(unit)
      }
      const s=data.stats
      if(s.teamVersion)box.append(hint('159 本组源码地图 · 已排除 '+count(s.filtered||0)+' 条未纳入本组的记录。'))
      box.append(facts,el('p','',count(s.rows)+' 条记录 · '+count(s.pages)+' 个 CSP 条目 · '+count(s.reports)+' 条报表线索'),
        hint(kind==='menu'?'停用标记 '+s.disabled+' 条，父级异常 '+s.unresolved+' 条。':
          s.teamVersion?'本组入口 '+count(s.entries||0)+' 个，对应参考菜单 '+count(s.menuRows||0)+' 行。':
          '识别 UTF-16 文件 '+s.utf16+' 个，跳过 '+s.skipped+' 个，编码待核实 '+s.undecoded+' 个。'))
      if(kind==='source')box.append(hint('页面文字 '+count(s.indexedPages||0)+' 页 · 可检索内容 '+count(s.indexed||0)+' 个文件。'))
      if(scope)box.append(hint(siteLabel(scope)+' · 直接关联菜单 '+data.matched+' 条，同名同扩展名报表 '+data.reportsMatched+' 条。内部子页另按正文检索，不计入直连数。'))
      if(data.examples.length){
        const changes=fold('变更示例 · '+data.examples.length)
        for(const v of data.examples){
          const line=el('div','dx-ref')
          line.append(el('strong','',v.kind+' · '+v.name),hint([v.before,v.after].filter(Boolean).join(' → ')))
          changes.append(line)
        }
        box.append(changes)
      }
      const actions=el('div','dx-actions')
      const apply=button('确认导入',()=>void exclusive(async()=>{
        message(status('正在保存本地索引…'))
        const result=await call<DirectoryOverview>(ctx,'directoryApply',{token:data.token,...scoped(scope),confirmed:true})
        if(!active())return
        changed=true
        overview=result
        selections.clear()
        site=scope
        if(!initial&&!useReview)query.value=''
        message(status('已保存 '+count(s.rows)+' 条记录。可按菜单、文件名或需求描述检索。'))
        list(true)
      }),'primary','check')
      apply.disabled=!data.added&&!data.updated&&!data.removed
      if(apply.disabled)box.append(hint('和当前快照相同，无需重复导入。'))
      actions.append(apply,button('返回目录',()=>{
        void call(ctx,'directoryDiscard',{token:data.token}).catch(()=>undefined)
        message();list()
      },'secondary'))
      box.append(actions)
      area.replaceChildren(box)
    })
  }
  async function init(){
    area.replaceChildren(status('读取本地目录…'))
    try{
      overview=await call<DirectoryOverview>(ctx,'directoryOverview')
      if(!active())return
      const candidates=overview.sites.filter(s=>s.site?.hospital===(local?.hospital||initial?.hospital))
      site=review?boundSite():initial||local?(candidates.length===1?candidates[0].site:undefined):overview.sites[0]?.site
      if(initial&&!local&&!review)message(hint('请先核对原需求的建档状态和项目名称。当前仅可查看目录。'))
      else if(review&&!site)message(hint(siteLabel(review.site)+' 还没有导入菜单，当前仅查本组源码。'))
      else if(initial&&!site)message(hint('当前仅查本组源码。可直接带回文件名，或在左侧选择本院菜单。'))
      list(true)
    }catch(e){if(active())area.replaceChildren(warning(describe(e),()=>void init()))}
  }
  void init()
}
