import type {DatabaseSync} from 'node:sqlite'
import {openState} from './local.ts'
import {digest} from './profile.ts'
import {directoryIndex,staleDirectory,type Annotated} from './directory-search.ts'
import type {DirectoryOverview,Summary,Entry,Note,Preview,Batch,Change,Practice,Signals} from './directory-types'
import {safeFile} from './locator-graph.ts'
import {practiceTokens} from './directory-content.ts'
import {teamSource,teamMenus,teamOrigin} from './directory-team.ts'
import {applyLabels,checkReindex,mapRows,putNote,saveEdits} from './source-map-store.ts'
import {referenceMap} from './reference-map.ts'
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
CREATE TABLE IF NOT EXISTS directory_signal (
  target TEXT NOT NULL REFERENCES directory_scope(target), id TEXT NOT NULL, sha TEXT NOT NULL,
  page INTEGER NOT NULL, limited INTEGER NOT NULL, body TEXT NOT NULL, checksum TEXT NOT NULL,
  PRIMARY KEY(target,id)
) STRICT;
CREATE TABLE IF NOT EXISTS directory_practice (
  account TEXT NOT NULL, target TEXT NOT NULL, caseId TEXT NOT NULL, batch TEXT NOT NULL, file TEXT NOT NULL,
  number TEXT NOT NULL, tokens TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(account,target,caseId,batch,file)
) STRICT;
CREATE TABLE IF NOT EXISTS directory_map_edit (
  target TEXT NOT NULL, anchor TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(target,anchor)
) STRICT;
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

// Search evidence has no authority over paths, permissions or a frozen plan.
// Keep it separate so a 0.3.x snapshot can be enriched without replacing a
// single directory row, annotation, revision, or approved file list.
function withoutSignals({signals,...rest}:Entry){return rest}
function writeSignals(db:DatabaseSync,target:string,rows:Entry[]){
  db.prepare('DELETE FROM directory_signal WHERE target=?').run(target)
  const add=db.prepare('INSERT INTO directory_signal VALUES(?,?,?,?,?,?,?)')
  for(const r of rows){
    if(!r.signals||!r.hash||r.kind!=='source')continue
    const body=JSON.stringify(r.signals)
    add.run(target,r.id,r.hash,Number(/\.csp$/i.test(r.file)),Number(!!r.signals.limited),body,digest(target+r.id+r.hash+body))
  }
}
function signalStats(db:DatabaseSync,target:string){
  const stats=db.prepare('SELECT count(*) AS n,sum(page) AS p,sum(limited) AS l FROM directory_signal WHERE target=?').get(target)!
  return {indexed:Number(stats.n),indexedPages:Number(stats.p),limited:Number(stats.l)}
}
function sources(db:DatabaseSync,target:string){
  const data=older(db,target)
  const ids=new Map(data.map(r=>[r.id,r]))
  for(const row of db.prepare('SELECT id,sha,body,checksum FROM directory_signal WHERE target=?').iterate(target)){
    const r=ids.get(String(row.id))
    if(!r||r.hash!==row.sha||typeof row.body!=='string'||row.checksum!==digest(target+r.id+r.hash+row.body))throw invalid()
    r.signals=JSON.parse(row.body) as Signals
  }
  return data
}
function practices(db:DatabaseSync,scope:string,site:Site):Practice[]{
  const rows=db.prepare('SELECT caseId,batch,number,file,tokens,at FROM directory_practice WHERE account=? AND target=? ORDER BY at DESC,file LIMIT 500')
    .all(scope,dataset(scope,site))
  return rows as unknown as Practice[]
}
function overview(db:DatabaseSync,scope:string):DirectoryOverview{
  const all=db.prepare('SELECT summary FROM directory_scope WHERE account=? ORDER BY revision DESC').all(scope)
    .map(row=>summaryOf({summary:row.summary})).sort((a,b)=>b.at.localeCompare(a.at))
  const annotated=Number(db.prepare(`SELECT count(*) AS n FROM directory_note n
    JOIN directory_scope s ON s.target=n.target WHERE s.account=? AND EXISTS
    (SELECT 1 FROM directory_entry e WHERE e.target=n.target AND e.anchor=n.anchor)`).get(scope)?.n)
  const source=all.find(v=>v.kind==='source')
  if(source){
    const target=dataset(scope)
    Object.assign(source.stats,signalStats(db,target))
    if(source.stats.teamVersion){
      const diffs=db.prepare('SELECT e.body AS original,m.body FROM directory_map_edit m JOIN directory_entry e ON e.target=m.target AND e.anchor=m.anchor WHERE m.target=?')
      for(const row of diffs.iterate(target)){
        const entry=JSON.parse(String(row.original)) as Entry
        if(!entry.team||!entry.file.endsWith('.csp'))continue
        const old=entry.team.ids.length,next=JSON.parse(String(row.body)).ids.length
        source.stats.entries=(source.stats.entries||0)+Number(!!next)-Number(!!old)
        source.stats.menuRows=(source.stats.menuRows||0)+next-old
      }
    }
  }
  const remembered=Number(db.prepare('SELECT count(*) AS n FROM directory_practice WHERE account=?').get(scope)?.n)
  return {sites:all.filter(v=>v.kind==='menu'),source,annotated,remembered}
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
    if(JSON.stringify(withoutSignals(row))===JSON.stringify(entry))unchanged++
    else {updated++;example('改动',prior,row)}
  }
  for(const prior of old.values())example('移除',prior)
  for(const row of inserts)example('新增',undefined,row)
  return {added,updated,unchanged,removed:old.size,examples}
}
function replaceSnapshot(db:DatabaseSync,scope:string,batch:Batch,site?:Site){
  const {kind,origin,stats,rows}=batch
  if(!rows.length||stats.rows!==rows.length||kind==='menu'&&!site||rows.some(r=>r.kind!==kind))throw invalid()
  const location=kind==='menu'?site:undefined
  const target=dataset(scope,location)
  const prior=header(db,target)
  if(kind==='source')checkReindex(db,target,rows,anchor)
  if(kind==='menu'&&!prior&&overview(db,scope).sites.length>=160)throw Error('本账号医院版本数已达到上限。')
  const revision=(prior?.revision||0)+1
  const summary:Summary={kind,origin,stats,site:location,revision,at:new Date().toISOString()}
  const sorted=[...rows].sort((a,b)=>a.id===b.id?0:a.id<b.id?-1:1)
  const blobs=sorted.map(r=>JSON.stringify(withoutSignals(r)))
  const fingerprint=digest(blobs.join('\n'))
  if(prior?.fingerprint===fingerprint&&JSON.stringify(summaryOf(prior).stats.reserved)===JSON.stringify(stats.reserved)){
    if(kind==='source'&&sorted.some(r=>r.signals))writeSignals(db,target,sorted)
    return
  }
  db.prepare(`INSERT INTO directory_scope(target,account,kind,revision,fingerprint,summary) VALUES(?,?,?,?,?,?)
    ON CONFLICT(target) DO UPDATE SET revision=excluded.revision,fingerprint=excluded.fingerprint,summary=excluded.summary`)
    .run(target,scope,kind,revision,fingerprint,JSON.stringify(summary))
  db.prepare('DELETE FROM directory_entry WHERE target=?').run(target)
  const insert=db.prepare('INSERT INTO directory_entry VALUES(?,?,?,?,?,?,?)')
  for(let i=0;i<sorted.length;i++){
    const r=sorted[i]
    insert.run(target,r.id,anchor(r),r.name,r.file||r.report,r.state,blobs[i])
  }
  if(kind==='source')writeSignals(db,target,sorted)
}

function scopedBatch(db:DatabaseSync,scope:string,batch:Batch){
  const target=dataset(scope),meta=header(db,target)
  const mapped=meta&&summaryOf(meta).stats.teamVersion
  if(batch.kind==='source')return mapped||batch.origin===teamOrigin?teamSource(batch):batch
  if(!mapped)return batch
  const filtered=teamMenus(batch,older(db,target))
  if(!filtered.rows.length)throw Error('没有匹配的本组菜单，原目录未变。')
  return filtered
}

// Upgrade the verified, account-specific 159 snapshot in one transaction.
// Never embed personal notes in the source body or touch hospital archives.
function upgradeTeam(db:DatabaseSync,scope:string){
  const target=dataset(scope),meta=header(db,target)
  if(!meta)return
  const {kind,origin,stats}=summaryOf(meta)
  if(kind!=='source'||origin!==teamOrigin||stats.teamVersion!==undefined)return
  const rows=sources(db,target).map(({description,tags,...entry})=>entry)
  if(rows.length!==stats.rows)throw invalid()
  replaceSnapshot(db,scope,teamSource({kind,origin,stats,rows}))
}
export type DraftBatch = {batch:Batch;site?:Site;stamp:string}
export function directoryStore(home:string,scope:string){
  if(!scope)throw Error('账号范围未确定。')
  async function tx<T>(write:boolean,operation:(db:DatabaseSync)=>T){
    const db=await openState(home)
    try{
      db.exec(schema)
      const source=header(db,dataset(scope))
      const pending=source&&summaryOf(source).origin===teamOrigin&&!summaryOf(source).stats.teamVersion
      db.exec(write||pending?'BEGIN IMMEDIATE':'BEGIN')
      if(pending)upgradeTeam(db,scope)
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
  function bump(db:DatabaseSync,target:string,meta:Header){
    const summary=summaryOf(meta)
    summary.revision++
    db.prepare('UPDATE directory_scope SET revision=?,summary=? WHERE target=?')
      .run(summary.revision,JSON.stringify(summary),target)
  }
  function readMap(db:DatabaseSync,target:string,meta?:Header){
    if(!meta)return referenceMap(db,target,anchor)
    return {rows:older(db,target),stamp:directoryStamp(db,scope),origin:summaryOf(meta).origin,reference:false}
  }
  return {
    overview:()=>tx(false,db=>overview(db,scope)),
    mapList:(offset:number,expected:string)=>tx(false,db=>{
      const target=dataset(scope)
      const {rows,stamp,origin,reference}=readMap(db,target,header(db,target))
      if((offset||expected)&&stamp!==expected)throw staleDirectory()
      const page=mapRows(db,target,rows,anchor,offset)
      if(reference)for(const row of page)if(row.state!=='report')row.state='reference'
      return {rows:page,total:rows.length,stamp,origin,reference}
    }),
    mapSave:(stamp:string,edits:unknown)=>tx(true,db=>{
      const target=dataset(scope),meta=header(db,target)
      const current=readMap(db,target,meta)
      if(stamp!==current.stamp)throw staleDirectory()
      const changed=saveEdits(db,target,current.rows,anchor,edits)
      if(!changed)return {changed,stamp}
      if(meta)bump(db,target,meta)
      return {changed,stamp:meta?directoryStamp(db,scope):referenceMap(db,target,anchor).stamp}
    }),
    stamp:(site?:Site)=>tx(false,db=>directoryStamp(db,scope,site)),
    // Recommendations may change independently of the authorized plan stamp.
    // This read token is only for one short-lived panel cache.
    displayVersion:(site?:Site)=>tx(false,db=>{
      const stamp=directoryStamp(db,scope,site)
      const history=site?db.prepare('SELECT count(*) AS total,max(at) AS latest FROM directory_practice WHERE account=? AND target=?')
        .get(scope,dataset(scope,site)):undefined
      return {stamp,version:JSON.stringify([stamp,history,signalStats(db,dataset(scope))])}
    }),
    index:(site?:Site,expected?:string)=>tx(false,db=>{
      const stamp=directoryStamp(db,scope,site)
      if(expected!==undefined&&stamp!==expected)throw staleDirectory()
      const repo=sources(db,dataset(scope))
      const data=site?header(db,dataset(scope,site)):undefined
      let menus=site&&data?older(db,dataset(scope,site)):[]
      let reserved=data?summaryOf(data).stats.reserved:undefined
      if(data&&repo.some(r=>r.team)){
        const filtered=teamMenus({...summaryOf(data),rows:menus},repo)
        menus=filtered.rows
        reserved=[...new Set([...(reserved||[]),...(filtered.stats.reserved||[])])]
      }
      // Personal labels are searchable only after the hospital route check.
      applyLabels(db,dataset(scope),repo,anchor)
      return directoryIndex(menus,repo,stamp,site?practices(db,scope,site):[],reserved)
    }),
    preview:({batch,site,stamp}:DraftBatch,token:string)=>tx(false,db=>{
      check(db,site,stamp)
      const {kind,origin,stats,rows}=scopedBatch(db,scope,batch)
      if(!rows.length||kind==='menu'&&!site)throw Error('请先确认导入范围。')
      const menus=site?older(db,dataset(scope,site)):[]
      const repo=older(db,dataset(scope))
      const numbers=kind==='source'&&!menus.length?{matched:0,reportsMatched:0}:
        directoryIndex(kind==='menu'?rows:menus,kind==='source'?rows:repo,stamp).numbers
      const delta=changes(kind==='menu'?menus:repo,rows)
      return {token,kind,origin,stats,site,...delta,matched:numbers.matched,reportsMatched:numbers.reportsMatched} satisfies Preview
    }),
    apply:({batch,site,stamp}:DraftBatch)=>tx(true,db=>{
      check(db,site,stamp)
      replaceSnapshot(db,scope,scopedBatch(db,scope,batch),site)
      return overview(db,scope)
    }),
    // Local upgrade only. This is intentionally not a panel command. Refuse
    // to enrich from anything but an exact match to the selected snapshot.
    enrich:(batch:Batch)=>tx(true,db=>{
      const target=dataset(scope),old=older(db,target)
      const current=new Map(batch.rows.map(r=>[r.id,r]))
      if(batch.kind!=='source'||!old.length||current.size!==old.length||batch.rows.length!==old.length||
        !batch.rows.some(x=>x.signals)||old.some(r=>{
          const next=current.get(r.id)
          return !next||r.hash!==next.hash||r.path!==next.path||r.file!==next.file||r.state!==next.state
        }))throw staleDirectory()
      writeSignals(db,target,batch.rows)
      return signalStats(db,target)
    }),
    remember:(site:Site,caseId:string,batch:string,number:string,file:string,term:string,remove=false)=>tx(true,db=>{
      if(!site.hospital||!site.version||!safeFile(file)||!batch||!caseId)throw invalid()
      const target=dataset(scope,site)
      if(remove)db.prepare('DELETE FROM directory_practice WHERE account=? AND target=? AND caseId=? AND batch=? AND file=?')
        .run(scope,target,caseId,batch,file)
      else db.prepare('INSERT OR REPLACE INTO directory_practice VALUES(?,?,?,?,?,?,?,?)')
        .run(scope,target,caseId,batch,file,/^\d{1,18}$/.test(number)?number:'本地需求',practiceTokens(term),new Date().toISOString())
    }),
    recorded:(site:Site,caseId:string,batch:string,file:string)=>tx(false,db=>!!db.prepare(
      'SELECT 1 FROM directory_practice WHERE account=? AND target=? AND caseId=? AND batch=? AND file=?')
      .get(scope,dataset(scope,site),caseId,batch,file)),
    note:(site:Site|undefined,id:string,stamp:string,note:Note)=>tx(true,db=>{
      check(db,site,stamp)
      if(id.startsWith('m-')&&!site)throw staleDirectory()
      const target=dataset(scope,id.startsWith('m-')?site:undefined)
      const meta=header(db,target)
      const row=db.prepare('SELECT anchor,body FROM directory_entry WHERE target=? AND id=?').get(target,id)
      if(!meta||!row||row.anchor!==anchor(JSON.parse(String(row.body))))throw staleDirectory()
      const key=String(row.anchor)
      const prior=db.prepare('SELECT description,tags FROM directory_note WHERE target=? AND anchor=?').get(target,key)
      if((prior?.description||'')===note.description&&(prior?.tags||'[]')===JSON.stringify(note.tags))return directoryStamp(db,scope,site)
      putNote(db,target,key,note)
      bump(db,target,meta)
      return directoryStamp(db,scope,site)
    })
  }
}
