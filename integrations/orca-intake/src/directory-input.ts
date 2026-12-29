import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,open,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path,{posix} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {pythonRuntime} from './engine'
import {decodeSource} from './locator-source'
import {sourceSignals} from './directory-content'
import {parseSource,safeFile,safeSample} from './locator-graph'
import type {Batch,Entry,IndexStats,Kind,Link} from './directory-types'

type RawMenu = {row:number;ID:string;Name?:string;Caption?:string;SubMenuOf?:string;MenuGroup?:string
  LinkUrl?:string;ValueExpression?:string;LinkReport?:string;JavascriptFunction?:string
  ConditionalExpression?:string;LinkComponent?:string;ChartBook?:string;WorkFlow?:string}
type Workbook = {sheet:string;rows:RawMenu[]}
type Listing = {files:[string,number][];skipped:number}
const sum=(s:string)=>createHash('sha256').update(s).digest('hex')
const stop=/停用|禁用|废弃|废止|作废|不用|不使用|已废|停止使用|暂不发布|暂不使用|已停|已下线|不启用|未启用|暂未启用|暂停使用|取消使用/
const redact=/password|passwd|token|secret|(?:access|private|api)key|用户密码|密钥|口令|授权码|https?:\/\/|[a-z]:\\|[\w.-]+@[\w.-]+\.\w+/i
const label=(v:string|undefined,max=180)=>(v||'').trim().replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,max)
const display=(v:string|undefined,max?:number)=>redact.test(v||'')?'[敏感字段已省略]':label(v,max)
const stats=():IndexStats=>({rows:0,pages:0,distinct:0,disabled:0,unresolved:0,reports:0,skipped:0,undecoded:0,utf16:0})
function common(rows:Entry[],s:IndexStats){
  s.rows=rows.length
  const pages=rows.filter(r=>/\.csp$/i.test(r.file))
  s.pages=pages.length
  s.distinct=new Set(pages.map(r=>r.file.toLowerCase())).size
  s.reports=rows.filter(r=>r.state==='report'||r.report).length
}

function parameters(value:string){
  let unsafe=false, report=''
  const kept:string[]=[]
  for (const pair of value.replace(/^"|"$/g,'').replace(/^[?&]+/,'').split('&')) {
    if(!pair)continue
    const match=/^([a-z][\w.-]{0,50})=([^&]*)$/i.exec(pair)
    if(!match||redact.test(pair)||/password|credential|patient|papmi|episode|adm(id|no)|session|^key$|^pwd$|mobile|phone|身份证|登录/i.test(match[1])||
        /(?:\d[ -]?){10,}/.test(match[2])) { unsafe=true; continue }
    const [,key,raw]=match
    if(/^reportName$/i.test(key)){
      let decoded=''
      try{decoded=decodeURIComponent(raw)}catch{unsafe=true}
      const part=posix.basename(decoded.replaceAll('\\','/'))
      if(!/^[\p{L}\p{N} _().-]{1,190}\.(?:rpx|raq)$/iu.test(part)||part.includes('..')){unsafe=true;continue}
      report=part
      kept.push(key+'='+part)
    }else if(/^[\p{L}\p{N}_.+-]{0,90}$/u.test(raw)) kept.push(pair)
    else unsafe=true
  }
  const params=kept.join('&')
  return {unsafe:unsafe||params.length>640,params:params.slice(0,640),report}
}

export function normalizeMenus(input:Workbook):Batch{
  const map=new Map(input.rows.map(r=>[r.ID,r]))
  if(!input.rows.length||map.size!==input.rows.length||map.has(''))throw Error('菜单 ID 为空或重复，不能覆盖原索引。')
  const s=stats()
  const rows=input.rows.map((r):Entry=>{
    const path:string[]=[], seen=new Set<string>()
    let next:RawMenu|undefined=r, broken=false, disabled=false
    while(next){
      if(seen.has(next.ID)||seen.size>=48){broken=true;break}
      seen.add(next.ID)
      const name=display(next.Caption)||display(next.Name)
      disabled||=stop.test(name)
      path.unshift(name||'未命名')
      if(!next.SubMenuOf)break
      next=map.get(next.SubMenuOf)
      if(!next)broken=true
    }
    if(disabled)s.disabled++
    if(broken)s.unresolved++
    const [raw='',suffix='',...rest]=(r.LinkUrl||'').trim().split('?')
    const file=safeFile(raw)?raw:''
    const exp=r.ValueExpression||''
    const {unsafe,params,report}=parameters([suffix,exp.replace(/^"|"$/g,'').replace(/^&/,'')].filter(Boolean).join('&'))
    const flags:string[]=[]
    if(disabled)flags.push('菜单或上级标有停用')
    if(broken)flags.push('父级缺失或循环')
    if(r.JavascriptFunction)flags.push('含启动脚本，未执行')
    if(r.ConditionalExpression)flags.push('显示条件待核实')
    if(r.LinkComponent||r.ChartBook||r.WorkFlow)flags.push('含组件或动态页签')
    for(const [field,code] of [['组件',r.LinkComponent],['页签簿',r.ChartBook],['工作流',r.WorkFlow]])
      if(code&&/^\d{1,9}$/.test(code))flags.push(field+'编号 '+code+' · 待核对配置')
    for(const m of exp.matchAll(/(?:^|[="'&\s])([a-z0-9_.-]{1,128}\.csp)(?=[?'"&#\s]|$)/gi)){
      if(flags.length<9&&safeFile(m[1])&&!redact.test(m[1]))flags.push('参数提及 '+m[1]+' · 仅作线索')
    }
    if(unsafe||rest.length)flags.push('含动态或敏感参数，已省略')
    if(raw&&!file)flags.push('非本地源码入口')
    const runner=!!(r.LinkReport||report||/^dhccpmrunqianreport(?:group)?\.csp$/i.test(posix.basename(file)))
    if(runner)flags.push('报表模板仅供核对')
    const state=disabled?'disabled':broken?'broken':runner?'report':unsafe||rest.length||r.ConditionalExpression?'dynamic':
      !file?(raw||r.LinkComponent||r.JavascriptFunction?'unsupported':'group'):'ready'
    return {id:'m-'+sum(r.ID),kind:'menu',originalId:display(r.ID,120),name:display(r.Caption)||display(r.Name)||'未命名',
      code:display(r.Name),path:path.join(' / ').slice(-880),file,params,flags,state,report,
      permission:display(r.MenuGroup,150),row:r.row}
  })
  common(rows,s)
  return {kind:'menu',origin:display(input.sheet,80),rows,stats:s}
}

function route(file:string,text:string){
  if(/\.cls$/i.test(file)){
    const cls=/^\s*Class\s+([a-z_][\w]*(?:\.[\w]+)+)\b/im.exec(text)?.[1]
    return cls&&posix.basename(file).toLowerCase()===cls.split('.').pop()!.toLowerCase()+'.cls'?cls+'.cls':''
  }
  // These are candidate server names only. Never join an exported URL to a local root.
  const relative=file.match(/(?:^|\/)((?:csp|scripts|styles|css)\/.+)$/i)?.[1]||''
  return safeFile(relative)?relative:''
}
function resolved(from:string,raw:string){
  if(!from||raw.startsWith('/')||raw.includes('\\')||/[?&#:%]/.test(raw))return ''
  if(/\.cls$/i.test(raw))return safeFile(raw)?raw:''
  if(!from.includes('/'))return ''
  const name=posix.join(posix.dirname(from),raw)
  return name.includes('/')&&safeFile(name)?name:''
}

export function indexSource(relative:string,bytes:Buffer,s:IndexStats):Entry{
  const item=decodeSource(relative,bytes)
  if(bytes.length>=2 && [0xfffe,0xfeff].includes(bytes.readUInt16LE()))s.utf16++
  const file=route(relative,item.text)
  const node=parseSource({...item,file:file||relative},true)
  const flags:string[]=[]
  if(item.unknownEncoding){s.undecoded++;flags.push('编码待确认')}
  if(item.truncated)flags.push('仅解析首段')
  if(!file){s.unresolved++;flags.push('院端路径待核实')}
  const seen=new Set<string>(),refs:Link[]=[]
  let pending=0
  for(const ref of node.refs){
    const target=ref.issue?'':resolved(file,ref.reference)
    if(!target){pending++;continue}
    if(!seen.has(target.toLowerCase())){
      seen.add(target.toLowerCase())
      refs.push({file:target,line:ref.line})
    }
  }
  if(pending||node.issues.length)flags.push('另有动态或未核实引用')
  const title=display(node.title,96)
  const signals=file&&!item.unknownEncoding&&/\.(?:csp|js|cls)$/i.test(file)?sourceSignals(file,item.text):undefined
  if(signals){
    s.indexed=(s.indexed||0)+1
    if(/\.csp$/i.test(file))s.indexedPages=(s.indexedPages||0)+1
    if(item.truncated)signals.limited=true
    if(signals.limited)s.limited=(s.limited||0)+1
  }
  return {id:'s-'+sum(relative),kind:'source',path:relative,name:posix.basename(relative),code:'',
    title:title===node.name?'':title,file,params:'',flags,report:'',state:file&&!item.unknownEncoding?'ready':'unsupported',
    permission:'',hash:item.sha256,refs,...(signals?{signals}:{})}
}

async function readOne(base:string,file:string,size:number){
  const actual=path.resolve(base,file)
  if(path.relative(base,actual).split(path.sep).join('/')!==file)throw Error('相对路径发生变化。')
  const before=await lstat(actual,{bigint:true})
  if(before.size!==BigInt(size)||!before.isFile()||before.nlink!==1n||before.isSymbolicLink()||
    path.relative(actual,await realpath(actual)))throw Error('目录或文件已变，已停止读取。')
  const fd=await open(actual,constants.O_RDONLY|(constants.O_NOFOLLOW||0))
  try{
    const verify=async()=>{
      const now=await fd.stat({bigint:true})
      if(!now.isFile()||now.nlink!==1n||now.dev!==before.dev||now.ino!==before.ino||
        now.size!==before.size||now.mtimeNs!==before.mtimeNs||now.ctimeNs!==before.ctimeNs)throw Error('文件已变化。')
    }
    await verify()
    const bytes=Buffer.alloc(size)
    let done=0
    while(done<size){
      const {bytesRead}=await fd.read(bytes,done,size-done,done)
      if(!bytesRead)throw Error('读取不完整。')
      done+=bytesRead
    }
    await verify()
    return bytes
  }finally{await fd.close()}
}

async function indexRepo(input:Listing,base:string,signal?:AbortSignal):Promise<Batch>{
  const rows:Entry[]=[],s=stats()
  let postings=0
  s.skipped=input.skipped
  for(let i=0;i<input.files.length;i+=8){
    signal?.throwIfAborted()
    const batch=await Promise.all(input.files.slice(i,i+8).map(async([file,size])=>{
      if(/\.(?:rpx|raq)$/i.test(file)){
        const name=posix.basename(file)
        if(file.length>360||file.includes('..')||redact.test(file))return
        return {id:'s-'+sum(file),kind:'source',path:file,name,code:'',file:'',params:'',report:name,
          flags:['模板只登记名称，未读取内容'],state:'report',permission:''} satisfies Entry
      }
      if(!safeSample(file)||!Number.isSafeInteger(size)||size<=0||size>4*1024*1024)return
      const content=await readOne(base,file,size).catch(()=>{throw Error('源码在扫描时已变化、被重定向或无法读取，请重试。')})
      return indexSource(file,content,s)
    }))
    for(const row of batch)if(row){
      postings+=row.signals?.terms.length||0
      if(postings>160*1024*1024)throw Error('全文索引超过本机单批上限，请选择较小的项目目录。原索引未变。')
      rows.push(row)
    }else s.skipped++
  }
  if(!rows.length)throw Error('没有可登记的文件，原索引未变。')
  common(rows,s)
  return {kind:'source',origin:display(path.basename(base)),rows,stats:s}
}

export async function readDirectoryInput(kind:Kind,file:string,signal?:AbortSignal,
    script=fileURLToPath(new URL('./runtime/directory.py',import.meta.url))):Promise<Batch>{
  if(!path.isAbsolute(file)||path.parse(file).root===file||/[\r\n\0]/.test(file)||
    (kind==='menu'&&!/\.xlsx$/i.test(file)))throw Error('请选择本机的菜单 xlsx 或项目目录。')
  const runtime=await pythonRuntime(path.dirname(script))
  let raw
  try{
    const result=await promisify(execFile)(runtime.path,['-I','-B','-S','-X','utf8',script,kind],{
      cwd:tmpdir(),windowsHide:true,maxBuffer:36*1024*1024,timeout:45000,signal,
      env:{SystemRoot:process.env.SystemRoot,INTAKE_DIRECTORY_INPUT:file},encoding:'utf8'
    })
    raw=JSON.parse(result.stdout)
  }catch{throw Error('无法读取所选资料，请核对文件大小和本机 Python 运行环境。')}
  if(raw.error)throw Error(raw.error)
  return kind==='menu'?normalizeMenus(raw):indexRepo(raw,file,signal)
}
