import {button,call,describe,el,hint,icon,input,type Context} from './inbox-dom'
import type {MapEdit,SourceMapPage,SourceMapRow as Row} from './source-map-types'

type Key=Exclude<keyof MapEdit,'id'>
type Draft=Record<Key,string>
type Column={key:keyof Row;name:string;type:string;help:string;edit?:Key}
const columns:Column[]=[
  {key:'file',name:'文件',type:'文本',help:'索引中的文件名或相对路径。报表显示模板名。'},
  {key:'area',edit:'area',name:'模块',type:'文本',help:'业务分组，最多 80 字。内置页面和报表必填。'},
  {key:'caption',edit:'caption',name:'名称',type:'文本',help:'检索结果中的业务名称，最多 180 字。内置页面和报表必填。'},
  {key:'ids',edit:'ids',name:'参考菜单 ID',type:'整数列表',help:'用逗号隔开，最多 64 个。删除编号会清除对应参数，清空后作为子页。每个编号只能对应一个文件。'},
  {key:'terms',edit:'terms',name:'业务别名',type:'文本列表',help:'逗号或换行分隔，最多 60 个，每个 120 字。可用别名在源码目录里搜索。'},
  {key:'variants',edit:'variants',name:'参考参数',type:'文本列表',help:'每个编号一行，例如 59254 · EmType=Nur 或 60373 · 动态参数。多个参数用 & 连接。'},
  {key:'description',edit:'description',name:'实际描述',type:'多行文本',help:'最多 600 字，与源码目录的实际描述共用。'},
  {key:'tags',edit:'tags',name:'个人标签',type:'文本列表',help:'逗号或换行分隔，最多 20 个，每个 48 字。与源码目录共用。'},
  {key:'path',name:'源码路径',type:'文本',help:'源码库中的相对路径。重新索引同一路径、同一文件时保留修改。'},
  {key:'title',name:'页面标题',type:'文本',help:'从源码中识别出的原始标题。'},
  {key:'type',name:'类型',type:'文本',help:'文件扩展名。'},
  {key:'references',name:'引用数',type:'整数',help:'索引识别到的直接文件引用数量。'},
  {key:'state',name:'索引状态',type:'枚举',help:'reference 为内置参考，ready 为已定位文件，report 为报表模板。'},
  {key:'flags',name:'核对提示',type:'文本列表',help:'索引发现的异常或待核对信息。'},
  {key:'id',name:'条目 ID',type:'文本',help:'账号内源码条目的唯一标识，区别于参考菜单 ID。'},
  {key:'hash',name:'文件校验值',type:'文本',help:'索引时记录的文件摘要。'}
]
function access(c:Column){
  return !c.edit?'只读':c.edit==='ids'||c.edit==='variants'?'仅已核对的 CSP':'可编辑'
}
function tableHead(labels:string[]){
  const head=el('thead'),line=el('tr')
  for(const label of labels){
    const title=el('th','',label)
    title.scope='col'
    line.append(title)
  }
  head.append(line)
  return head
}
function structureTable(){
  const table=el('table','sm-structure'),body=el('tbody')
  table.setAttribute('aria-label','源码地图表结构')
  table.append(tableHead(['列名','字段','类型','修改范围','说明']),body)
  for(const c of columns){
    const tr=el('tr')
    tr.append(el('td','',c.name),el('td','number',c.key),el('td','',c.type),
      el('td',c.edit?'sm-blue':'',access(c)),el('td','',c.help))
    body.append(tr)
  }
  return table
}
function select(label:string,options:string[]){
  const field=el('select','ib-input')
  field.setAttribute('aria-label',label)
  field.append(...options.map(s=>el('option','',s)))
  return field
}
function fields(row:MapEdit):Draft{
  return {area:row.area,caption:row.caption,terms:row.terms.join('，'),ids:row.ids.join('，'),
    variants:row.variants.join('\n'),description:row.description,tags:row.tags.join('，')}
}
const split=(s:string)=>s.split(/[,，、\n]/).map(v=>v.trim()).filter(Boolean)
function edit(row:Row,draft:Draft):MapEdit{
  const {area,caption,description}=draft,original=fields(row)
  const ids=split(draft.ids).map(s=>{
    if(!/^[1-9]\d*$/.test(s)||!Number.isSafeInteger(Number(s)))throw Error(row.file+' 的参考菜单 ID 应为正整数，用逗号隔开。')
    return Number(s)
  })
  const variants=draft.variants===original.variants?row.variants.filter(v=>ids.includes(parseInt(v,10))):
    draft.variants.split('\n').map(v=>v.trim()).filter(Boolean)
  return {id:row.id,area,caption,description,ids,variants,
    terms:draft.terms===original.terms?row.terms:split(draft.terms),
    tags:draft.tags===original.tags?row.tags:split(draft.tags)}
}
function group(r:Row){
  return r.type==='CSP'?(r.ids.length?'菜单入口':'子页'):r.state==='report'?'报表':r.type
}
const order=(r:Row)=>r.type==='CSP'?r.ids.length?0:1:r.state==='report'?2:3
const display=(r:Row,k:keyof Row)=>Array.isArray(r[k])?r[k].join('、'):String(r[k]??'')
const matches=(r:Row,terms:string[])=>{
  if(!terms.length)return true
  const text=columns.map(c=>display(r,c.key)).join(' ').toLowerCase()
  return terms.every(word=>text.includes(word))
}

export function sourceMapPane(page:HTMLElement,ctx:Context){
  page.classList.add('sm')
  let rows:Row[]=[],stamp='',pageNo=0,loading=false,saving=false,reference=false
  const drafts=new Map<string,Draft>()
  const top=el('div','dx-head'),origin=hint(''),note=el('div','sm-note'),message=el('div','sm-message')
  message.setAttribute('role','status')
  const back=button('返回需求',()=>guard(ctx.back),'quiet','back')
  const refresh=button('刷新',()=>guard(()=>void load()),'quiet','refresh')
  const save=button('保存修改',()=>void submit(),'primary','check')
  const schema=button('表结构',()=>showSchema(structure.hidden),'secondary','table')
  const data=button('返回数据',()=>showSchema(false),'secondary','table')
  top.append(back,el('h1','','源码地图'),origin,schema,data,refresh,save)
  const tools=el('div','sm-tools'),search=el('div','dx-query')
  const query=input('搜索源码地图','','搜索模块、名称、菜单 ID、文件或标签','search')
  search.append(icon('search'),query)
  const area=select('筛选模块',['全部模块']),kind=select('筛选类型',['全部类型'])
  const scope=select('筛选修改状态',['全部状态','待保存','自定义映射','有标注'])
  const clear=button('清空筛选',()=>{
    query.value=''
    area.selectedIndex=kind.selectedIndex=scope.selectedIndex=0
    filter()
  },'link')
  tools.append(search,area,kind,scope,clear)
  const grid=el('div','sm-scroll'),table=el('table','sm-data'),body=el('tbody')
  table.setAttribute('aria-label','源码地图数据')
  const head=tableHead(columns.map(c=>c.name))
  columns.forEach((c,i)=>{
    const th=head.rows[0].cells[i]
    th.className='sm-'+c.key+(c.edit?' sm-blue':'')
    th.title=access(c)+' · '+c.help
  })
  table.append(head,body)
  const empty=el('div','sm-empty')
  grid.append(table,empty)
  const structure=el('div','sm-scroll')
  structure.append(structureTable())
  const bottom=el('div','sm-pager'),count=el('span'),changes=el('strong','sm-blue'),where=el('span')
  const size=select('每页行数',['50 行','100 行','全部行'])
  const previous=button('上一页',()=>{pageNo--;render()},'secondary')
  const next=button('下一页',()=>{pageNo++;render()},'secondary')
  bottom.append(count,changes,size,previous,where,next)
  const confirm=el('div','sm-confirm')
  page.append(top,confirm,tools,note,message,grid,structure,bottom)
  function showSchema(open:boolean){
    grid.hidden=tools.hidden=bottom.hidden=schema.hidden=open
    structure.hidden=data.hidden=!open
    note.textContent=open?'每行对应一个本组文件。修改只对当前账号生效，参考编号和参数不改变医院菜单、访问权限或源码文件。':
      reference?'内置地图不含源码，不能用于取码。蓝色列的修改仅对当前账号生效。在「源码目录」索引本组源码后，同路径的同名文件会保留修改。':
      '蓝色列可直接编辑，点「保存修改」一次保存所有改动。别名、编号和标签用逗号分隔，参考参数每行一组。'
  }
  function tell(text='',error=false){
    message.classList.toggle('sm-error',error)
    message.textContent=text
  }
  function controls(){
    const busy=loading||saving
    save.disabled=busy||!drafts.size
    refresh.disabled=busy
    back.disabled=saving
    grid.inert=tools.inert=bottom.inert=busy
    changes.textContent=drafts.size?drafts.size+' 行待保存':''
  }
  function guard(action:()=>void){
    if(saving)return
    if(!drafts.size)return action()
    const stay=button('继续编辑',()=>confirm.replaceChildren(),'secondary')
    confirm.replaceChildren(el('span','',drafts.size+' 行修改尚未保存，确定放弃吗？'),stay,
      button('放弃修改',()=>{confirm.replaceChildren();drafts.clear();action()},'quiet'))
    stay.focus()
  }
  function rowNode(row:Row){
    const line=el('tr'),base=fields(row),work={...drafts.get(row.id)||base}
    const file=el('td','sm-file'),name=el('code','',row.file.split('/').pop())
    name.title=row.file
    const actions=el('div','sm-actions')
    const undo=button('撤销',()=>{drafts.delete(row.id);redraw()},'link')
    actions.append(el('span','dx-badge',group(row)),undo)
    if(row.defaults){
      const reset=button('恢复默认',()=>{
        drafts.set(row.id,{...fields({...row,...row.defaults}),description:work.description,tags:work.tags})
        redraw()
      },'quiet')
      reset.title='恢复默认映射，保留实际描述和个人标签。保存后生效。'
      actions.append(reset)
    }
    file.append(name,actions)
    line.append(file)
    function redraw(){
      tell()
      confirm.replaceChildren()
      line.replaceWith(rowNode(row))
      controls()
    }
    function mark(){
      undo.hidden=!drafts.has(row.id)
      line.classList.toggle('sm-dirty',!undo.hidden)
    }
    for(const c of columns.slice(1)){
      const td=el('td','sm-'+c.key),k=c.edit
      if(k&&(row.canEditIds||k!=='ids'&&k!=='variants')){
        const control=k==='area'||k==='caption'?el('input'):el('textarea')
        control.value=work[k]
        control.spellcheck=false
        control.title=c.help
        control.setAttribute('aria-label',c.name+' · '+row.file)
        control.placeholder='—'
        td.classList.toggle('sm-changed',base[k]!==work[k])
        control.addEventListener('input',()=>{
          work[k]=control.value
          if(columns.some(({edit})=>edit&&work[edit]!==base[edit]))drafts.set(row.id,work)
          else drafts.delete(row.id)
          td.classList.toggle('sm-changed',base[k]!==work[k])
          mark()
          confirm.replaceChildren()
          tell()
          controls()
        })
        td.append(control)
      }else{
        const text=display(row,c.key)
        td.classList.add('sm-read')
        td.textContent=text||'—'
        td.title=text
      }
      line.append(td)
    }
    mark()
    return line
  }
  function filter(){pageNo=0;render()}
  function render(keepScroll=false){
    const words=query.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const hits=rows.filter(r=>(!area.selectedIndex||r.area===area.value)&&(!kind.selectedIndex||group(r)===kind.value)&&
      (!scope.selectedIndex||scope.selectedIndex===1&&drafts.has(r.id)||scope.selectedIndex===2&&r.custom||
        scope.selectedIndex===3&&(r.description||r.tags.length))&&matches(r,words))
    const limit=[50,100,rows.length||1][size.selectedIndex]
    const pages=Math.max(1,Math.ceil(hits.length/limit))
    pageNo=Math.max(0,Math.min(pageNo,pages-1))
    const start=pageNo*limit
    count.textContent=hits.length===rows.length?'共 '+rows.length+' 行':'符合 '+hits.length+' / '+rows.length+' 行'
    where.textContent=(pageNo+1)+' / '+pages
    previous.disabled=!pageNo
    next.disabled=pageNo+1>=pages
    empty.hidden=!!hits.length
    empty.textContent=rows.length?'没有匹配的文件，请调整筛选条件。':'暂无源码，请先在「源码目录」导入本组源码。'
    body.replaceChildren(...hits.slice(start,start+limit).map(rowNode))
    if(!keepScroll)grid.scrollTop=0
    controls()
  }
  function choices(node:HTMLSelectElement,values:string[]){
    const value=node.value
    node.replaceChildren(node.options[0],...Array.from(new Set(values.filter(Boolean))).sort((a,b)=>a.localeCompare(b,'zh-CN')).map(v=>el('option','',v)))
    node.value=value
    if(node.selectedIndex<0)node.selectedIndex=0
  }
  async function load(success=''){
    loading=true
    controls()
    tell(success||'正在读取源码地图…')
    try{
      const first=await call<SourceMapPage>(ctx,'sourceMapList')
      const all=first.rows
      while(ctx.current()&&all.length<first.total){
        const chunk=await call<SourceMapPage>(ctx,'sourceMapList',{stamp:first.stamp,offset:all.length})
        if(!chunk.rows.length||chunk.stamp!==first.stamp||chunk.total!==first.total)throw Error('地图已变化，请重新刷新。')
        all.push(...chunk.rows)
      }
      if(!ctx.current())return
      stamp=first.stamp
      reference=!!first.reference
      showSchema(!structure.hidden)
      rows=all.sort((a,b)=>order(a)-order(b)||a.area.localeCompare(b.area,'zh-CN')||a.file.localeCompare(b.file))
      origin.textContent=[ctx.settings.account,first.origin].filter(Boolean).join(' · ')
      choices(area,rows.map(r=>r.area))
      choices(kind,rows.map(group))
      if(success&&scope.selectedIndex===1)scope.selectedIndex=0
      render(true)
      tell(success)
    }catch(error){
      if(ctx.current()){
        rows=[]
        body.replaceChildren()
        count.textContent=where.textContent=''
        empty.hidden=true
        tell([success,describe(error),'请刷新重试。'].filter(Boolean).join(' '),true)
      }
    }finally{loading=false;controls()}
  }
  async function submit(){
    if(saving||loading||!drafts.size)return
    saving=true
    controls()
    confirm.replaceChildren()
    tell('正在保存…')
    try{
      const edits=rows.filter(r=>drafts.has(r.id)).map(r=>edit(r,drafts.get(r.id)!))
      const result=await call<{changed:number}>(ctx,'sourceMapSave',{stamp,edits})
      if(!ctx.current())return
      drafts.clear()
      await load('已保存 '+result.changed+' 行。')
    }catch(error){
      if(ctx.current())tell(describe(error)+' 修改仍保留在表中。',true)
    }finally{saving=false;controls()}
  }
  query.addEventListener('input',filter)
  for(const selector of [area,kind,scope,size])selector.addEventListener('change',filter)
  showSchema(false)
  query.focus()
  void load()
}
