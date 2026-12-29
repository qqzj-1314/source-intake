import {posix} from 'node:path'
import {fold,safeFile} from './locator-graph.ts'
import type {Entry,Clue,Dep,Trace} from './directory-types'

export function similarity(a:string,b:string){
  const base=(s:string)=>fold(posix.parse(s).name).replace(/[^a-z0-9\u3400-\u9fff]/g,'')
  const left=base(a),right=base(b)
  if(!left||!right)return 0
  if(right.length>=4&&left.endsWith(right))return 1
  // Longest common subsequence after removing punctuation and extension.
  const counts=new Uint16Array(right.length+1)
  for(const c of left){
    let previous=0
    for(let j=1;j<=right.length;j++){
      const old=counts[j]
      counts[j]=c===right[j-1]?previous+1:Math.max(counts[j],counts[j-1])
      previous=old
    }
  }
  return 2*counts[right.length]/(left.length+right.length)
}
export function shortlist(root:string,deps:Dep[]){
  const best=(items:Dep[],minimum:number)=>items.map(d=>({file:d.file,score:similarity(root,d.file)}))
    .filter(x=>x.score>=minimum).sort((a,b)=>b.score-a.score||a.file.localeCompare(b.file))[0]?.file
  const script=best(deps.filter(d=>d.depth===1&&/\.js$/i.test(d.file)),.45)
  const cls=best(deps.filter(d=>(d.from===root||d.from===script)&&/\.cls$/i.test(d.file)),.62)
  return [script,cls].filter((x):x is string=>!!x)
}
type Reverse={from:string;line:number}
export function trailIndex(repo:Entry[],byFile:Map<string,Entry[]>){
  const reverse=new Map<string,Reverse[]>()
  const known=new Set<string>()
  for(const s of repo){
    if(!s.file||s.state!=='ready')continue
    for(const ref of s.signals?.traces||[]){
      if(ref.kind!=='navigation'||!safeFile(ref.file))continue
      const k=fold(ref.file)
      if(byFile.get(k)?.length!==1)continue
      known.add(k)
      const refs=reverse.get(k)||[]
      if(refs.length<10)refs.push({from:s.file,line:ref.line})
      reverse.set(k,refs)
    }
  }
  function clues(root:Entry,deps:Dep[],recommended:string[]){
    const result:Clue[]=[],seen=new Set<string>()
    const add=(item:Clue)=>{
      const id=fold([item.kind,item.file,item.from,item.method].join('|'))
      if(seen.has(id)||!Number.isInteger(item.line)||item.line<1)return
      seen.add(id)
      result.push(item)
    }
    const source=[root,...deps.filter(x=>x.depth===1).map(d=>byFile.get(fold(d.file))![0])]
    for(const src of source){
      const traces=src.signals?.traces||[]
      const from=src.file
      const observed=new Set<string>()
      const trace=(t:Trace)=>{
        if(t.kind==='configuration'){
          if(['ChartBook','data-url','EMCGrpNode'].includes(t.file))add({...t,from,kind:'configuration'})
          return
        }
        if(!safeFile(t.file))return
        const k=fold(t.file)
        if(t.kind==='method'&&!src.refs?.some(link=>fold(link.file)===k))return
        const records=byFile.get(k)
        const kind=!records?.length?'missing':records.length>1?'ambiguous':t.kind==='navigation'?'navigation':'call'
        observed.add(k)
        add({from,file:records?.length===1?records[0].file:t.file,line:t.line,kind,
          ...(t.method&&/^[\w]{1,100}$/.test(t.method)?{method:t.method}:{})})
      }
      for(const t of traces)trace(t)
      for(const t of src.refs||[]){
        if(observed.has(fold(t.file))||!safeFile(t.file))continue
        // Web links in external JS resolve in the host document's context.
        // Remain a clue, never reinterpret such a path as a trusted dependency.
        if(/\.js$/i.test(from)&&/\.csp$/i.test(t.file)&&!byFile.has(fold(t.file))){
          const web='csp/'+posix.basename(t.file)
          if(byFile.get(fold(web))?.length===1)trace({...t,file:web,kind:'navigation'})
          continue
        }
        const count=byFile.get(fold(t.file))?.length||0
        if((!count||count>1)&&/\.(?:csp|cls|js)$/i.test(t.file))
          add({...t,from,kind:count?'ambiguous':'missing'})
      }
    }
    for(const r of reverse.get(fold(root.file))||[])add({...r,file:root.file,kind:'reverse'})
    const importance=(x:Clue)=>x.kind==='missing'&&x.method?0:x.kind==='navigation'||x.kind==='reverse'?1:
      x.kind==='configuration'||x.kind==='ambiguous'?2:x.kind==='missing'&&/\.cls$/i.test(x.file)?3:x.kind==='call'?4:5
    // Common libraries can contain hundreds of calls. Reserve the first
    // positions for the entry and its most likely script before truncating.
    const priority=(x:Clue)=>{
      const local=x.from===root.file||recommended.includes(x.from)
      if(x.kind==='reverse'||x.kind==='configuration')return 1
      return importance(x)+(local?0:/\.js$/i.test(x.from)?6:12)
    }
    return result.sort((a,b)=>priority(a)-priority(b))
  }
  return {clues,known}
}
