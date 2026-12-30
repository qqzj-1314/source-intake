// Shared by the editor's preview and the worker. A project name is always a
// single human-readable component, never a renderer-supplied filesystem path.
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\s*\.|$)/i
const forbidden = /[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g
const clean = (value: string) => value.normalize('NFC').replace(forbidden, ' ')
  .replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '')
function readable(value: string, limit: number) {
  const text = clean(value)
  const name = Array.from(text).slice(0, limit).join('').replace(/[. ]+$/, '')
  return reserved.test(name) ? '_' + name : name
}
export function hospitalName(value: string) {
  const name = readable(value, 42)
  if (!name) throw Error('请填写有效的医院名称。')
  return name
}
export const suggestedName = (title: string) => readable(title, 64)
export function projectName(value: unknown, title: string) {
  const text = value === undefined ? suggestedName(title) : value
  if (typeof text !== 'string' || !text.trim()) throw Error('请填写项目名称。')
  const name = text.trim().normalize('NFC')
  if (Array.from(name).length > 80) throw Error('项目名称最多 80 个字符，请缩短后再建档。')
  if (name !== clean(name) || reserved.test(name) || /[\ud800-\udfff]/u.test(name)) {
    throw Error('项目名称只能是一个文件夹名，请去掉路径、特殊符号或首尾的点，避开系统保留名。')
  }
  return name
}
export function displayRoot(base: string, hospital: string, project: string) {
  const sep = base.includes('\\') ? '\\' : '/'
  return [base.replace(/[\\/]+$/, ''), hospitalName(hospital), projectName(project, '')].join(sep)
}
