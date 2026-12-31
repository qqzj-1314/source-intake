import { request } from './bridge'
import { statusName } from './inbox-status'
import type { CaseRow, Settings } from './case-types'

export type DetailActions = {
  account: string
  report: (task: () => Promise<void>) => Promise<void>
  archived: (row: CaseRow) => void
  archiveFirst?: boolean
  getSelectedAttachments?: () => string[]
  onEntry?: (button?: HTMLButtonElement) => void
}
export type DetailExtension = (target: HTMLElement, row: CaseRow, epoch: string, actions: DetailActions) => void
export type Action = () => void
export type Context = {
  settings: Settings
  current: () => boolean
  back: Action
  report: (task: () => Promise<void>) => Promise<void>
  extend?: DetailExtension
}

const glyphs = {
  table: 'M3 4h18v16H3zM3 9h18M3 14.5h18M10 9v11',
  plus: 'M4 12h16M12 4v16',
  back: 'M20 12H4m7-7-7 7 7 7',
  arrow: 'm9 5 7 7-7 7',
  send: 'M21 3 3 10l7 4 4 7 7-18ZM10 14 21 3',
  open: 'M5 19 19 5M6 5h13v13',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21',
  refresh: 'M20 4v6h-6m-10 10v-6h6M4 9a8.5 8.5 0 0 1 15-2l1 3M4 14l1 3a8.5 8.5 0 0 0 15-2',
  close: 'm6 6 12 12M18 6 6 18',
  trash: 'M4 6h16M9 6V3h6v3m3 0-1 14H7L6 6m4 4v6m4-6v6',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  gear: 'M3 7h4m4 0h10M9 9a2 2 0 1 1 0-4 2 2 0 0 1 0 4Zm-6 8h10m4 0h4m-6 2a2 2 0 1 1 0-4 2 2 0 0 1 0 4Z',
  check: 'm4 12 5 5L20 6',
  alert: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5m0 4h.01',
  flask: 'M9 3h6m-5 0v7l-6 9q-1 2 2 2h12q3 0 2-2l-6-9V3M7 15h10',
  folder: 'M3 6h7l2 3h9v10H3zM3 11h18',
  file: 'M13 3H5v18h14V9l-6-6Zm0 0v6h6M9 13h6m-6 4h4',
} as const

// Keep all remote and local data out of HTML, style and URL contexts.
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}
export function statusBadge(value?: string, archived = false) {
  const name = statusName(value)
  const tone = name === '分配' ? 'assigned' : name === '活动' ? 'active' : name === '测试' ? 'testing' : 'other'
  const label = archived ? '建档时 · ' + name : name
  const badge = el('span', 'ib-bos-status ' + tone, label)
  badge.title = (archived ? '建档时的 BOS 状态 · ' : 'BOS 状态 · ') + name
  return badge
}
export function icon(name: keyof typeof glyphs) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', glyphs[name])
  svg.append(path)
  return svg
}
export function button(text: string, action: Action, cls = 'quiet', name?: keyof typeof glyphs) {
  const b = el('button', cls)
  b.type = 'button'
  if (name) b.append(icon(name))
  if (text) {
    b.append(el('span', '', text))
    b.setAttribute('aria-label', text)
    b.title = text
  }
  b.addEventListener('click', action)
  return b
}
export function input(label: string, value = '', placeholder = '', type = 'text') {
  const field = el('input', 'ib-input')
  field.type = type
  field.autocomplete = type === 'password' ? 'new-password' : 'off'
  field.spellcheck = false
  field.placeholder = placeholder
  field.setAttribute('aria-label', label)
  field.value = value
  return field
}
export function field(label: string, control: HTMLElement, note = '') {
  const wrap = el('label', 'ib-field')
  wrap.append(el('span', '', label), control)
  if (note) wrap.append(hint(note))
  return wrap
}
export function checkbox(text: string, checked = false) {
  const field = el('input')
  field.type = 'checkbox'
  field.checked = checked
  const line = el('label', 'ib-checkbox')
  line.append(field, el('span', '', text))
  return { line, field }
}
export function fold(text: string, ...contents: HTMLElement[]) {
  const block = el('details', 'ib-fold')
  block.append(el('summary', '', text), ...contents)
  return block
}
export function hint(text: string) {
  return el('span', 'ib-hint', text)
}
export function status(text: string) {
  const p = el('div', 'status', text)
  p.setAttribute('role', 'status')
  return p
}
export function warning(message: string, retry?: Action, label = '重试') {
  const box = el('div', 'failure')
  box.setAttribute('role', 'alert')
  box.append(icon('alert'), el('span', '', message))
  if (retry) box.append(button(label, retry, 'link'))
  return box
}
export function describe(error: unknown) {
  return error instanceof Error ? error.message : '操作未完成，请重试。'
}
const shortDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false })
export function stamp(iso?: string) {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (isNaN(parsed.getTime())) return iso
  return shortDate.format(parsed)
}
export function call<T>(ctx: Context, name: string, data: object = {}) {
  return request<T>(name, { ...data, epoch: ctx.settings.epoch })
}

export function pane(container: HTMLElement, title: string, back: Action, tag = '') {
  const article = el('article', 'ib-body')
  const meta = el('div', 'meta')
  meta.append(button('返回列表', back, 'quiet', 'back'))
  if (tag) meta.append(el('span', 'number', tag))
  const heading = el('h2', '', title)
  heading.tabIndex = -1
  article.append(meta, heading)
  const footer = el('footer')
  const feedback = el('div', 'feedback')
  footer.append(feedback)
  container.replaceChildren(article, footer)
  // A preview rendered automatically on startup or refresh must leave focus in the code editor.
  if (!container.closest('.desk:not(.view-detail)')) heading.focus({ preventScroll: true })
  return { article, footer, feedback, heading }
}

// Don't submit a form when Enter is used to commit IME composition.
export function onEnter(node: HTMLInputElement, action: Action) {
  node.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    action()
  })
}
