import { randomUUID } from 'node:crypto'
import { integer } from './case-context'
import type { Params } from './intake'
import { ownerOf, type PrepRun } from './prepare-core'
import { PASTE_MAX_BYTES, PASTE_PART_BYTES } from './prepare-types'
import { digest, field } from './profile'

function binding(run: PrepRun, p: Params) {
  return digest(JSON.stringify([ownerOf(run.c), run.c.handle, run.c.material, run.data.revision,
    field(p.file, '源码文件名', 360)]))
}

// Per Worker, in memory only. A token permits appending bytes, never reading
// them or choosing the destination. Only preparePaste can stage a complete file.
export function pasteUploads() {
  type Upload = { binding: string; data: Buffer; next: number; timer: NodeJS.Timeout }
  const pending = new Map<string, Upload>()
  function cancel(upload: string) {
    const slot = pending.get(upload)
    if (slot) {
      clearTimeout(slot.timer)
      pending.delete(upload)
    }
    return { cancelled: !!slot }
  }
  function get(p: Params) {
    const upload = field(p.upload, '粘贴标识', 36, true)
    const slot = pending.get(upload)
    if (!slot) throw Error('粘贴已中断或过期，请重新加入源码清单。')
    return { upload, slot }
  }
  return {
    begin(run: PrepRun, p: Params) {
      const bytes = integer(p.bytes, '源码大小', 1)
      if (bytes > PASTE_MAX_BYTES) throw Error('单个源码不能超过 16 MiB。')
      const total = [...pending.values()].reduce((sum, slot) => sum + slot.data.length, bytes)
      if (pending.size >= 4 || total > 2 * PASTE_MAX_BYTES)
        throw Error('当前正在传送的源码过多，请稍后再试。')
      const upload = randomUUID()
      pending.set(upload, { binding: binding(run, p), data: Buffer.alloc(bytes), next: 0,
        timer: setTimeout(() => cancel(upload), 90_000).unref() })
      return { upload }
    },
    part(p: Params) {
      const { upload, slot } = get(p)
      const count = Math.min(PASTE_PART_BYTES, slot.data.length - slot.next)
      const data = p.data
      if (count > 0 && p.offset === slot.next && typeof data === 'string' && data.length === Math.ceil(count / 3) * 4) {
        const part = Buffer.from(data, 'base64')
        if (part.length === count && part.toString('base64') === data) {
          part.copy(slot.data, slot.next)
          slot.next += count
          slot.timer.refresh()
          return { next: slot.next }
        }
      }
      cancel(upload)
      throw Error('源码分段顺序或内容有误，请重新加入源码清单。')
    },
    finish(run: PrepRun, p: Params) {
      const { upload, slot } = get(p)
      cancel(upload)
      if (p.text !== undefined || slot.next !== slot.data.length || slot.binding !== binding(run, p))
        throw Error('源码未收齐或单据信息已变化，请重新核对后加入清单。')
      // Decode once after assembly. A multibyte character can span two parts.
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slot.data) }
      catch { throw Error('粘贴内容不是完整的 UTF-8 源码。') }
    },
    cancel: (p: Params) => cancel(field(p.upload, '粘贴标识', 36, true)),
  }
}
