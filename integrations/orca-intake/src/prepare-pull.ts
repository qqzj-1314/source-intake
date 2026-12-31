import {digest,field} from './profile'
import {activeTask,ownerOf,rootOf,siteHash,type PrepRun} from './prepare-core'
import {acceptSources,invalidResult,sameName} from './prepare-files'
import {sourceName} from './locator-source'
import {siteSnapshot} from './gateway-target'
import {pullPath} from './pull-path'
import type {Params} from './intake'
import type {PendingPull} from './prepare-store'
import type {GatewaySite,RemoteResult,RemoteStatus} from './prepare-types'

function reader(run:PrepRun) {
  if (!run.deps.pullReader) throw Error('当前插件未配置医院拉取。')
  return run.deps.pullReader
}

async function site(run:PrepRun):Promise<GatewaySite> {
  const {c}=run
  const {site}=await run.source()
  // Scope the choice to this account, ticket and version of the material.
  // None of these identifiers are part of the request to the hospital.
  const version=digest(JSON.stringify([ownerOf(c),c.material,site.version]))
  return siteSnapshot({hospital:c.info.hospital,campus:site.campus,version,root:rootOf(c),baseDir:c.identity.profile.baseDir})
}
function guardFor(run:PrepRun,expected:GatewaySite) {
  return async()=>{
    await run.refresh()
    if (run.data.material!==run.c.material || siteHash(await site(run))!==siteHash(expected))
      throw Error('本单归属或材料有变化，请重新核对。')
  }
}

export async function listPullTargets(run:PrepRun) {
  const {targets,unavailable}=await reader(run).list(await site(run),run.signal)
  await run.refresh()
  run.pullTargets=targets
  if (unavailable) run.message=targets.length?'部分配对暂时无法核实，可刷新医院。':'无法核实已绑定医院，请检查中转连接和本机配对。'
  else if (!targets.length) run.message='未找到可用的医院配对。请在云端收件或团队收件中配对后刷新。'
}

function paths(files:unknown,prefix:string) {
  if (!Array.isArray(files) || !files.length || files.length>40) throw Error('每次请选择 1 至 40 个源码文件。')
  const names=files.map(file=>sourceName(pullPath(sourceName(file,'request'),prefix),'request'))
  if (new Set(names.map(name=>name.normalize('NFKC').toLowerCase())).size!==names.length)
    throw Error('多个文件对应同一院端路径，请核对清单。')
  return names
}

export async function pullSources(run:PrepRun,p:Params) {
  const {data}=run
  if (data.pull) throw Error('本单还有待收取的任务，请继续收取。')
  if (data.jobs.some(j=>activeTask(j)||j.ack==='unknown'||['opening','applying','reverting'].includes(j.state)))
    throw Error('本单另有未核实的原任务或写入操作，请先恢复。')
  const prefix=field(p.prefix,'Web 前缀',360)
  const names=paths(p.files,prefix)
  const files=[...p.files as string[]]
  if (files.some(f=>data.local.some(i=>sameName(f,i.file))))
    throw Error('源码清单已有同名文件，请先核对，确需重取时移除原选择。')
  if (data.local.length+files.length>40) throw Error('加入后将超过 40 个文件，请先分批导入。')
  const targetId=field(p.targetId,'已绑定医院',64,true)
  const pull=reader(run)
  const current=await site(run)
  const {binding,label}=await pull.select(current,targetId,run.signal)
  const guard=guardFor(run,current)
  try {
    await pull.submit(binding,names,async context=>{
      await guard()
      if (data.pull || JSON.stringify(context.patterns)!==JSON.stringify(names)) throw invalidResult()
      // Commit before PUT. A lost response must never cause a second request.
      data.pull={context,files,prefix,binding,label}
      try { await run.save('pull-before-put') }
      catch(e) { delete data.pull; throw e }
    },guard,run.signal)
  } catch(e) {
    if (!data.pull) throw e
    run.message='已保存任务号，提交回执暂未核实。请继续收取原任务。'
    return
  }
  const pending=data.pull as PendingPull|undefined
  if (!pending) throw invalidResult()
  await resumePull(run,pending.context.taskId)
}

async function persist(run:PrepRun,task:PendingPull,result:RemoteResult) {
  const {context,files,prefix,label}=task
  const names=paths(files,prefix)
  if (task.saved || JSON.stringify(names)!==JSON.stringify(context.patterns) ||
      result.files.length!==(result.ok?names.length:0)) throw invalidResult()
  // Match the verified wire keys exactly, including directory and case.
  // Restore the original pending paths, not the site's Web prefix, for import.
  const raw=result.ok?files.map((file,i)=>{
    const source=result.files.find(item=>item.file===names[i])
    if (!source) throw invalidResult()
    return {...source,file,origin:['院端',label,names[i],'任务 '+context.taskId.slice(-8)].join(' · ')}
  }):[]
  const previous=run.data.local
  const added=acceptSources(files,raw).files.filter(meta=>!previous.some(i=>sameName(i.file,meta.file)&&i.sha256===meta.sha256))
  const merged=[...previous,...added]
  if (merged.length>40 || merged.reduce((n,f)=>n+f.bytes,0)>16*1024*1024)
    throw Object.assign(Error('合并后超过 40 个文件或 16 MiB。'),{code:'PULL_FULL'})
  run.data.local=merged
  task.saved=result.ok?'已拉取 '+raw.length+' 个文件，新加入源码清单 '+added.length+' 个。':
    '院端未返回源码，请核对 Web 前缀、文件名、类名和设备授权，可分开拉取。'
  try { await run.save('pull-verified-before-ack',undefined,raw) }
  catch(e) { run.data.local=previous; delete task.saved; throw e }
}

export async function resumePull(run:PrepRun,id:unknown) {
  const task=run.data.pull
  if (!task || id!==task.context.taskId) throw Error('没有此单据下的原任务，请刷新。')
  const {binding,context}=task
  const guard=guardFor(run,binding.site)
  let status:RemoteStatus
  try {
    status=await reader(run).poll(binding,context,async result=>{
      await guard()
      await persist(run,task,result)
    },!!task.saved,guard,run.signal)
  } catch(e) {
    const code=(e as {code?:string}).code
    if (code==='INVALID_RESULT' && !task.saved) {
      run.message='院端返回的任务、文件清单或摘要不符。已拒绝整批，原清单未变。'
      delete run.data.pull
      await run.save('pull-rejected')
      return
    }
    status='unknown'
    run.message=code==='TARGET_CHANGED'?'配对、设备或本单已变化，请核对原任务。':
      code==='PULL_FULL'?'合并后超过 40 个文件或 16 MiB，请移除部分已选文件再继续收取。':
      '暂时无法核实院端状态。请检查连接后继续收取。'
  }
  if (status==='confirmed' && task.saved) run.message=task.saved
  else if (status==='expired'||status==='failed'||Date.now()>=context.expiresAt*1000)
    run.message=(task.saved||'原任务未取回源码。')+' 任务已结束或超时，未重复提交。'
  else {
    run.message=task.saved?task.saved+' 中转清理回执待核实，请继续收取。':
      run.message||'院端正在处理。稍后点「继续收取」查询原任务。'
    return
  }
  delete run.data.pull
  await run.save('pull-finished')
}
