import {digest} from './profile'
import {integer} from './case-context'
import {textDiff} from './engine'
import {decodeSource,sourceName} from './locator-source'
import {locate,safeFile} from './locator-engine'
import type {Plan} from './locator-types'
import type {Job,PrepStore,CaseData} from './prepare-store'
import type {StageFile,RawSource,ReadView,Importer} from './prepare-types'
import type {Params} from './intake'

export const sameName=(a:string,b:string)=>a.normalize('NFC').toLowerCase()===b.normalize('NFC').toLowerCase()
export function invalidResult(){
  return Object.assign(Error('文件数量、来源或字节摘要与本次授权不符，已隔离。'),{code:'INVALID_RESULT'})
}

export function describeSource(source:RawSource):StageFile{
  sourceName(source.file)
  if(!(source.data instanceof Uint8Array)||!source.data.length||source.data.length>16*1024*1024||
    !source.origin?.trim()||source.sha256!==digest(source.data))throw invalidResult()
  const parsed=decodeSource(source.file,source.data)
  const bom=source.data[0]===239&&source.data[1]===187&&source.data[2]===191
  const lead=source.data[0]*256+source.data[1]
  const encoding=parsed.unknownEncoding?'未知':lead===0xfffe?'UTF-16 LE':lead===0xfeff?'UTF-16 BE':
    bom?'UTF-8 BOM':Buffer.from(parsed.text).equals(source.data)?'UTF-8':
    parsed.truncated?'待完整核对':'GB18030'
  const unknown=!!parsed.unknownEncoding
  return {file:source.file,sha256:source.sha256,origin:source.origin,bytes:parsed.bytes,encoding,
    state:unknown?'unknown':'ready',...(unknown?{issue:'无法确认编码，仅供核对原字节。'}:parsed.truncated?{issue:'预览已截断。'}:{})}
}
export function acceptSources(requested:string[],raw:RawSource[]){
  if(!Array.isArray(raw)||raw.length>requested.length||raw.length>40)throw invalidResult()
  const seen=new Set<string>()
  let total=0
  const files=raw.map(x=>{
    if(!x||!safeFile(x.file)||!requested.includes(x.file)||seen.has(x.file)||!x.data||
       (total+=x.data.byteLength)>16*1024*1024)throw invalidResult()
    seen.add(x.file)
    return describeSource(x)
  })
  return {files,missing:requested.filter(x=>!seen.has(x))}
}
export function conflicts(list:StageFile[]){
  const problems:string[]=[]
  const seen=new Map<string,string>()
  let sum=0
  for(const item of list){
    const key=item.file.normalize('NFC').toLowerCase()
    if(seen.has(key)&&seen.get(key)!==item.sha256)problems.push(item.file+' 同名或路径相同，但文件内容不同。请保留正确的版本。')
    seen.set(key,item.sha256)
    if(item.state==='unknown')problems.push(item.file+' 编码不明确，只能只读核对。')
    sum+=item.bytes
  }
  if(list.length>40||sum>16*1024*1024)problems.push('单批最多选择 40 个文件、总计 16 MiB。')
  return problems
}

export function lineage(data:CaseData,job:Job){
  const chain:Job[]=[]
  let cursor:Job|undefined=job
  const seen=new Set<string>()
  while(cursor){
    if(seen.has(cursor.id)||cursor.material!==job.material||cursor.root!==job.root)throw invalidResult()
    seen.add(cursor.id)
    chain.unshift(cursor)
    const parent:string|undefined=cursor.parent
    if(!parent)break
    cursor=data.jobs.find(x=>x.id===parent)
    if(!cursor||cursor.planId!==job.planId||cursor.archiveId!==job.archiveId||cursor.state==='reverted')throw invalidResult()
  }
  return chain
}

// Parse what was actually returned. References that were not on the submitted
// list are suggestions only. The next batch always requires a new decision.
export async function inspectFiles(store:PrepStore,data:CaseData,job:Job,plan?:Plan){
  const chain=lineage(data,job)
  const files=chain.flatMap(x=>x.files)
  const names=new Set(files.map(x=>x.file))
  const wanted=[...new Set([...chain.flatMap(x=>x.requested),...plan?.files??[]])]
  job.missing=wanted.filter(name=>!names.has(name))
  const all=await store.raw(files)
  const unresolved=new Set<string>()
  const sources=all.map(src=>decodeSource(src.file,src.data))
  for(const src of sources){
    if(src.truncated||src.unknownEncoding||!safeFile(src.file))unresolved.add(src.file+' 未能完整核对。')
  }
  const available=sources.filter(s=>safeFile(s.file))
  const preferred=chain[0].entry
  const entry=available.some(s=>s.file===preferred)?preferred:available[0]?.file
  if(!entry){job.discovered=[];job.unresolved=[...unresolved];return}
  const extras=available.filter(x=>x.file!==entry).map(x=>x.file)
  const site=plan?.site??{hospital:'',campus:'',version:''}
  const selection=locate({site,menus:[],sources:available,query:{entry,extras,
    excluded:plan?.query.excluded??[],params:'',menuId:'',permission:'',query:''}})
  const seen=new Set([...names,...job.missing])
  const discovered=new Set(chain.slice(0,-1).flatMap(x=>x.discovered).filter(x=>!seen.has(x)))
  for(const item of selection.files)if(item.purpose==='fetch'&&!seen.has(item.file)&&safeFile(item.file))
    discovered.add(item.file)
  for(const reason of selection.issues)unresolved.add(reason)
  for(const issue of plan?.result.issues??[])if(/菜单|模板|已排除/.test(issue))unresolved.add(issue)
  job.discovered=[...discovered]
  job.unresolved=[...unresolved].slice(0,80)
}

export async function readSelection(store:PrepStore,data:CaseData,p:Params,importer:Importer):Promise<ReadView>{
  const job=p.batch?data.jobs.find(j=>j.id===p.batch):undefined
  if(p.batch&&!job)throw Error('未找到当前单据的指定批次。')
  const list=job?job.files:data.local
  const meta=list.find(x=>x.file===p.file&&x.sha256===p.sha256)
  if(!meta)throw Error('文件选择或摘要已变化，请重新预览。')
  const [record]=await store.raw([meta])
  const source=decodeSource(meta.file,record.data)
  const info={file:meta.file,sha256:meta.sha256,origin:meta.origin,encoding:meta.encoding}
  const line=integer(p.line??1,'行号',1)
  if(source.unknownEncoding){
    const octets=Buffer.from(record.data).subarray(0,512).toString('hex').match(/.{1,32}/g)??[]
    return {...info,lines:octets,start:1,total:octets.length,issue:'未知编码。仅显示前 512 字节的十六进制摘要，不写入工作区。'}
  }
  const lines=source.text.split(/\r\n|\r|\n/)
  if(line>lines.length)throw Error('行号超出预览范围。')
  const start=Math.max(1,line-12)
  const result:ReadView={...info,start,total:lines.length,
    lines:lines.slice(start-1,line+64).map(s=>s.length>1750?s.slice(0,1750)+' …（此行截断）':s),
    issue:source.truncated?'预览内容已截断。':undefined}
  if(p.mode==='diff'){
    if(!job?.receipt||job.receipt.status!=='applied')throw Error('此批尚无可对照的工作副本。')
    const original=await importer.original(job.receipt,meta.file)
    if(digest(original)!==meta.sha256)throw Error('导入原件与保存的摘要不符。')
    const current=await importer.current(job.receipt,meta.file)
    const parsed=decodeSource(meta.file,current)
    if(parsed.unknownEncoding||parsed.truncated||source.truncated)throw Error('无法完整解码，原件与当前文件只能只读核对。')
    result.lines=[]
    const diff=textDiff(source.text,parsed.text)
    let bytes=0
    result.diff=[]
    for(const row of diff){
      bytes+=Buffer.byteLength(JSON.stringify(row))
      if(bytes>600_000||result.diff.length>=1200){result.issue='差异过长，只展示前段。';break}
      result.diff.push(row)
    }
    if(digest(current)===meta.sha256)result.issue='工作副本与原件字节相同。'
    else if(source.text===parsed.text)result.issue='文字一致，但编码或字节序标记不同。'
    else if(source.text.replace(/\r\n?/g,'\n')===parsed.text.replace(/\r\n?/g,'\n'))result.issue='文字一致，换行格式发生变化。'
    else if(!result.issue&&result.diff.length&&source.text.replace(/\s/g,'')!==parsed.text.replace(/\s/g,''))
      result.changeHash=digest(current)
  }
  return result
}
