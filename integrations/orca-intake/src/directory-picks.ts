import {request} from './bridge'
import {button,checkbox,describe,el,field,hint,input,status,warning} from './inbox-dom'
import {badge,reasons,related,siteLabel} from './directory-ui'
import type {Detail,DirectoryChoice,DirectoryPicks,Match} from './directory-types'
import type {LocateQuery} from './locator-types'

type Choose=(choice:DirectoryChoice,item:Match,file:string)=>void
export function directoryPicks(data:DirectoryPicks,epoch:string,draft:LocateQuery,choose:Choose){
  const root=el('details','dx-picks')
  root.dataset.locatorSection='directory'
  root.open=!draft.directory||draft.directory.stamp!==data.stamp
  root.append(el('summary','',data.hasMenus?'本院菜单匹配':'本组目录匹配'),
    hint((data.hasMenus?siteLabel(data.site):'本院版本未导入菜单，仅显示本组源码')+' · 选择前核实适用范围和入口路径。'))
  if(!data.items.length)root.append(hint('未找到对应入口。可修改业务名称后重新分析，也可在源码目录中补充个人标签。'))
  const chosen=draft.directory
  const hits=el('div')
  const showAll=button('查看其余候选',()=>{
    for(const row of Array.from(hits.children))(row as HTMLElement).hidden=false
    showAll.hidden=true
  },'link')
  for(const [i,item] of data.items.entries()){
    const row=el('div','dx-hit')
    const line=el('div','dx-row-name')
    const selected=chosen?.id===item.id&&data.stamp===chosen.stamp
    line.append(el('strong','dx-name',item.name),badge(item))
    const panel=el('div')
    row.append(line,el('code','dx-path',item.wire||item.report||item.file||'未登记独立文件'),
      hint(item.path),reasons(item))
    const more=button(selected?'核对已选引用':item.usable?'核对入口与引用':'查看依据',async()=>{
      if(!panel.hidden){panel.hidden=true;return}
      panel.hidden=false
      panel.replaceChildren(status('正在核对来源…'))
      try{
        const detail=await request<Detail>('directoryDetail',{epoch,site:data.site,id:item.id,stamp:data.stamp})
        if(!row.isConnected)return
        panel.replaceChildren(related(detail))
        if(!detail.item.usable){panel.append(hint('此项仅供核对，不能作为目录取码入口。'));return}
        const prefix=input('院端 Web 前缀',selected?chosen?.prefix||'':'','按院端清单核实，例如 web，不确定可留空')
        panel.append(field('院端 Web 前缀（可选）',prefix,'只加到 Web 文件前，类名不变。'))
        const options=el('div','dx-deps')
        const checks=detail.deps.map(d=>{
          const control=checkbox(d.file,!!selected&&!!chosen?.files.includes(d.file))
          options.append(control.line,hint(d.from+' · 第 '+d.line+' 行'))
          return {input:control.field,dep:d}
        })
        if(checks.length){
          const actions=el('div','ib-line')
          actions.append(hint('关联文件 · '+checks.length+'，按需勾选'),
            button('勾选直接引用',()=>{for(const v of checks)v.input.checked=v.dep.depth===1},'link'),
            button('清空勾选',()=>{for(const v of checks)v.input.checked=false},'quiet'))
          panel.append(actions,options)
        }
        if(detail.more||detail.unresolved)panel.append(hint('存在缺件、同名或未展开引用，请对照院端实际版本。'))
        const message=el('div')
        const apply=button('带入取码清单',()=>{
          const files=checks.filter(c=>c.input.checked).map(c=>c.dep.file)
          if(files.length>39){message.replaceChildren(warning('入口外最多选择 39 个引用。'));return}
          const raw=prefix.value.trim()
          if(/^[/\\]|\\|:\/|\.\./.test(raw)){message.replaceChildren(warning('院端 Web 前缀请填写相对目录，使用正斜线分隔。'));return}
          const base=raw.replace(/\/+$/,'')
          const file=base&&!/\.cls$/i.test(item.wire)?base+'/'+item.wire:item.wire
          choose({id:item.id,stamp:data.stamp,files,...(base?{prefix:base}:{})},item,file)
        },'secondary','check')
        const actions=el('div','dx-actions')
        actions.append(apply,hint('仅更新候选范围，不会取回或写入文件。'))
        panel.append(actions,message)
      }catch(e){panel.replaceChildren(warning(describe(e)))}
    },'link')
    panel.hidden=true
    const tools=el('div','ib-line')
    tools.append(hint(selected?'已选 · '+chosen.files.length+' 个引用':item.reason),more)
    row.append(tools,panel)
    row.hidden=i>2&&!selected
    hits.append(row)
  }
  root.append(hits)
  if(data.items.length>3)root.append(showAll)
  return root
}
