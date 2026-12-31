import { button, checkbox, el, field, fold, hint, input, warning } from './inbox-dom'
import type { Detail } from './directory-types'

// Sending names to the local paste list never authorizes a device request.
export type LocalTarget = {
  hospital: string
  number: string
  save: (files: string[], hospital?: string) => Promise<void>
  focus: () => void
  checkDraft: () => boolean
}
export const localTargets = new WeakMap<Element, LocalTarget>()

export function localChoices(data: Detail, local: LocalTarget, bring: (names: string[], hospital?: string) => void) {
  const panel = el('section', 'dx-local')
  const choices = new Map<string, HTMLInputElement>()
  const count = hint('')
  const issue = el('div')
  const hospital = local.hospital ? undefined : input('本单归属医院', '', '请填写归属医院全名')
  if (hospital) panel.append(field('本单归属医院', hospital, '本单缺少医院信息。填写后只用于本单，不记住发起组。'))
  const send = button('带回本单粘贴', () => {
    if (hospital && !hospital.value.trim()) {
      issue.replaceChildren(warning('请先填写本单归属医院。'))
      return hospital.focus()
    }
    if (!send.disabled) bring(selected(), hospital?.value.trim())
  }, 'primary', 'back')
  const selected = () => [...choices].filter(([, box]) => box.checked).map(([name]) => name)
  function update() {
    const n = selected().length
    count.textContent = '已选 ' + n + ' 个 · 需求 ' + local.number
    send.disabled = !n || n > 40
    issue.replaceChildren()
    if (n > 40) issue.append(warning('一次最多带回 40 个文件名，请减少勾选。'))
  }
  function add(name: string, checked = false, label = name) {
    const box = checkbox(label, checked)
    box.field.setAttribute('aria-label', label === name ? name : label + ' ' + name)
    choices.set(name, box.field)
    box.field.addEventListener('change', update)
    return box.line
  }
  const actions = el('div', 'dx-actions')
  actions.append(send, count)
  const entry = data.item.wire || data.item.file
  const recommended = new Set(data.shortlist || [])
  const extra = data.deps.filter(d => !recommended.has(d.file))
  const first = el('div', 'dx-local-files')
  const rest = fold('其他关联文件 · ' + extra.length)
  first.append(add(entry, true))
  for (const d of data.deps) {
    const line = add(d.file)
    if (recommended.has(d.file)) {
      line.append(el('span', 'dx-tag', '推荐'))
      first.append(line, hint(d.from + ' · 第 ' + d.line + ' 行'))
    } else {
      rest.append(line, hint(d.from + ' · 第 ' + d.line + ' 行'))
    }
  }
  if (data.deps.length) {
    const tools = el('div', 'dx-actions')
    const select = (names: string[]) => {
      const take = new Set([entry, ...names])
      for (const [name, box] of choices) box.checked = take.has(name)
      update()
    }
    if (recommended.size) tools.append(button('只选入口和推荐', () => select([...recommended]), 'link'))
    tools.append(button('只选入口和直接引用', () => select(data.deps.filter(d => d.depth === 1).map(d => d.file)), 'link'),
      button('只选入口', () => select([]), 'quiet'))
    first.append(tools)
  }
  panel.append(actions, hint('只带回文件名。回到需求后逐个粘贴源码，无需连接设备。'), first)
  if (extra.length) panel.append(rest)
  if (data.more || data.unresolved) panel.append(hint('还有未匹配或未展开的引用，请按实际版本核对。'))
  panel.append(issue)
  update()
  // A missing class is always opt-in. Never include it in a recommended set.
  function missing(file: string) {
    if (choices.has(file)) return
    return add(file, false, '加入待补')
  }
  return { panel, missing }
}
