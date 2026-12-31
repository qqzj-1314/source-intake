import {posix} from 'node:path'
import {fold,key} from './locator-graph.ts'
import {teamPages,teamReports} from './directory-map.ts'
import type {Batch,Entry} from './directory-types'

export const teamOrigin='159源码-Git'
export const teamVersion=1
export const reportDir='file-center/report-files/newpro/DHCCReport/reportFiles/'
const support=/^src\/(?:frontend|backend)\/(?:emnur|emdoc|emcom|emph|cons|mdt|pdss|preadt|ckb)\//
const extras=new Set([
  'web.DHCEMPatCheckLev.cls','web.DHCEMBloodLine.cls','web.DHCEMNurExe.cls',
  'web.DHCEMPatGreenRec.cls','web.DHCEMCScoreTabMain.cls','web.DHCEMCScore.cls',
  'web.DHCEMConsult.cls','web.DHCEMConsultQuery.cls','web.DHCEMConsultStatistic.cls',
  'User.DHCEmConsult.cls','web.DHCEMDocMainOutPat.cls',
  'scripts/dhcnewpro/dhcem/print.exec.hisui.js','scripts/dhcnewpro/dhcem/nurmain.hisui.js',
  'scripts/dhcnewpro/dhcemc/patchecklev.js','scripts/dhcnewpro/dhcemc/strokeemwithinhosp.js'
].map(fold))
const reportAliases=new Map([
  ['DHCEM_LevelNum.raq','各级患者比例'],['DHCEM_PatCheckLevReturnOfAdm.raq','非计划重返抢救室率'],
  ['急诊抢救室人数与死亡例数.raq','急诊抢救室患者死亡率'],['急诊住科院.raq','急诊留观患者统计'],
  ['急诊急性心肌梗死患者门球时间.rpx','急性心肌梗死(STEMI) 患者平均门球时间'],
  ['急诊急性心肌梗死患者门药时间.rpx','急性心肌梗死(STEMI) 患者平均门药时间']
])

function result(batch:Batch,rows:Entry[],reserved?:string[]):Batch{
  const pages=rows.filter(r=>/\.csp$/i.test(r.file))
  const direct=pages.filter(r=>r.team?.ids.length)
  const indexed=rows.filter(r=>r.signals)
  return {kind:batch.kind,origin:batch.origin,rows,stats:{
    teamVersion,rows:rows.length,pages:pages.length,distinct:new Set(pages.map(r=>fold(r.file))).size,
    filtered:batch.rows.length-rows.length,skipped:batch.stats.skipped,undecoded:0,utf16:0,
    disabled:0,unresolved:0,reports:rows.filter(r=>r.report).length,
    ...(batch.kind==='source'?{indexed:indexed.length,indexedPages:pages.filter(r=>r.signals).length,
      limited:indexed.filter(r=>r.signals?.limited).length,entries:direct.length,
      menuRows:direct.reduce((n,r)=>n+r.team!.ids.length,0)}:{reserved})
  }}
}

// Both the portable map and a local scan must withhold IDs for mismatched extensions.
export function mapReports(targets:Set<string>){
  const reports=[]
  for(const [template,route] of teamReports){
    const name=targets.has(template)?template:template.replace(/\.raq$/,'.rpx')
    if(!targets.has(name))continue
    const terms=reportAliases.get(template)
    const team={...route,ids:name===template?route.ids:[],terms:terms?[terms]:[]}
    reports.push({name,team,warning:name===template?'':'菜单要求 '+template+'，扩展名不同，仅作参考'})
  }
  return reports
}

// The hand-reviewed path is the only way a CSP can enter this catalog.
// A reference can add a dependency but can never nominate a new menu/page.
export function teamSource(batch:Batch):Batch{
  const files=new Map<string,Entry[]>()
  const rows:Entry[]=[]
  const selected=new Set<string>()
  const targets=new Set<string>()
  for(const r of batch.rows){
    if(r.kind!=='source')throw Error('本组索引包含无效记录。')
    if(r.file&&r.state==='ready'){
      const name=fold(r.file)
      files.set(name,[...files.get(name)||[],r])
    }
    if(r.report&&r.path===reportDir+r.report)targets.add(r.report)
  }
  for(const r of batch.rows){
    const route=teamPages.get(r.path)
    if(route&&r.path.endsWith('/'+r.file)&&r.state==='ready'&&files.get(fold(r.file))?.length===1){
      rows.push({...r,team:route})
      selected.add(fold(r.file))
    }
  }
  if(!rows.some(r=>r.team?.ids.length))throw Error('未找到已核对的本组入口，请检查 159 源码根目录。原目录未变。')
  const add=(file:string)=>{
    const name=fold(file)
    if(selected.has(name)||!(/\.(?:css|js|cls)$/i.test(name)))return
    const candidates=files.get(name)
    if(candidates?.length!==1)return
    const row=candidates[0]
    if(!support.test(row.path)||/\/(?:node_modules|plugins?|vendor|thirdparty)\/|(?:\.min|\.bak|_backup)\./i.test(row.path))return
    selected.add(name)
    rows.push(row)
  }
  for(const file of extras)add(file)
  // Same two levels as the detail/selection view. No links outside the repository.
  let start=0
  for(let depth=0;depth<2;depth++){
    const end=rows.length
    for(let i=start;i<end;i++)for(const ref of rows[i].refs||[])add(ref.file)
    start=end
  }
  for(const {name,team,warning} of mapReports(targets)){
    const row=batch.rows.find(r=>r.report===name&&r.path===reportDir+name)
    if(!row)continue
    rows.push({...row,team,flags:warning?[...row.flags,warning]:row.flags})
  }
  return result(batch,rows)
}

// A hospital export may reuse a numeric ID, rename a caption or install a
// different version. Require the actual route and reviewed business name.
export function teamMenus(batch:Batch,repo:Entry[]):Batch{
  const allowed=new Map(repo.filter(r=>r.team?.ids.length).map(r=>[fold(r.file||r.report),r]))
  const pages=new Set(repo.filter(r=>r.team&&/\.csp$/i.test(r.file)).map(r=>posix.basename(fold(r.file))))
  const reserved=new Set<string>()
  const rows=batch.rows.filter(r=>{
    if(r.kind!=='menu')return false
    const file=fold(r.file)
    const name=posix.basename(file)
    const source=allowed.get(r.report?fold(r.report):'csp/'+name)
    // An unlisted or disabled hospital route must not become an independent subpage.
    if(!r.report&&pages.has(name))reserved.add(name)
    if(!source?.team)return false
    if(r.state==='disabled'||r.state==='broken'||/测试|（旧）|\(旧\)/.test(r.path))return false
    if(r.report){
      if(r.state!=='report'||!/^dhccpmrunqianreport(?:group)?\.csp$/.test(name))return false
    }else if((r.state!=='ready'&&r.state!=='dynamic')||file!==name&&file!=='csp/'+name)return false
    const {caption,terms}=source.team
    return [caption,...terms].some(alias=>key(alias)===key(r.name))
  })
  return result(batch,rows,[...reserved])
}
