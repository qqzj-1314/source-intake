import { button, checkbox, describe, el, field, fold, hint, input, warning, type Action } from './inbox-dom'
import { pair, sameSite } from './review-ui-fields'
import type { Site } from './review-types'
import type { Menu } from './locator-types'

// Keep the original query bytes and order, including repeated keys and percent escapes.
export function splitEntry(file: string, params: string, prefix = '入口') {
  const at = file.indexOf('?')
  if (at < 0) return { file, params }
  const raw = file.slice(at + 1)
  if (!at || !raw || raw.includes('?') || file.includes('#') || raw !== raw.trim() ||
      (params && raw !== params.replace(/^\?/, ''))) {
    throw Error(prefix + '的地址与参数不明确，请核对后分开填写入口文件和参数。')
  }
  return { file: file.slice(0, at), params: raw }
}

function project(value: unknown, site: Site, line: number): Menu {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('第 ' + line + ' 项应为菜单对象。')
  const source = value as Record<string, unknown>
  const label = '第 ' + line + ' 项'
  const string = (key: string, required = false) => {
    const field = source[key] ?? ''
    if (typeof field !== 'string' || required && !field.trim()) throw Error(label + '的 ' + key + ' 应填写文本。')
    return field.trim()
  }
  const declared = { ...site }
  for (const key of ['hospital', 'campus', 'version'] as const)
    if (Object.hasOwn(source, key)) declared[key] = string(key)
  if (!sameSite(site, declared)) throw Error(label + '与当前医院、院区或版本不同，未导入。')
  const aliases = source.aliases ?? []
  if (!Array.isArray(aliases) || aliases.some(v => typeof v !== 'string')) throw Error(label + '的 aliases 应为文本数组。')
  if (typeof source.enabled !== 'boolean') throw Error(label + '请明确 enabled 是 true 还是 false。')
  // Silent spelling errors in permission or parameters would collapse distinct entries.
  const allowed = new Set(['id', 'name', 'path', 'file', 'params', 'permission', 'script', 'enabled', 'aliases', 'version', 'campus', 'hospital'])
  if (Object.keys(source).some(k => !allowed.has(k))) throw Error(label + '有未知字段，请按示例核对菜单字段。')
  return { hospital: site.hospital, version: site.version, campus: site.campus, id: string('id', true),
    name: string('name', true), path: string('path'), ...splitEntry(string('file', true), string('params'), label),
    permission: string('permission'), script: string('script'), enabled: source.enabled, aliases }
}

type Importer = (menus: Menu[], replace: boolean, feedback: HTMLElement) => void

export function menuEditor(site: Site, importRows: Importer, dirty: Action) {
  const form = fold('登记本院菜单')
  form.dataset.locatorSection = 'menus'
  const one = el('div')
  const many = el('div')
  const bulk = checkbox('批量粘贴 JSON')
  const id = input('菜单 ID')
  const name = input('菜单名称')
  const path = input('菜单路径', '', '例如 门诊 / 统计')
  const file = input('菜单入口文件', '', '例如 pages/Visit.csp')
  const params = input('菜单参数', '', '如 Model=2，未指定留空')
  const permission = input('菜单权限组')
  const aliases = input('菜单别名', '', '多个名称用逗号分隔')
  const enabled = checkbox('此菜单已启用', true)
  const script = input('跳转脚本', '', '仅作为资料，不执行')
  one.append(pair(field('菜单 ID', id), field('菜单名称', name)),
    field('菜单路径', path), field('入口文件', file, '文件与参数分开填写。粘贴带 ? 的地址时会自动拆分。'),
    pair(field('参数', params), field('权限组', permission)),
    field('别名', aliases), field('跳转脚本', script), enabled.line)
  const json = el('textarea', 'ib-input')
  json.rows = 6
  json.setAttribute('aria-label', '菜单 JSON')
  many.append(field('粘贴菜单数组', json), fold('数据格式示例', el('pre', '', JSON.stringify([{
    id: '101', name: '门诊统计', path: '门诊 / 统计', file: 'pages/Visit.csp',
    params: 'Model=2', permission: '门诊组', script: '', aliases: [], enabled: true,
  }], null, 2))))
  many.hidden = true
  bulk.field.addEventListener('change', () => {
    one.hidden = bulk.field.checked
    many.hidden = !bulk.field.checked
  })
  const replace = checkbox('替换当前范围的全部菜单记录')
  const feedback = el('div')
  function submit() {
    try {
      let items: unknown
      if (bulk.field.checked) {
        try { items = JSON.parse(json.value) }
        catch { throw Error('菜单 JSON 格式不正确。') }
      } else {
        items = [{
          id: id.value, name: name.value, path: path.value, file: file.value, params: params.value,
          permission: permission.value, script: script.value, enabled: enabled.field.checked,
          aliases: aliases.value.split(/[,，、]/).map(s => s.trim()).filter(Boolean),
        }]
      }
      if (!Array.isArray(items) || !items.length) throw Error('请至少填写一条菜单记录。')
      importRows(items.map((item, i) => project(item, site, i + 1)), replace.field.checked, feedback)
    } catch (error) { feedback.replaceChildren(warning(describe(error))) }
  }
  form.addEventListener('input', dirty)
  form.append(hint([site.hospital, site.campus, site.version].filter(Boolean).join(' · ')),
    bulk.line, one, many, replace.line, feedback, button('保存菜单', submit, 'secondary'))
  return form
}
