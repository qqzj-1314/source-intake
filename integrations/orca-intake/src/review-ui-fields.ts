import { button, checkbox, el, field, fold, hint, input, type Action } from './inbox-dom'
import type { Clause, Conclusion, Disposition, KnowledgeEntry, Site, SpecDraft } from './review-types'

export const conclusions: Record<Conclusion, string> = {
  pending: '待确认', configuration: '配置可满足', collaboration: '跨产品协同', development: '需开发', partial: '部分满足',
}
const routes: Disposition[] = ['pending', 'configuration', 'collaboration', 'development']
export const kinds: Record<KnowledgeEntry['kind'], string> = {
  manual: '产品手册', configuration: '配置说明', dependency: '产品衔接', verification: '本院核实',
}

export function sameSite(a: Site, b: Site) {
  return a.hospital === b.hospital && a.campus.trim() === b.campus.trim() && a.version.trim() === b.version.trim()
}
export function today() {
  const d = new Date()
  return [d.getFullYear(), String(1 + d.getMonth()).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}
export function option(label: string, value: string) {
  const node = el('option', '', label)
  node.value = value
  return node
}
export function text(label: string, value: string, changed: (s: string) => void, placeholder = '', rows = 0) {
  const box = rows ? el('textarea', 'ib-input') : input(label)
  box.setAttribute('aria-label', label)
  box.placeholder = placeholder
  box.value = value
  if (box instanceof HTMLTextAreaElement) box.rows = rows
  box.addEventListener('input', () => changed(box.value))
  return field(label, box)
}
export function pair(...nodes: HTMLElement[]) {
  const group = el('div', 'ib-pair')
  group.append(...nodes)
  return group
}
export function list(title: string, items: string[]) {
  const node = el('div', 'rv-list')
  if (items.length) {
    const lines = el('ul')
    lines.append(...items.map(item => el('li', '', item)))
    node.append(el('strong', '', title), lines)
  }
  return node
}

export function newClause(id: string): Clause {
  return {
    id, requirement: '', acceptance: '', basis: '', route: 'pending',
    owner: '', next: '', rollback: '', verified: false, siteVersion: false, permission: false, setting: false,
  }
}

type ClauseOptions = {
  draft: SpecDraft; clause: Clause; entries: KnowledgeEntry[]; dirty: Action
  remove: Action; redraw: Action; first: boolean
}

export function criterion({ draft, clause: ac, entries, dirty, remove, redraw, first }: ClauseOptions) {
  const block = fold('')
  block.classList.add('rv-clause')
  block.dataset.section = ac.id
  const summary = block.querySelector('summary')!
  function caption() {
    const label = ac.requirement.trim() || '待补充验收项'
    summary.replaceChildren(el('span', 'number', ac.id), el('span', 'rv-caption', label), hint(conclusions[ac.route]))
  }
  caption()
  const route = el('select', 'ib-input')
  route.setAttribute('aria-label', ac.id + ' 处理方式')
  route.append(...routes.map(key => option(conclusions[key], key)))
  route.value = ac.route

  const proof = el('div', 'rv-proof')
  const next = text('实施或协同步骤', ac.next, s => { ac.next = s; dirty() }, '由谁确认什么、如何验证', 2)
  const rollback = text('回退方法', ac.rollback, s => { ac.rollback = s; dirty() }, '保留原值和恢复步骤')
  function applyRoute() {
    next.hidden = ac.route !== 'configuration' && ac.route !== 'collaboration'
    rollback.hidden = ac.route !== 'configuration'
    proof.hidden = ac.route === 'pending'
    caption()
  }
  route.addEventListener('change', () => {
    ac.route = route.value as Disposition
    applyRoute()
    dirty()
  })
  applyRoute()

  block.append(
    text('业务要求', ac.requirement, s => { ac.requirement = s; caption(); dirty() }, '具体行为及边界', 2),
    text('验收方法与预期', ac.acceptance, s => { ac.acceptance = s; dirty() }, '输入、动作、预期结果', 2),
    pair(field('处理方式', route), text('责任人', ac.owner, s => { ac.owner = s; dirty() }, '核实人或负责人')),
  )

  const sources = entries.filter(entry => sameSite(entry, draft) && !entry.retired &&
    entry.checkedAt.slice(0, 10) <= today() && (!entry.validUntil || entry.validUntil.slice(0, 10) >= today()))
  const ref = el('select', 'ib-input')
  ref.setAttribute('aria-label', ac.id + ' 引用资料')
  ref.append(option('仅使用人工核实依据', ''), ...sources.map((entry, i) =>
    option(kinds[entry.kind] + ' · ' + entry.title + ' v' + entry.revision, String(i))))
  const chosen = sources.findIndex(e => e.key === ac.reference?.key && e.revision === ac.reference.revision)
  if (chosen >= 0) ref.value = String(chosen)
  else if (ac.reference) {
    const missing = option(ac.reference.key + ' v' + ac.reference.revision + ' · 需重新核对', '-1')
    missing.disabled = true
    ref.append(missing)
    ref.value = missing.value
  }
  const cited = el('div', 'rv-cited')
  const cite = () => {
    cited.replaceChildren()
    const source = ref.value && sources[Number(ref.value)]
    if (!source) return
    cited.append(hint(source.source + ' · ' + source.checkedAt), el('p', '', source.content))
    if (source.kind !== 'verification') cited.append(hint('仅作参考，仍需核实本院实际情况。'))
  }
  ref.addEventListener('change', () => {
    const chosen = ref.value && sources[Number(ref.value)]
    if (chosen) ac.reference = { key: chosen.key, revision: chosen.revision }
    else delete ac.reference
    cite()
    dirty()
  })
  cite()
  if (sources.length || ac.reference) proof.append(field('引用资料', ref), cited)
  if (!first) {
    const firstAC = draft.clauses[0]
    const canCopy = () => !!firstAC?.basis.trim() && firstAC.verified && firstAC.siteVersion &&
      firstAC.permission && firstAC.setting && !ac.reference && !ac.basis.trim() && !ac.verified &&
      !ac.siteVersion && !ac.permission && !ac.setting
    const reuse = button('沿用 ' + firstAC.id + ' 的本院核查结果', () => {
      if (!canCopy()) return
      ac.basis = firstAC.basis
      ac.owner ||= firstAC.owner
      ac.siteVersion = ac.permission = ac.setting = ac.verified = true
      if (firstAC.reference) ac.reference = { ...firstAC.reference }
      dirty()
      redraw()
    }, 'link')
    const sync = () => { reuse.hidden = !canCopy() }
    block.addEventListener('toggle', sync)
    block.addEventListener('focusin', sync)
    proof.addEventListener('input', sync)
    proof.addEventListener('change', sync)
    sync()
    proof.append(reuse)
  }
  proof.append(text('本院核实依据', ac.basis, s => { ac.basis = s; dirty() }, '记录实际版本、开关值、权限或复现依据', 2))
  const flags = el('div', 'rv-flags')
  for (const [key, label] of [
    ['siteVersion', '本院版本已核对'], ['permission', '权限已核对'], ['setting', '配置已核对'], ['verified', '依据已核实'],
  ] as const) {
    const check = checkbox(label, ac[key])
    check.field.setAttribute('aria-label', ac.id + ' ' + label)
    check.field.addEventListener('change', () => {
      ac[key] = check.field.checked
      dirty()
    })
    flags.append(check.line)
  }
  proof.append(flags, next, rollback)
  block.append(proof)
  if (draft.clauses.length > 1) block.append(button('移除 ' + ac.id, remove, 'quiet'))
  return block
}
