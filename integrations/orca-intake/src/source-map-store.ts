import type {DatabaseSync} from 'node:sqlite'
import {posix} from 'node:path'
import {field} from './profile.ts'
import {integer,singleLine,inputObject} from './input-fields.ts'
import type {Annotated} from './directory-search'
import type {Entry,Note} from './directory-types'
import type {MapFields,SourceMapRow} from './source-map-types'

type Anchor=(entry:Entry)=>string
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)
const mapping=(team?:Entry['team']):MapFields=>({
  area:team?.area||'',caption:team?.caption||'',terms:team?.terms||[],ids:team?.ids||[],variants:team?.variants||[]
})
const canEditIds=(r:Entry)=>!!r.team&&/\.csp$/i.test(r.file)
const clean=(values:string[])=>{
  if(/(?:password|token|authorization|密钥|密码)\s*[:=]|Bearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY/i.test(values.join(' ')))
    throw Error('请勿在目录中登记凭据。')
}
function texts(value:unknown,name:string,max:number,size:number){
  if(!Array.isArray(value)||value.length>max)throw Error(name+'最多 '+max+' 个。')
  return [...new Set(value.map(v=>singleLine(v,name,size,true)))]
}
export function readNote(description:unknown,tags:unknown):Note{
  const note={description:field(description,'实际描述',600),tags:texts(tags,'个人标签',20,48)}
  clean([note.description,...note.tags])
  return note
}
export function putNote(db:DatabaseSync,target:string,key:string,note:Note){
  if(!note.description&&!note.tags.length)db.prepare('DELETE FROM directory_note WHERE target=? AND anchor=?').run(target,key)
  else db.prepare('INSERT OR REPLACE INTO directory_note VALUES(?,?,?,?)').run(target,key,note.description,JSON.stringify(note.tags))
}
function parseMapping(data:Record<string,unknown>,row:Entry,current:MapFields):MapFields{
  const area=singleLine(data.area,'模块',80,!!row.team)
  const caption=singleLine(data.caption,'名称',180,!!row.team)
  const terms=texts(data.terms,'业务别名',60,120)
  if(!Array.isArray(data.ids)||data.ids.length>64)throw Error('参考菜单 ID 最多 64 个。')
  const ids=data.ids.map(v=>integer(v,'参考菜单 ID',1))
  if(new Set(ids).size!==ids.length)throw Error('参考菜单 ID 重复。')
  const variants=data.variants===undefined?current.variants.filter(v=>ids.includes(parseInt(v,10))):
    texts(data.variants,'参考参数',64,240)
  if(!canEditIds(row)&&(!same(ids,current.ids)||!same(variants,current.variants)))
    throw Error('只有已核对的 CSP 页面可修改参考菜单 ID 和参数。')
  const used=new Set<number>()
  for(const text of variants){
    const m=/^([1-9]\d*) · (?:动态参数|[\w.-]+=[\p{L}\p{N}_.,%+-]+(?:&[\w.-]+=[\p{L}\p{N}_.,%+-]+)*)$/u.exec(text)
    if(!m||!ids.includes(Number(m[1]))||used.has(Number(m[1])))throw Error('参考参数需对应本行 ID，每个 ID 一行，例如 59254 · EmType=Nur。')
    used.add(Number(m[1]))
  }
  clean([area,caption,...terms,...variants])
  return {area,caption,terms,ids,variants}
}
// These fields describe files. Only the original, verified entry can supply a route or hospital permission.
function overrides(db:DatabaseSync,target:string){
  const result=new Map<string,MapFields>()
  for(const r of db.prepare('SELECT anchor,body FROM directory_map_edit WHERE target=?').iterate(target))
    result.set(String(r.anchor),mapping(JSON.parse(String(r.body))))
  return result
}
export function applyLabels(db:DatabaseSync,target:string,rows:Annotated[],anchor:Anchor){
  const labels=overrides(db,target)
  if(!labels.size)return
  for(const r of rows){
    const label=labels.get(anchor(r))
    if(!label)continue
    if(r.team)r.team=label
    else r.localMap=label
  }
}
export function mapRows(db:DatabaseSync,target:string,rows:Annotated[],anchor:Anchor,offset:number){
  const labels=overrides(db,target)
  const page:SourceMapRow[]=[]
  let bytes=0
  for(let i=offset;i<rows.length&&page.length<400;i++){
    const r=rows[i],custom=labels.get(anchor(r)),base=mapping(r.team)
    const file=r.file||r.report||r.name
    const item:SourceMapRow={id:r.id,path:r.path,file,type:posix.extname(file).slice(1).toUpperCase()||'其他',
      title:r.title||'',hash:r.hash||'',state:r.state,flags:r.flags,references:r.refs?.length||0,
      builtin:!!r.team,canEditIds:canEditIds(r),custom:!!custom,...(custom?{defaults:base}:{}),
      ...(custom||base),description:r.description||'',tags:r.tags||[]}
    bytes+=Buffer.byteLength(JSON.stringify(item))+1
    if(bytes>850_000&&page.length)break
    page.push(item)
  }
  return page
}
export function saveEdits(db:DatabaseSync,target:string,rows:Annotated[],anchor:Anchor,edits:unknown){
  if(!Array.isArray(edits)||!edits.length||edits.length>rows.length)throw Error('请选择需要修改的行。')
  const labels=overrides(db,target),byId=new Map(rows.map(r=>[r.id,r]))
  const remove=db.prepare('DELETE FROM directory_map_edit WHERE target=? AND anchor=?')
  const put=db.prepare('INSERT OR REPLACE INTO directory_map_edit VALUES(?,?,?)')
  let changed=0
  for(const value of edits){
    const data=inputObject(value),id=singleLine(data.id,'条目',96,true),row=byId.get(id)
    if(!row)throw Error('源码条目不存在或重复，请刷新后核对。')
    byId.delete(id)
    const reset=data.reset===true
    const fields=reset?['id','reset']:['id','area','caption','terms','ids','variants','description','tags']
    if(Object.keys(data).some(k=>!fields.includes(k))||fields.some(k=>k!=='variants'&&!Object.hasOwn(data,k)))
      throw Error('请只提交完整的可编辑字段。')
    const key=anchor(row),base=mapping(row.team),current=labels.get(key)||base
    const prior={description:row.description||'',tags:row.tags||[]}
    let next:MapFields,note:Note
    try{
      next=reset?base:parseMapping(data,row,current)
      note=reset?prior:readNote(data.description,data.tags)
    }catch(error){throw Error(row.name+' · '+(error as Error).message)}
    const mapChanged=!same(next,current),noteChanged=!same(prior,note)
    if(!mapChanged&&!noteChanged)continue
    if(mapChanged){
      if(same(next,base)){remove.run(target,key);labels.delete(key)}
      else {put.run(target,key,JSON.stringify(next));labels.set(key,next)}
    }
    if(noteChanged)putNote(db,target,key,note)
    changed++
  }
  checkIds(rows,anchor,labels)
  return changed
}
// Validate the final state, including files that reappear after a reindex.
export function checkReindex(db:DatabaseSync,target:string,rows:Entry[],anchor:Anchor){
  const labels=overrides(db,target)
  if(labels.size)checkIds(rows,anchor,labels)
}
function checkIds(rows:Entry[],anchor:Anchor,labels:Map<string,MapFields>){
  const assigned=new Map<number,string>()
  for(const row of rows){
    for(const id of (labels.get(anchor(row))||row.team)?.ids||[]){
      const other=assigned.get(id)
      if(other)throw Error('参考菜单 ID '+id+' 同时出现在 '+other+' 和 '+row.name+'。')
      assigned.set(id,row.name)
    }
  }
}
