import path from 'node:path'
import {closeSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmdirSync} from 'node:fs'
import {directoryPart, sha} from './archive-input.ts'
import {hospitalName, projectName, suggestedName} from './project-name.ts'
import type {ArchiveRecord,CaseInfo,WorkspaceFields} from './case-types'

export const pathKey = (p:string) => process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p)
export const inside = (parent:string,child:string) =>
  pathKey(parent)===pathKey(child)||pathKey(child).startsWith(pathKey(parent)+path.sep)
export function exists(p:string){
  try{return lstatSync(p)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
}
export const unsafe = () => Error('目录归属或实际位置无法核实。请检查项目目录和需求说明，未删除任何文件。')
export const stale = () => Error('本单或项目目录已变化，请刷新后重新确认。')
const binName='.工作台回收站'
export function checkedBase(base:string){
  if(!path.isAbsolute(base)||path.normalize(base)===path.parse(base).root||
    (process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(base))||
    path.resolve(base).split(path.sep).some(s=>s.toLowerCase()===binName.toLowerCase()))
    throw Error('请指定本机独立的建档目录。')
  return path.resolve(base)
}
export function projectRoot(base:string,info:CaseInfo,name?:string){
  return path.join(checkedBase(base),hospitalName(info.hospital),projectName(name,info.title))
}
// Inspect every ancestor, even if the final directory is missing. An absent
// project below a junction is not authority to create or move anything.
function ordinary(dir:string){
  const canonical=path.resolve(dir)
  if(canonical!==dir)throw unsafe()
  const drive=path.parse(dir).root
  let at=drive
  for(const part of dir.slice(drive.length).split(path.sep)){
    at=path.join(at,part)
    const st=exists(at)
    if(!st)return false
    if(!st.isDirectory()||st.isSymbolicLink())throw unsafe()
  }
  if(pathKey(realpathSync.native(dir))!==pathKey(canonical))throw unsafe()
  return true
}
function location(record:ArchiveRecord){
  const parent=path.dirname(record.root)
  const base=checkedBase(path.dirname(parent))
  const allowed=[hospitalName(record.info.hospital),directoryPart(record.info.hospital)]
  if(!allowed.some(name=>pathKey(path.join(base,name))===pathKey(parent)))throw unsafe()
  const leaf=path.basename(record.root)
  if(!/^.+-[0-9a-f]{12}$/.test(leaf)&&projectName(leaf,'')!==leaf)throw unsafe()
  return base
}
export function stamp(record:ArchiveRecord,state:string){
  return sha(JSON.stringify([record.id,record.version,record.updatedAt,record.root,record.fingerprint,state]))
}
// Only the first line identifies the owner. Read enough for the marker and
// CRLF, even when the generated document includes a large attachment list.
export function hasMarker(entry:string,id:string){
  const marker='<!-- orca-intake:'+id+' -->'
  const prefix=Buffer.alloc(Buffer.byteLength(marker)+2)
  const fd=openSync(entry,'r')
  try{
    let size=0
    while(size<prefix.length){
      const n=readSync(fd,prefix,size,prefix.length-size,null)
      if(!n)break
      size+=n
    }
    return prefix.toString('utf8',0,size).split(/\r?\n/,1)[0]===marker
  }finally{closeSync(fd)}
}
export function workspace(record:ArchiveRecord):WorkspaceFields{
  const leaf=path.basename(record.root)
  const name=/^.+-[0-9a-f]{12}$/.test(leaf)?suggestedName(record.info.title):leaf
  const fields={projectName:name}
  if(record.retiredAt)return {...fields,workspace:'pending',recycledTo:record.recycledTo,
    workspaceStamp:stamp(record,'pending:'+record.retiredAt)}
  try{
    location(record)
    if(!ordinary(record.root))return {...fields,workspace:'missing',workspaceStamp:stamp(record,'missing')}
    const entry=path.join(record.root,'需求说明.md')
    const folder=lstatSync(record.root,{bigint:true})
    const file=lstatSync(entry,{bigint:true})
    if(!folder.isDirectory()||folder.isSymbolicLink()||!file.isFile()||file.isSymbolicLink()||file.nlink!==1n||
      file.size>2097152n||!hasMarker(entry,record.id))throw unsafe()
    return {...fields,workspaceStamp:stamp(record,[folder.dev,folder.ino,folder.birthtimeNs,folder.mtimeNs,
      file.dev,file.ino,file.birthtimeNs,file.mtimeNs,file.size].join(':'))}
  }catch{return {...fields,workspace:'blocked'}}
}

// Move only the known directory, never recurse or follow a child. Keep the bin
// on the same volume for atomic rename. There is no permanent deletion fallback.
export function recycle(record:ArchiveRecord,baseDir:string,expected:string,at:Date){
  const base=location(record)
  if(pathKey(base)!==pathKey(checkedBase(baseDir)))
    throw Error('建档根目录已更换。请切回本单原来的建档根目录再删除。')
  if(!ordinary(base))throw stale()
  const parent=path.join(base,binName)
  if(!ordinary(parent))mkdirSync(parent,{mode:0o700})
  if(!ordinary(parent))throw unsafe()
  const two=(n:number)=>String(n).padStart(2,'0')
  const time=[at.getFullYear(),two(at.getMonth()+1),two(at.getDate())].join('-')+' '+
    [two(at.getHours()),two(at.getMinutes()),two(at.getSeconds())].join('-')+'.'+String(at.getMilliseconds()).padStart(3,'0')
  const slot=path.join(parent,time+' '+hospitalName(record.info.hospital))
  mkdirSync(slot,{mode:0o700})
  const to=path.join(slot,path.basename(record.root))
  try{
    if(!ordinary(slot)||exists(to)||!inside(parent,to)||inside(record.root,to)||
        workspace(record).workspaceStamp!==expected)throw stale()
    renameSync(record.root,to)
  }catch(e){
    // Only our new empty slot, never a project directory.
    if(ordinary(slot))try{rmdirSync(slot)}catch{}
    throw e
  }
  return to
}
export function returnFromBin(record:ArchiveRecord,to:string){
  const parent=path.join(location(record),binName)
  if(!inside(parent,to)||!ordinary(to)||!ordinary(path.dirname(record.root))||exists(record.root))throw stale()
  const entry=path.join(to,'需求说明.md')
  const file=lstatSync(entry)
  if(!file.isFile()||file.isSymbolicLink()||file.nlink!==1||file.size>2097152||
    !hasMarker(entry,record.id))throw unsafe()
  renameSync(to,record.root)
}
