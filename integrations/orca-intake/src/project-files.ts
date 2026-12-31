import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { exists, pathKey } from './archive-disk.ts'

export const limit = 2 * 1024 * 1024
export const tooLarge = () => Error('项目说明文件过大，请先在项目中整理后重试。')
export const conflict = () => Error('项目材料已被修改或文件位置异常，请刷新后核对。未覆盖已有文件。')
export function regular(file: string, max = limit) {
  const st = exists(file)
  if (!st) return
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 ||
      pathKey(realpathSync.native(file)) !== pathKey(file)) throw conflict()
  if (st.size > max) throw tooLarge()
  return readFileSync(file)
}
export function utf8(data: Buffer) {
  const text = data.toString('utf8')
  if (!Buffer.from(text).equals(data) || text.includes('\0')) throw conflict()
  return text
}

export function replaceText(file: string, previous: Buffer, value: string | Buffer, max = limit) {
  const data = Buffer.from(value)
  if (previous.equals(data)) return
  if (data.length > max) throw tooLarge()
  const temp = path.join(path.dirname(file), '.intake-' + randomUUID() + '.tmp')
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true })
  try {
    if (!regular(file,max)?.equals(previous)) throw conflict()
    renameSync(temp, file)
  } finally {
    try { unlinkSync(temp) } catch { /* already renamed */ }
  }
}
