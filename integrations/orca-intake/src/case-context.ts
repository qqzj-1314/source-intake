import { carryUnchanged, materials, nameKey } from './archive-input'
import { field, digest } from './profile'
import type { Intake, Params } from './intake'
import type { ArchiveRecord,CaseInfo } from './case-types'
import type { CaseHandle } from './review-types'

const expired=()=>Error('档案版本已变化，请重新打开该单并核对材料。')
export function singleLine(value:unknown,label:string,limit=120,required=false){
  const v=field(value,label,limit,required).normalize('NFC')
  if(/[\r\n\t]/.test(v))throw Error(label+'不能换行。')
  return v
}
export function integer(value:unknown,label:string,min=0){
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min)throw Error(label+'无效。')
  return value
}

// A panel submits a short-lived selection or an archive id, never case material,
// source paths, account scopes or the authorization decision.
export async function resolveCase(session:Intake,p:Params){
  const {identity,archive}=await session.state(p.epoch)
  const key=singleLine(p.key,'选择',180,true)
  const archiveId=singleLine(p.archiveId,'档案',128)
  let record:ArchiveRecord|undefined
  let info:CaseInfo
  if(archiveId && key==='archive-'+archiveId){
    record=await archive.get(archiveId)
    if(p.version!==record.version)throw expired()
    info=record.info
  }else{
    const ticket=session.ticket(key,identity)
    if(ticket.existing){
      record=await archive.get(ticket.existing.id)
      if(record.version!==ticket.existing.version || (archiveId&&record.id!==archiveId) ||
         (p.version!==undefined&&p.version!==record.version))throw expired()
    }else if(archiveId||p.version!==undefined)throw expired()
    info=ticket.info
  }
  const hospital=singleLine(p.hospital,'归属医院',160,true)
  if((info.hospital && hospital!==info.hospital) || (record&&hospital!==record.info.hospital))
    throw Error('归属医院不一致，请先核对。')
  const data=materials({...info,hospital},{})
  if(record)carryUnchanged(data,record.info)
  const caseKey=digest(JSON.stringify(['review/1',data.info.source,nameKey(data.info.number),nameKey(hospital)]))
  const handle:CaseHandle={key,epoch:identity.settings.epoch,hospital,archiveId:record?.id,version:record?.version}
  return {identity,archive,record,caseKey,material:data.digest,info:data.info,handle}
}
export type CaseContext=Awaited<ReturnType<typeof resolveCase>>
