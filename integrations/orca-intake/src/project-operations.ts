import { randomUUID } from 'node:crypto'
import { caseIdentity } from './case-context'
import { digest, field } from './profile'
import { preparationStore } from './prepare-store'
import type { ArchiveRecord } from './case-types'
import type { Params } from './intake'

// Confirmations are short-lived, single use and local to this Worker. Paths
// never cross back from the editor as command parameters.
export function confirmations() {
  const pending = new Map<string, { epoch: string; id: string; version: number; stamp: string; until: number }>()
  return {
    clear: () => pending.clear(),
    issue(epoch: string, record: ArchiveRecord, stamp: string) {
      const now = Date.now()
      for (const [key,value] of pending) if (value.until <= now) pending.delete(key)
      if (pending.size >= 40) pending.delete(pending.keys().next().value!)
      const token = randomUUID()
      pending.set(token,{epoch,id:record.id,version:record.version,stamp,until:now+120_000})
      return token
    },
    take(p: Params) {
      const key = field(p.token,'确认凭据',64,true)
      const approval = pending.get(key)
      pending.delete(key)
      if (!approval || p.confirmed !== true || approval.epoch !== p.epoch || approval.until <= Date.now() ||
          approval.id !== p.archiveId || approval.version !== p.version ||
          Object.keys(p).some(k => !['epoch','token','archiveId','version','confirmed'].includes(k)))
        throw Error('删除未确认或确认已失效，请重新选择要删除的项目。')
      return approval.stamp
    }
  }
}

// Use the same per-case lock as import, undo and remote submission. An
// unfinished task must remain reachable from the old archive until reconciled.
export function changeProject<T>(home:string,scope:string,record:ArchiveRecord,action:()=>Promise<T>) {
  const {caseKey} = caseIdentity(record.info,record)
  const store = preparationStore(home,digest(JSON.stringify([scope,caseKey])))
  return store.exclusive(async()=>{
    const {jobs,pull,material} = await store.read()
    if(pull && material===record.fingerprint && pull.context.expiresAt*1000>Date.now())
      throw Error('请先在「医院拉取」中继续收取本单原任务，再处理项目目录。')
    if(jobs.some(j=>j.ack==='unknown'||['submitting','waiting','uncertain','applying','opening','reverting'].includes(j.state)))
      throw Error('本单仍有取码、导入、撤销或回执待核实。请先核实批次状态，再处理项目目录。')
    return action()
  })
}
