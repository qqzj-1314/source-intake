import { button, checkbox, el, fold, hint, input, onEnter, warning } from './inbox-dom'
import { safeFile } from './source-file'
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

const key = (name: string) => name.normalize('NFC').toLowerCase()

// One selection per open case and directory scope. A suggested first entry
// follows the preview only until the operator starts choosing files.
export function localSelection(root: HTMLElement, local: LocalTarget, bring: (names: string[], hospital?: string) => void) {
  const files = new Map<string, string>()
  let edited = false
  const bar = el('section', 'dx-selection')
  const drawer = el('div', 'dx-drawer')
  const picked = el('div', 'dx-picked')
  const actions = el('div', 'dx-selection-actions')
  const issue = el('div')
  const hospital = local.hospital ? undefined : input('本单归属医院', '', '本单归属医院全名（必填）')
  const manual = input('待补文件名', '', '如 csp/List.csp、List.js、web.List.cls')
  const count = button('', () => expand(drawer.hidden), 'link')
  count.setAttribute('aria-label', '查看已选文件')
  count.setAttribute('aria-live', 'polite')
  const toggle = button('手填文件名', () => { expand(true); manual.focus() }, 'secondary', 'plus')
  const send = button('带回本单粘贴', () => {
    if (manual.value.trim()) {
      expand(true)
      issue.replaceChildren(warning('请先将手填文件名加入已选，或清空输入。'))
      return manual.focus()
    }
    if (hospital && !hospital.value.trim()) {
      issue.replaceChildren(warning('请先填写本单归属医院。'))
      return hospital.focus()
    }
    if (!send.disabled) bring([...files.values()], hospital?.value.trim())
  }, 'primary', 'back')
  const form = el('div', 'dx-manual')
  form.append(manual, button('加入已选', addManual, 'secondary'))
  onEnter(manual, addManual)
  drawer.append(form, hint('只补本单文件名。支持 CSP、JS、CSS 相对路径和不带目录的完整 CLS 类名。'), picked)
  actions.append(count, hint('需求 ' + local.number), toggle, send)
  if (hospital) actions.insertBefore(hospital, toggle)
  bar.append(drawer, issue, actions)
  function expand(open: boolean) {
    drawer.hidden = !open
    count.setAttribute('aria-expanded', String(open))
    count.textContent = '已选 ' + files.size + ' 个 ' + (open ? '▾' : '▴')
    if (open) renderPicked()
  }
  function renderPicked() {
    picked.replaceChildren()
    for (const name of files.values()) {
      const remove = button('', () => change(name, false), 'quiet', 'close')
      remove.setAttribute('aria-label', '移除 ' + name)
      remove.title = '移除 ' + name
      const row = el('div')
      row.append(el('code', 'dx-path', name), remove)
      picked.append(row)
    }
  }
  function update() {
    const n = files.size
    expand(!drawer.hidden)
    send.disabled = !n || n > 40
    for (const box of root.querySelectorAll<HTMLInputElement>('input[data-local-file]'))
      box.checked = files.has(box.dataset.localFile!)
    issue.replaceChildren()
    if (n > 40) issue.append(warning('一次最多带回 40 个文件名，请减少勾选。'))
  }
  function set(name: string, take: boolean) {
    const id = key(name)
    if (!take) files.delete(id)
    else if (!files.has(id)) files.set(id, name)
  }
  function change(name: string, take: boolean) {
    edited = true
    set(name, take)
    update()
  }
  function addManual() {
    const name = manual.value.trim().replaceAll('\\', '/')
    if (!safeFile(name)) {
      issue.replaceChildren(warning('请填写有效的相对文件名，如 csp/List.csp 或 web.List.cls。'))
      return manual.focus()
    }
    // Typing a missing file must not also accept an unrelated recommendation.
    if (!edited) files.clear()
    manual.value = ''
    change(name, true)
    manual.focus()
  }
  function preview(name?: string) {
    if (edited) return
    files.clear()
    if (name) set(name, true)
    update()
  }
  function check(name: string, label = name) {
    const box = checkbox(label, files.has(key(name)))
    box.field.setAttribute('aria-label', label === name ? name : (label || '选择') + ' ' + name)
    box.field.dataset.localFile = key(name)
    box.field.addEventListener('change', () => change(name, box.field.checked))
    return box.line
  }
  function replace(group: Set<string>, names: string[]) {
    edited = true
    for (const file of group) set(file, false)
    for (const file of names) set(file, true)
    update()
  }
  drawer.hidden = true
  update()
  return { bar, preview, check, replace }
}

export function localChoices(data: Detail, selection: ReturnType<typeof localSelection>) {
  const panel = el('section', 'dx-local')
  const choices = new Set<string>()
  function add(name: string, label = name) {
    choices.add(name)
    return selection.check(name, label)
  }
  const entry = data.item.wire || data.item.file
  const recommended = new Set(data.shortlist || [])
  const extra = data.deps.filter(d => !recommended.has(d.file))
  const first = el('div', 'dx-local-files')
  const rest = fold('其他关联文件 · ' + extra.length)
  first.append(add(entry))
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
    const select = (names: string[]) => selection.replace(choices, [entry, ...names])
    if (recommended.size) tools.append(button('只选入口和推荐', () => select([...recommended]), 'link'))
    tools.append(button('只选入口和直接引用', () => select(data.deps.filter(d => d.depth === 1).map(d => d.file)), 'link'),
      button('只选入口', () => select([]), 'quiet'))
    first.append(tools)
  }
  panel.append(hint('勾选后可继续搜索。下方「已选」可查看或移除文件。'), first)
  if (extra.length) panel.append(rest)
  if (data.more || data.unresolved) panel.append(hint('还有未匹配或未展开的引用，请按实际版本核对。'))
  // A missing class is always opt-in. Never include it in a recommended set.
  function missing(file: string) {
    if (choices.has(file)) return
    return add(file, '加入待补')
  }
  return { panel, missing }
}
