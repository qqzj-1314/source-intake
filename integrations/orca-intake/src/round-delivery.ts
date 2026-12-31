import type { DatabaseSync } from 'node:sqlite'
import { sha } from './archive-input.ts'

export type Deliveries = Record<number, 'accepted' | 'queued' | 'unknown'>

// A round can be delivered to several roles. Keep one outcome per archive and
// round, independent of the per-bot chat cursor. Notes stay in the project.
const prefix = (scope: string, archiveId: string) =>
  'round-delivery/v1/' + sha(JSON.stringify([scope, archiveId])) + '/'

export function readDeliveries(db: DatabaseSync, scope: string, archiveId: string): Deliveries {
  const start = prefix(scope, archiveId)
  const deliveries: Deliveries = {}
  for (const {key, value} of db.prepare('SELECT key,value FROM metadata WHERE key GLOB ?').iterate(start + '*')) {
    const round = Number(String(key).slice(start.length))
    if (!Number.isSafeInteger(round) || round < 1 ||
        (value !== 'accepted' && value !== 'queued' && value !== 'unknown'))
      throw Error('本单交办记录异常，请先核对投递结果。')
    deliveries[round] = value
  }
  return deliveries
}

// A later attempt by a different role must never downgrade a confirmed receipt.
export function recordDelivery(db: DatabaseSync, scope: string, archiveId: string, round: number, status: Deliveries[number]) {
  db.prepare(`INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE metadata.value<>excluded.value AND (metadata.value='unknown' OR excluded.value='accepted')`)
    .run(prefix(scope,archiveId) + round, status)
}
