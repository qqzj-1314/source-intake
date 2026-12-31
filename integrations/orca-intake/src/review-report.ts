import type { Conclusion, SpecVersion } from './review-types'
const labels:Record<Conclusion,string>={configuration:'配置可满足',collaboration:'跨产品协同',partial:'部分满足',development:'需开发',pending:'待确认'}
const literal=(s:string)=>s.replace(/[\r\n\t]+/g,' ').replace(/[\\<>[\]_*`#|!]/g,char=>'\\'+char)
const bullets=(s:string[])=>s.map(x=>'- '+literal(x))
export function formatSpecification(v:SpecVersion,current:boolean){
  const d=v.draft,a=v.assessment
  const out=['# 需求核对 · 第 '+v.revision+' 版',
    '',current?'当前保存版本':'历史或已失效的版本，仅供对照。','',
    [d.hospital,d.campus,d.version].filter(Boolean).map(literal).join(' / '),'',
    '保存于 '+v.at,'','**'+labels[a.conclusion]+'**','',
    '## 范围','',...bullets(['本次包括 '+d.scope,'本次排除 '+(d.excluded||'未明确'),'保持不变 '+(d.preserve||'未明确')]),
    '',d.handling?'## 处理方式与依据':'## 验收项与依据','']
  if(d.handling){
    const h=d.handling
    out.push(...bullets(['处理方式 '+labels[h.route], ...a.lines.flatMap(line=>line.sources)]),'')
  }
  for(const clause of d.clauses){
    const line=a.lines.find(x=>x.id===clause.id)
    out.push('### '+literal(clause.id)+' · '+labels[line?.result||'pending'],'',
      ...bullets(['要求 '+clause.requirement,'验收 '+clause.acceptance,'依据 '+(clause.basis||'待核实'),
        '责任人 '+(clause.owner||'待明确'),...(clause.reference?['知识条目 '+clause.reference.key+' / '+clause.reference.revision]:[]),
        ...line?.sources||[],...line?.issues||[]]),'')
  }
  function section(heading:string,rows:string[]){
    if(rows.length)out.push('## '+heading,'',...bullets(rows),'')
  }
  section('配置与回退',a.checklist)
  section('协同前置条件',a.coordination)
  if(d.handling) {
    if(a.development.length)section('允许定位源码的范围',[d.scope])
  }else section('允许定位源码的验收项',a.development)
  section('仍须确认',a.issues)
  section('本版变化',a.changes)
  section('需重新验证',a.recheck)
  section('确认记录',['确认人 '+(d.confirmedBy||'未登记'),'原因 '+(d.reason||'未登记')])
  section('归档摘要',['材料 '+v.material,'知识 '+v.knowledge,'规格 '+v.digest])
  return out.join('\n')
}
