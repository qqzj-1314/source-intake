import {hash} from 'node:crypto'
import {posix} from 'node:path'
import {excluded,fold,key,safeFile,scanner} from './locator-graph.ts'
import type {Entry,Practice,PriorHit,Signals,Trace} from './directory-types'

// Compact postings per file. Store an opaque term key, frequency, and the
// first line, never the source line, credentials, URL arguments, or snippets.
// A collision can only produce a search hint, never a file authorization.
const RECORD=10
const signature=(token:string)=>hash('sha256',token,'buffer').readUIntBE(0,6)
const sensitive=/-----BEGIN|password|passwd|bearer\s+|token\s*[:=]|(?:access|private|api)[_-]?key|credential|secret\s*[:=]|密钥|口令|密码\s*[:=：]|(?:\d[ -]?){11,}/i
function* tokens(value:string){
  for(const m of fold(value).matchAll(/[\u3400-\u9fff]+|[a-z][a-z0-9._]{1,70}/g)){
    const word=m[0]
    if(word.charCodeAt(0)<128){yield word;continue}
    for(let n=2;n<=4;n++)for(let i=0;i<=word.length-n;i++)yield word.slice(i,i+n)
  }
}
function packet(words:Map<string,{freq:number;line:number}>,size:number){
  const buffer=Buffer.alloc(4+words.size*RECORD)
  buffer.writeUInt32BE(size)
  let offset=4
  for(const [token,{freq,line}] of words){
    buffer.writeUIntBE(signature(token),offset,6)
    buffer.writeUInt16BE(Math.min(65535,freq),offset+6)
    buffer.writeUInt16BE(line<=65535?line:0,offset+8)
    offset+=RECORD
  }
  return buffer.toString('base64')
}

const navigation=/(?:\b(?:href|link|linkurl|src|lnk|url|page|location|linkpage|openurl)\b["']?\s*[:=]|\b(?:window\.)?open\s*\(|\.attr\(\s*["']src["']\s*,)\s*$/i
const classPattern=/\b(?:runClassMethod(?:Async)?|serverCall|tkMakeServerCall(?:Async)?|callClassMethod)\s*\(\s*["']([a-z_][\w.]+)["']\s*,\s*["']([\w]+)["']|##class\s*\(\s*([a-z_][\w.]+)\s*\)\s*\.\s*([\w]+)|\bClassName\s*["']?\s*:\s*["']([a-z_][\w.]+)["']|\bClassName=([a-z_][\w.]+)&MethodName=([\w]+)/gi
const methodValue=/(?:\bMethodName["']?\s*:\s*["'])([\w]+)["']/i
const cls=/\.cls$/i
export function sourceSignals(file:string,text:string):Signals{
  const words=new Map<string,{freq:number;line:number}>()
  const traces:Trace[]=[], seen=new Set<string>()
  const cap=cls.test(file)?1600:/\.js$/i.test(file)?4800:8000
  let length=0,limited=false
  const add=(t:Trace)=>{
    const id=fold([t.kind,t.file,t.method].join('|'))
    if(seen.has(id))return
    if(traces.length>=96){limited=true;return}
    seen.add(id);traces.push(t)
  }
  const scan=scanner(file)
  let pending:{name:string;line:number}|undefined
  let i=0
  for(const raw of text.split(/\r\n?|\n/)){
    const line=++i
    if(raw.length>12000)limited=true
    const {code:s,literal}=scan(raw.slice(0,12000))
    if(!s.trim())continue
    if(!sensitive.test(s)){
      const value=s.replace(/(?:https?|ftp):\/\/[^\s"']+|[\w.-]+@[\w.-]+\.\w+/gi,' ')
      for(const tok of tokens(value)){
        length++
        const current=words.get(tok)
        if(current)current.freq++
        else if(words.size<cap)words.set(tok,{freq:1,line})
        else limited=true
      }
    }
    // Do not treat a string containing a sample call, a variable path or
    // a concatenated prefix as a navigation edge. Query values are discarded.
    if(!cls.test(file))for(const m of s.matchAll(/["'\x60]((?:\.\.\/|\.\/)?(?:[\w.-]+\/)*[\w.-]+\.csp)(?=[?#"'\x60])/gi)){
      const at=m.index!
      if(literal[at]||!navigation.test(s.slice(Math.max(0,at-90),at)))continue
      if(m[1].split('/').includes('..')||/^["'\x60]\s*\+/.test(s.slice(at+m[0].length)))continue
      const base=/\.csp$/i.test(file)?posix.dirname(file):'csp'
      const target=posix.normalize(posix.join(base,m[1]))
      if(safeFile(target)&&!sensitive.test(target))add({kind:'navigation',file:target,line})
    }
    if(/\b(?:getChart|ChartBookID|ChartBook)\b/i.test(s))
      add({kind:'configuration',file:'ChartBook',line})
    if(/\bEMCGrpNodeD?\b/i.test(s))add({kind:'configuration',file:'EMCGrpNode',line})
    if(/\bdata-url\b/i.test(s))add({kind:'configuration',file:'data-url',line})
    if(pending){
      const m=methodValue.exec(s)
      if(m&&(!literal[m.index]||/["']$/.test(s.slice(0,m.index)))&&!sensitive.test(m[1]))
        add({kind:'method',file:pending.name,line:pending.line,method:m[1].slice(0,100)})
      pending=undefined
    }
    for(const m of s.matchAll(classPattern)){
      if(literal[m.index!]&&!m[6]&&!m[5])continue
      const name=(m[1]||m[3]||m[5]||m[6])+'.cls'
      if(!safeFile(name)||sensitive.test(name))continue
      const method=m[2]||m[4]||m[7]||methodValue.exec(s.slice(m.index!+m[0].length,m.index!+m[0].length+200))?.[1]
      if(method&&!sensitive.test(method))add({kind:'method',file:name,line,method:method.slice(0,100)})
      else if(m[5])pending={name,line}
    }
  }
  return {terms:packet(words,length),traces,...(limited?{limited:true}:{})}
}
export type TextHit={weight:number;terms:string[];lines:number[];file:string}
type Seen={term:number;count:number;line:number}
// Common ticket wording should not outweigh the labels of the requested form.
const boilerplate=new Set('需求 需要 根据 当前 使用 用户 选择 修改 内容 填写 完成 信息 提供 目标 背景 进行 相关 业务 操作 参数 方法 已完成 按照 其他 现状 目前 问题 页面 是否 已经 成功 系统 处理 医院 设置 可以 部分 实际 调整 要求 增加 新增 调用 功能 其他内容'.split(' '))
function vocabulary(term:string){
  const stable=key(term)
  const map=new Map<number,string>()
  for(const t of new Set(tokens(term))){
    if(!excluded(stable,key(t)||t)&&!sensitive.test(t))map.set(signature(t),t)
    if(map.size>=2400)break
  }
  return map
}
function scanTerms(encoded:string,query:Map<number,string>,suffixes?:Uint8Array){
  const b=Buffer.from(encoded,'base64'), hits:Seen[]=[]
  if(b.length<4||(b.length-4)%RECORD!==0)return {size:0,hits}
  for(let at=4;at<b.length;at+=RECORD){
    // Most postings miss. Skip the 48-bit read and Map lookup only when the
    // final two bytes cannot match. A suffix hit still needs the full key.
    if(suffixes&&!suffixes[(b[at+4]<<8)|b[at+5]])continue
    const term=b.readUIntBE(at,6)
    if(query.has(term))hits.push({term,count:b.readUInt16BE(at+6),line:b.readUInt16BE(at+8)})
  }
  return {size:b.readUInt32BE(),hits}
}
function termSuffixes(query:Map<number,string>){
  const suffixes=new Uint8Array(65536)
  for(const id of query.keys())suffixes[id&0xffff]=1
  return suffixes
}
function strongest(terms:{token:string;points:number;line:number}[]){
  const out:string[]=[]
  const lines:number[]=[]
  for(const {token,line:n} of terms.sort((a,b)=>b.points-a.points||b.token.length-a.token.length)){
    if(out.some(v=>v.includes(token)||token.includes(v)))continue
    lines.push(n)
    out.push(token)
    if(out.length>=4)break
  }
  return {lines,terms:out}
}

// Explicit searches can include common labels such as “提交”. Require every
// indexed fragment of each missing word, without applying recommendation
// frequency cutoffs. Only show a real matching token and its own line.
export function manualContent(words:string[]){
  const query=new Map<number,string>()
  const groups=new Map<string,number[]>()
  for(const word of words){
    if(sensitive.test(word))continue
    const ids=[...new Set(tokens(word))].map(token=>{
      const id=signature(token)
      query.set(id,token)
      return id
    })
    if(ids.length)groups.set(word,ids)
  }
  const suffixes=termSuffixes(query)
  return (row:Entry,missing:string[]):TextHit|undefined=>{
    if(!row.signals?.terms||row.state!=='ready'||missing.some(word=>!groups.has(word)))return
    const hits=scanTerms(row.signals.terms,query,suffixes).hits
    const seen=new Map(hits.map(hit=>[hit.term,hit]))
    const evidence=[]
    let weight=0
    for(const word of missing){
      for(const id of groups.get(word)!){
        const hit=seen.get(id)
        if(!hit)return
        const token=query.get(id)!
        weight=Math.max(weight,hit.count)
        evidence.push({token,line:hit.line,points:token.length})
      }
    }
    return {file:row.file,weight,...strongest(evidence)}
  }
}
// BM25 is evaluated by type so a short page and a large class do not
// suppress one another. The UI only receives words already in the query.
export function contentHits(repo:Entry[],term:string){
  const out=new Map<string,TextHit>()
  if(!repo.length)return out
  const query=vocabulary(term)
  if(!query.size)return out
  const suffixes=termSuffixes(query)
  for(const ext of ['.csp','.js','.cls']){
    const hitsByDoc=new Map<Entry,{size:number;hits:Seen[]}>()
    const df=new Map<number,number>()
    let n=0,length=0
    for(const row of repo){
      if(!row.signals?.terms||!row.file.toLowerCase().endsWith(ext)||row.state!=='ready')continue
      const d=scanTerms(row.signals.terms,query,suffixes)
      n++;length+=d.size
      if(!d.hits.length)continue
      hitsByDoc.set(row,d)
      for(const h of d.hits)df.set(h.term,(df.get(h.term)||0)+1)
    }
    if(!length)continue
    for(const [row,{size,hits}] of hitsByDoc){
      const evidence=[]
      const denom=1.2*(.45+.55*size*n/length)
      let weight=0
      for(const {term,count,line} of hits){
        const freq=df.get(term)!
        if(n>=12&&freq>n*.30)continue
        const idf=Math.log(1+(n-freq+.5)/(freq+.5))
        const token=query.get(term)!
        const importance=query.size>12&&boilerplate.has(token) ? .15 : 1
        const points=idf*2.2*count/(count+denom)*importance
        weight+=points
        evidence.push({token,points,line})
      }
      if(weight>0){
        // A contiguous phrase in the request may name two fields that are far
        // apart in a form. Count separate rare labels once, not all their n-grams.
        const labels=new Set(hits.filter(h=>df.get(h.term)!<=Math.max(2,n*.10))
          .map(h=>query.get(h.term)!).filter(t=>/^[\u3400-\u9fff]{2,4}$/.test(t)&&!boilerplate.has(t)))
        const contained=new Set<string>()
        for(const word of labels)for(const part of tokens(word))if(part!==word)contained.add(part)
        const fragments=[...labels].filter(t=>!contained.has(t)).slice(0,40)
        const pair=fragments.some(a=>fragments.some(b=>a!==b&&term.includes(a+b)))
        if(query.size>12){
          // Isolated fragments and implementation terms cannot stand in for a
          // coherent request. Account for diversity as well as term frequency.
          const diversity=Math.min(5,fragments.length)
          weight*=.66+.085*diversity+(pair ? .42 : 0)
        }
        out.set(row.id,{file:row.file,weight,...strongest(evidence)})
      }
    }
  }
  return out
}

// Split on routine request wording *before* generating n-grams. Otherwise
// one phrase like “用户需要” counts as three apparently independent signals.
// Keep negative scope checks against the original text, including “无需修改”.
const separators=new RegExp([...boilerplate,'格式','实现','希望','环境','优化','完善'].join('|'),'g')
function practiceWords(term:string){
  const stable=key(term), words=vocabulary(term.replace(separators,' '))
  for(const [id,w] of words)if(w.length<3||w==='工作站'||excluded(stable,key(w)||w))words.delete(id)
  return words
}
export function practiceTokens(term:string){
  const signals=new Map<string,{freq:number;line:number}>()
  for(const w of practiceWords(term).values())signals.set(w,{freq:1,line:0})
  return packet(signals,signals.size)
}
export function priorMatches(prior:Practice[],term:string,ignore=''):PriorHit[]{
  if(!prior.length)return []
  const seen=new Set<string>(), words=practiceWords(term)
  if(!words.size)return []
  return prior.filter(p=>p.caseId!==ignore&&safeFile(p.file)).map(p=>{
    const {size,hits}=scanTerms(p.tokens,words)
    // Sørensen–Dice over distinct, hashed business terms. Require more than
    // one four-character fragment unless the entire short query matches.
    const full=hits.length===words.size
    const explicit=full&&hits.some(h=>/\.(?:cls|csp|js)$/i.test(words.get(h.term)!))
    const enough=hits.length>=4||full&&hits.length>=3
    return {p,score:explicit?1:enough?2*hits.length/(size+words.size):0}
  }).filter(x=>x.score>=.15).sort((a,b)=>b.score-a.score||b.p.at.localeCompare(a.p.at))
    .filter(({p})=>{const k=fold(p.file);if(seen.has(k))return false;seen.add(k);return true})
    .slice(0,8).map(({p})=>({number:p.number,at:p.at,file:p.file}))
}
