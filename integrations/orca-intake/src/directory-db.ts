import type {DatabaseSync} from 'node:sqlite'
import {openState} from './local.ts'
import {digest} from './profile.ts'
import {directoryIndex,staleDirectory,type Annotated} from './directory-search.ts'
import type {DirectoryOverview,Summary,Entry,Note,Preview,Batch,Change} from './directory-types'
import type {Site} from './review-types'

const schema=`
CREATE TABLE IF NOT EXISTS directory_scope (
  target TEXT PRIMARY KEY, account TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, summary TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS directory_owner ON directory_scope(account,kind);
CREATE TABLE IF NOT EXISTS directory_entry (
  target TEXT NOT NULL REFERENCES directory_scope(target), id TEXT NOT NULL, anchor TEXT NOT NULL,
  caption TEXT NOT NULL, filename TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(target,id)
) STRICT;
CREATE INDEX IF NOT EXISTS directory_anchor ON directory_entry(target,anchor);
CREATE INDEX IF NOT EXISTS directory_caption ON directory_entry(target,caption);
CREATE INDEX IF NOT EXISTS directory_filename ON directory_entry(target,filename);
CREATE TABLE IF NOT EXISTS directory_note (
  target TEXT NOT NULL, anchor TEXT NOT NULL, description TEXT NOT NULL, tags TEXT NOT NULL,
  PRIMARY KEY(target,anchor)
) STRICT;`

const identity=(s:Site)=>[s.hospital,s.campus,s.version]
const dataset=(scope:string,site?:Site)=>digest(JSON.stringify(['directory/1',scope,site?identity(site):'repository']))
// Notes follow a stable menu and route, never a recycled menu ID pointing at new code.
const anchor=(r:Entry)=>digest(JSON.stringify(r.kind==='menu'?
  [r.id,r.code,r.file,r.params,r.report,r.permission,r.code?'':r.name]:[r.path,r.file]))
const summaryOf=(row:{summary:unknown})=>JSON.parse(String(row.summary)) as Summary
const invalid=()=>Error('目录记录校验失败，请重新导入或核对本地存储。')
type Header={revision:number;summary:string;fingerprint:string}
function header(db:DatabaseSync,target:string){
  return db.prepare('SELECT revision,summary,fingerprint FROM directory_scope WHERE target=?').get(target) as Header|undefined
}
export function directoryStamp(db:DatabaseSync,scope:string,site?:Site){
  const source=dataset(scope),menu=site?dataset(scope,site):''
  const src=header(db,source),local=menu?header(db,menu):undefined
  return digest(JSON.stringify([source,src?.revision,src?.fingerprint,menu,local?.revision,local?.fingerprint]))
}
function older(db:DatabaseSync,target:string){
  const meta=header(db,target)
  if(!meta)return [] as Annotated[]
  const result:Annotated[]=[]
  const blobs:string[]=[]
  const stmt=db.prepare(`SELECT e.id,e.anchor,e.body,n.description,n.tags FROM directory_entry e
    LEFT JOIN directory_note n ON n.target=e.target AND n.anchor=e.anchor WHERE e.target=? ORDER BY e.id`)
  for(const row of stmt.iterate(target)){
    const item:Annotated=JSON.parse(String(row.body))
    if(item.id!==row.id||anchor(item)!==row.anchor)throw invalid()
    blobs.push(String(row.body))
    if(row.tags)Object.assign(item,{description:row.description,tags:JSON.parse(String(row.tags))})
    result.push(item)
  }
  if(digest(blobs.join('\n'))!==meta.fingerprint)throw invalid()
  return result
}

function overview(db:DatabaseSync,scope:string):DirectoryOverview{
  const all=db.prepare('SELECT summary FROM directory_scope WHERE account=? ORDER BY revision DESC').all(scope)
    .map(row=>summaryOf({summary:row.summary})).sort((a,b)=>b.at.localeCompare(a.at))
  const annotated=Number(db.prepare(`SELECT count(*) AS n FROM directory_note n
    JOIN directory_scope s ON s.target=n.target WHERE s.account=? AND EXISTS
    (SELECT 1 FROM directory_entry e WHERE e.target=n.target AND e.anchor=n.anchor)`).get(scope)?.n)
  return {sites:all.filter(v=>v.kind==='menu'),source:all.find(v=>v.kind==='source'),annotated}
}
function describe(r:Entry){
  return [r.file||r.name,r.params,r.state==='disabled'?'停用':''].filter(Boolean).join(' · ').slice(0,160)
}
function changes(previous:Annotated[],next:Entry[]){
  const old=new Map(previous.map(r=>[r.id,r]))
  const examples:Change[]=[]
  let added=0,updated=0,unchanged=0
  const example=(kind:Change['kind'],a?:Entry,b?:Entry)=>{
    if(examples.length<12)examples.push({kind,name:(b||a)!.name,before:a?describe(a):'',after:b?describe(b):''})
  }
  const inserts:Entry[]=[]
  for(const row of next){
    const prior=old.get(row.id)
    if(!prior){added++;inserts.push(row);continue}
    old.delete(row.id)
    const {description,tags,...entry}=prior
    if(JSON.stringify(row)===JSON.stringify(entry))unchanged++
    else {updated++;example('改动',prior,row)}
  }
  for(const prior of old.values())example('移除',prior)
  for(const row of inserts)example('新增',undefined,row)
  return {added,updated,unchanged,removed:old.size,examples}
}
export type DraftBatch = {batch:Batch;site?:Site;stamp:string}
export function directoryStore(home:string,scope:string){
  if(!scope)throw Error('账号范围未确定。')
  async function tx<T>(write:boolean,operation:(db:DatabaseSync)=>T){
    const db=await openState(home)
    try{
      db.exec(schema)
      db.exec(write?'BEGIN IMMEDIATE':'BEGIN')
      const result=operation(db)
      db.exec('COMMIT')
      return result
    }catch(err){
      if(db.isTransaction)db.exec('ROLLBACK')
      if((err as NodeJS.ErrnoException)?.code||err instanceof SyntaxError)throw invalid()
      throw err
    }finally{db.close()}
  }
  function check(db:DatabaseSync,site:Site|undefined,expected:string){
    if(!expected||directoryStamp(db,scope,site)!==expected)throw staleDirectory()
  }
  return {
    overview:()=>tx(false,db=>overview(db,scope)),
    stamp:(site?:Site)=>tx(false,db=>directoryStamp(db,scope,site)),
    available:(site:Site)=>tx(false,db=>({
      menus:!!header(db,dataset(scope,site)),repo:!!header(db,dataset(scope))
    })),
    index:(site?:Site,expected?:string)=>tx(false,db=>{
      const stamp=directoryStamp(db,scope,site)
      if(expected!==undefined&&stamp!==expected)throw staleDirectory()
      return directoryIndex(site?older(db,dataset(scope,site)):[],older(db,dataset(scope)),stamp)
    }),
    preview:({batch,site,stamp}:DraftBatch,token:string)=>tx(false,db=>{
      check(db,site,stamp)
      const {kind,origin,stats,rows}=batch
      if(!rows.length||kind==='menu'&&!site)throw Error('请先确认导入范围。')
      const menus=site?older(db,dataset(scope,site)):[]
      const repo=older(db,dataset(scope))
      const {numbers}=directoryIndex(kind==='menu'?rows:menus,kind==='source'?rows:repo,stamp)
      const delta=changes(kind==='menu'?menus:repo,rows)
      return {token,kind,origin,stats,site,...delta,matched:numbers.matched,reportsMatched:numbers.reportsMatched} satisfies Preview
    }),
    apply:({batch,site,stamp}:DraftBatch)=>tx(true,db=>{
      check(db,site,stamp)
      const {kind,origin,stats,rows}=batch
      if(!rows.length||stats.rows!==rows.length||kind==='menu'&&!site||rows.some(r=>r.kind!==kind))throw invalid()
      const location=kind==='menu'?site:undefined
      const target=dataset(scope,location)
      const prior=header(db,target)
      if(kind==='menu'&&!prior&&overview(db,scope).sites.length>=160)throw Error('本账号医院版本数已达到上限。')
      const revision=(prior?.revision||0)+1
      const summary:Summary={kind,origin,stats,site:location,revision,at:new Date().toISOString()}
      const sorted=[...rows].sort((a,b)=>a.id===b.id?0:a.id<b.id?-1:1)
      const blobs=sorted.map(r=>JSON.stringify(r))
      const fingerprint=digest(blobs.join('\n'))
      if(prior?.fingerprint===fingerprint)return overview(db,scope)
      db.prepare(`INSERT INTO directory_scope(target,account,kind,revision,fingerprint,summary) VALUES(?,?,?,?,?,?)
        ON CONFLICT(target) DO UPDATE SET revision=excluded.revision,fingerprint=excluded.fingerprint,summary=excluded.summary`)
        .run(target,scope,kind,revision,fingerprint,JSON.stringify(summary))
      db.prepare('DELETE FROM directory_entry WHERE target=?').run(target)
      const insert=db.prepare('INSERT INTO directory_entry VALUES(?,?,?,?,?,?,?)')
      for(let i=0;i<sorted.length;i++){
        const r=sorted[i]
        insert.run(target,r.id,anchor(r),r.name,r.file||r.report,r.state,blobs[i])
      }
      return overview(db,scope)
    }),
    note:(site:Site|undefined,id:string,stamp:string,note:Note)=>tx(true,db=>{
      check(db,site,stamp)
      if(id.startsWith('m-')&&!site)throw staleDirectory()
      const target=dataset(scope,id.startsWith('m-')?site:undefined)
      const meta=header(db,target)
      const row=db.prepare('SELECT anchor,body FROM directory_entry WHERE target=? AND id=?').get(target,id)
      if(!meta||!row||row.anchor!==anchor(JSON.parse(String(row.body))))throw staleDirectory()
      const key=String(row.anchor)
      const prior=db.prepare('SELECT description,tags FROM directory_note WHERE target=? AND anchor=?').get(target,key)
      if(!note.description&&!note.tags.length){
        if(!prior)return directoryStamp(db,scope,site)
        db.prepare('DELETE FROM directory_note WHERE target=? AND anchor=?').run(target,key)
      }else{
        const tags=JSON.stringify(note.tags)
        if(prior?.description===note.description&&prior.tags===tags)return directoryStamp(db,scope,site)
        db.prepare(`INSERT INTO directory_note VALUES(?,?,?,?) ON CONFLICT(target,anchor) DO UPDATE SET
          description=excluded.description,tags=excluded.tags`).run(target,key,note.description,tags)
      }
      const summary=summaryOf(meta)
      summary.revision++
      db.prepare('UPDATE directory_scope SET revision=?,summary=? WHERE target=?')
        .run(summary.revision,JSON.stringify(summary),target)
      return directoryStamp(db,scope,site)
    })
  }
}
