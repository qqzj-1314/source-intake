import {posix} from 'node:path'
import type {DatabaseSync} from 'node:sqlite'
import {digest} from './profile.ts'
import {teamPages} from './directory-map.ts'
import {mapReports,reportDir} from './directory-team.ts'
import {reportNames,supportPaths} from './reference-files.ts'
import type {Entry} from './directory-types'
import type {Annotated} from './directory-search'

// Display metadata only. Never insert these rows into a repository or a hospital index.
function entry(path:string,file:string,report=''):Entry{
  return {id:'ref-'+digest(path),kind:'source',path,file,report,name:posix.basename(path),
    code:'',params:'',permission:'',state:report?'report':'unsupported',flags:[]}
}
function inventory(){
  const rows:Entry[]=[]
  for(const [path,team] of teamPages)rows.push({...entry(path,'csp/'+posix.basename(path)),team})
  for(const path of supportPaths){
    const relative=path.split('/').slice(3).join('/')
    rows.push(entry(path,path.endsWith('.cls')?relative.replaceAll('/','.'):relative))
  }
  for(const {name,team,warning} of mapReports(reportNames)){
    rows.push({...entry(reportDir+name,'',name),team,flags:warning?[warning]:[]})
  }
  return rows
}

let base:{rows:Entry[];version:string}|undefined
export function referenceMap(db:DatabaseSync,target:string,anchor:(row:Entry)=>string){
  if(!base){
    const rows=inventory()
    base={rows,version:digest(JSON.stringify(rows))}
  }
  // Use the same stable path + file key as a future real scan. Only the user's
  // annotations and edits live in SQLite. Never attach notes to the shared base.
  const notes=db.prepare('SELECT anchor,description,tags FROM directory_note WHERE target=? ORDER BY anchor').all(target)
  const edits=db.prepare('SELECT anchor,body FROM directory_map_edit WHERE target=? ORDER BY anchor').all(target)
  const byKey=new Map(notes.map(n=>[n.anchor,n]))
  const rows:Annotated[]=notes.length?base.rows.map(row=>{
    const note=byKey.get(anchor(row))
    return note?{...row,description:String(note.description),tags:JSON.parse(String(note.tags))}:row
  }):base.rows
  const stamp=digest(JSON.stringify([target,base.version,edits,notes]))
  return {rows,stamp,origin:'内置参考地图',reference:true}
}
