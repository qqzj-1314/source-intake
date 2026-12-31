import type {PrepRun} from './prepare-core'
import {hasReceipt,invalidated,openable} from './prepare-core'
import type {Job} from './prepare-store'
import {inspectFiles,lineage,invalidResult,sameName} from './prepare-files'
import type {Applied,StageFile} from './prepare-types'

function validateItems(job:Job,root:string,operation:string,items:StageFile[]){
  if(root!==job.root||operation!==job.id||items.length!==job.files.length||
    job.files.some(f=>!items.some(i=>i.file===f.file&&i.sha256===f.sha256)))throw invalidResult()
}
async function acceptReceipt(run:PrepRun,job:Job,receipt:Applied){
  validateItems(job,receipt.root,receipt.operation,receipt.items)
  job.receipt=receipt
  if(receipt.status!=='applied'){
    job.state='blocked'
    job.message=receipt.issue||'本次导入未能完整核验。已有文件未作覆盖，请先比对版本。'
    await run.save('blocked',job)
    return
  }
  if(job.kind==='local'&&run.data.material===job.material&&run.data.candidates){
    run.data.candidates=run.data.candidates.filter(file=>!receipt.items.some(i=>
      (i.state==='written'||i.state==='identical')&&sameName(i.file,file)))
  }
  job.state='imported'
  job.message='已保存原件与工作副本，待打开工作区。'
  await run.save('imported',job)
  run.checkpoint('afterImport',job)
  await openBatch(run,job)
}
export async function openBatch(run:PrepRun,job:Job,requested?:string){
  if(!openable(job,run.c))
    throw Error('本批工作副本尚未核验或档案已变化。')
  await run.guard(job,false)
  const chain=lineage(run.data,job)
  const items=chain.filter(hasReceipt).flatMap(b=>b.receipt!.items)
  const item=items.find(x=>x.file===(requested||chain[0].entry))??(!requested?items[0]:undefined)
  if(!item?.target||!['written','identical'].includes(item.state))throw Error('当前文件不属于已核验的工作副本。')
  job.state='opening'
  job.message='已完成导入，正在打开正确的工作区。'
  await run.save('opening',job)
  run.checkpoint('beforeOpen',job)
  try{
    await run.deps.open(job.root,item.target)
  }catch{
    job.state='imported'
    job.message='导入已完成，工作区未打开。请重试打开，无需再次取码或导入。'
    await run.save('open-failed',job)
    return
  }
  job.state='opened'
  const todo=job.missing.length+job.discovered.length+job.unresolved.length
  job.message=(job.kind==='local'?'本地副本':'只读取回的工作副本')+'已打开。'+
    (todo?'仍有缺件或待确认引用，请核对清单。':'原始字节已保留。')+
    (job.ack==='unknown'?' 清理回执仍待核对。':'')
  job.ended=Date.now()
  await run.save('opened',job)
}

export async function importBatch(run:PrepRun,job:Job){
  const importer=run.deps.importer
  if(job.state==='applying'){
    await run.guard(job,false)
    if(!job.prepared)throw invalidResult()
    const receipt=await importer.reconcile(job.prepared)
    if(!receipt){
      job.state='blocked'
      job.message='导入中断，找不到完整的本批回执。请人工核对工作区与原件，未再次写入。'
      await run.save('reconcile-blocked',job)
      return
    }
    return acceptReceipt(run,job,receipt)
  }
  if(job.state!=='staged'||job.receipt)throw Error('当前批次不能再次导入。')
  const plan=await run.guard(job)
  await inspectFiles(run.store,run.data,job,plan)
  if(!job.files.length){
    job.state='blocked'
    job.message='原任务未返回所需文件，可核实后只补缺项。'
    await run.save('empty',job)
    return
  }
  const raw=await run.store.raw(job.files)
  let preview
  try{preview=await importer.preview(job.root,job.id,raw)}
  catch{
    job.state='blocked'
    job.message='本次导入计划无法核实。请检查编码、权限、路径与可能的同名冲突，未改动工作副本。'
    await run.save('preview-failed',job)
    return
  }
  validateItems(job,preview.root,preview.operation,preview.items)
  job.prepared=preview
  if(job.files.some(f=>f.state==='unknown')||preview.items.some(i=>!['ready','identical'].includes(i.state))){
    job.state='blocked'
    job.message='有未知编码、路径冲突或本地修改。已保留原始字节，不覆盖工作区。'
    await run.save('conflict',job)
    return
  }
  job.state='applying'
  job.message='已登记导入计划。中断后只根据原始回执核对。'
  await run.save('applying',job)
  run.checkpoint('beforeApply',job)
  let result:Applied
  try{
    result=await importer.apply(preview,async()=>{await run.guard(job)})
  }catch{
    job.message='导入被打断或文件有变动，请核对本批回执。不会自动再次写入。'
    await run.save('apply-interrupted',job)
    return
  }
  run.checkpoint('afterApply',job)
  await acceptReceipt(run,job,result)
}

export async function revertBatch(run:PrepRun,job:Job){
  if(!job.receipt||!openable(job,run.c)||invalidated(job,run.data))throw Error('仅能撤销当前档案中没有后续依赖的已导入批次。')
  await run.guard(job,false)
  job.state='reverting'
  job.message='正在核实本批新增且没有后续改动的文件。'
  await run.save('reverting',job)
  let receipt:Applied
  try{
    receipt=await run.deps.importer.revert(job.receipt,async()=>{await run.guard(job,false)})
  }catch{
    job.state='blocked'
    job.message='原件、工作区或内容已变化，请人工决定如何保留本地修改。撤销已停止。'
    await run.save('revert-blocked',job)
    return
  }
  validateItems(job,receipt.root,receipt.operation,receipt.items)
  if(receipt.status==='reverted'){
    job.receipt=receipt
    job.state='reverted'
    job.message='已撤销本批导入。原件和来源记录仍可查看。'
  }else{
    job.state='blocked'
    job.message=receipt.issue||'文件有后续修改或凭据不完整，撤销已停止，请人工决定。'
    if(receipt.status==='partial')job.receipt=receipt
  }
  await run.save(job.state,job)
}
