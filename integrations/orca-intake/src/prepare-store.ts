import path from 'node:path'
import type {PairedBinding} from './pull-reader'
import type {DatabaseSync} from 'node:sqlite'
import {openState} from './local'
import {digest} from './profile'
import type {Applied,Prepared,RawSource,RemoteBinding,RemoteContext,RemoteStatus,RemoteTarget,StageFile,TrackState} from './prepare-types'

export type Job={
  id:string;at:string;kind:'local'|'hospital';archiveId:string;version:number;material:string;root:string
  state:TrackState;message:string;entry:string;requested:string[];files:StageFile[]
  missing:string[];discovered:string[];unresolved:string[];parent?:string;planId?:string;reviewDigest?:string
  target?:RemoteTarget;binding?:RemoteBinding;context?:RemoteContext;ack?:RemoteStatus
  prepared?:Prepared;receipt?:Applied;submitted?:boolean;attempts:number;started:number;ended?:number
}
export type PendingPull={
  binding:PairedBinding;label:string;context:RemoteContext;files:string[];prefix:string;saved?:string
}
export type CaseData={
  sourceSite?:{material:string;campus:string;version:string;serial:number}
  pull?:PendingPull
  revision:number;local:StageFile[];candidates?:string[];material:string;directory?:string
  device?:{target:RemoteTarget;siteHash:string};jobs:Job[]
}
const schema=`
CREATE TABLE IF NOT EXISTS prep_cases (
  owner TEXT PRIMARY KEY,rev INTEGER NOT NULL,body TEXT NOT NULL,checksum TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS prep_bytes (
  owner TEXT NOT NULL,sha TEXT NOT NULL,content BLOB NOT NULL,PRIMARY KEY(owner,sha)
) STRICT;
CREATE TABLE IF NOT EXISTS prep_log (
  owner TEXT NOT NULL,rev INTEGER NOT NULL,job TEXT,stage TEXT NOT NULL,stamp INTEGER NOT NULL,elapsed INTEGER,
  PRIMARY KEY(owner,rev)
) STRICT;`
const damaged=()=>Error('本机准备记录或原始字节未能核验，请先保留现场并检查本机存储。')
const versionError=()=>Error('本单已在其他窗口更新，请刷新状态。')
const checksum=(id:string,rev:number,body:string)=>digest(id+'|'+rev+'|'+body)
async function use<T>(home:string,fn:(db:DatabaseSync)=>T){
  const db=await openState(home)
  try{db.exec(schema);return fn(db)}finally{db.close()}
}
function binary(db:DatabaseSync,id:string,sha:string){
  const row=db.prepare('SELECT content FROM prep_bytes WHERE owner=? AND sha=?').get(id,sha)
  if(!(row?.content instanceof Uint8Array)||digest(row.content)!==sha)throw damaged()
  return row.content
}
export function preparationStore(home:string,owner:string){
  if(!/^[a-f0-9]{64}$/.test(owner))throw damaged()
  return {
    // Keep the case lock in its own DB. An OS crash releases it. Checkpoints in
    // the main DB commit before any external PUT, local writes or ACK.
    async exclusive<T>(fn:()=>Promise<T>){
      let lock:DatabaseSync
      try{
        lock=await openState(path.join(home,'operations',owner))
        try{lock.exec('BEGIN IMMEDIATE')}catch(err){lock.close();throw err}
      }catch{throw Error('本单正在操作或无法取得独占权限，请稍后刷新。')}
      try{return await fn()}finally{lock.close()}
    },
    async read():Promise<CaseData>{
      return use(home,db=>{
        const row=db.prepare('SELECT * FROM prep_cases WHERE owner=?').get(owner)
        if(!row)return {revision:0,material:'',local:[],jobs:[]}
        if(typeof row.body!=='string'||typeof row.rev!=='number'||checksum(owner,row.rev,row.body)!==row.checksum)throw damaged()
        const data=JSON.parse(row.body) as CaseData
        if(data.revision!==row.rev||!Array.isArray(data.jobs)||!Array.isArray(data.local))throw damaged()
        return data
      })
    },
    async raw(items:StageFile[]):Promise<RawSource[]>{
      return use(home,db=>items.map(({file,sha256,bytes,origin,hospital})=>{
        const data=binary(db,owner,sha256)
        if(data.byteLength!==bytes)throw damaged()
        // Older staged pulls only recorded the worker-generated origin.
        return {file,sha256,data,origin,...(hospital||origin.startsWith('院端 · ')?{hospital:true as const}:{})}
      }))
    },
    async save(data:CaseData,stage:string,job?:Job,sources:RawSource[]=[]){
      const revision=data.revision+1
      const body=JSON.stringify({...data,revision})
      const hash=checksum(owner,revision,body)
      await use(home,db=>{
        db.exec('BEGIN IMMEDIATE')
        try{
          const old=db.prepare('SELECT rev FROM prep_cases WHERE owner=?').get(owner)
          if((old?.rev??0)!==data.revision)throw versionError()
          for(const src of sources){
            if(!src.data?.byteLength||digest(src.data)!==src.sha256)throw damaged()
            db.prepare('INSERT OR IGNORE INTO prep_bytes VALUES(?,?,?)').run(owner,src.sha256,src.data)
            binary(db,owner,src.sha256)
          }
          db.prepare(`INSERT INTO prep_cases VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
            rev=excluded.rev,body=excluded.body,checksum=excluded.checksum`).run(owner,revision,body,hash)
          const stamp=Date.now()
          db.prepare('INSERT INTO prep_log VALUES(?,?,?,?,?,?)').run(owner,revision,job?.id??null,stage,stamp,job?Math.max(0,stamp-job.started):null)
          db.exec('COMMIT')
        }catch(e){db.exec('ROLLBACK');throw e}
      })
      data.revision=revision
    }
  }
}
export type PrepStore=ReturnType<typeof preparationStore>
