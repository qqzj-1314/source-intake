import { request } from './bridge'
import { button, describe, el, fold, hint, status, warning } from './inbox-dom'
import type { CaseRow } from './case-types'
import { conclusions, criterion, newClause, pair, sameSite, text } from './review-ui-fields'
import { decision, history, materialChecks } from './review-ui-proof'
import { knowledge } from './review-ui-knowledge'
import type { CaseHandle, ReviewView, SpecDraft } from './review-types'

type After = (target: HTMLElement, handle: CaseHandle, view: ReviewView) => void
type Pending = { revision: number; material: string; draft: SpecDraft }
type LocalDrafts = { epoch: string; values: Map<string, Pending> }

// Keep unfinished edits across an in-frame round trip to settings. Never put
// them in browser storage or transfer them to another account/material.
const drafts = new WeakMap<HTMLElement, LocalDrafts>()
function cacheFor(el: HTMLElement, epoch: string) {
  const owner = el.closest<HTMLElement>('.inbox') ?? el
  const stored = drafts.get(owner)
  if (stored?.epoch === epoch) return stored.values
  const values = new Map<string, Pending>()
  drafts.set(owner, { epoch, values })
  return values
}
function copy(draft: SpecDraft): SpecDraft {
  return { ...draft, attachments: [...draft.attachments], clauses: draft.clauses.map(ac => ({ ...ac })) }
}

export function mountReview(target: HTMLElement, row: CaseRow, epoch: string, after?: After) {
  const hospital = (row.info.hospital || row.suggested || '').trim()
  if (!hospital) {
    target.replaceChildren(hint('确认医院后可核对需求。'))
    return
  }
  const handle: CaseHandle = {
    key: row.key, epoch, hospital,
    ...(!row.archiveId && row.projectName ? {projectName:row.projectName} : {}),
    ...(row.archiveId ? { archiveId: row.archiveId, version: row.version } : {}),
  }
  const local = cacheFor(target, epoch)
  const cacheId = JSON.stringify([handle.key, handle.archiveId, handle.version, hospital])
  const root = el('section', 'rv')
  const top = el('div', 'rv-top')
  const tag = el('span', 'rv-result')
  const sub = hint('')
  const toggle = button('核对需求', () => {
    form.hidden = !form.hidden
    toggle.setAttribute('aria-expanded', String(!form.hidden))
    updateTag()
    if (!form.hidden && !form.childElementCount) draw()
    if (!form.hidden) form.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
  }, 'link', 'file')
  toggle.setAttribute('aria-expanded', 'false')
  const form = el('div', 'rv-form')
  form.hidden = true
  const downstream = el('div', 'rv-after')
  const toast = el('div', 'rv-message')
  top.append(tag, sub, toggle)
  root.append(top, toast, downstream, form)
  target.replaceChildren(root)

  let view: ReviewView
  let draft: SpecDraft
  let dirty = false
  let evaluated = false
  let busy = false
  let summary: HTMLElement
  let result: HTMLElement
  let nextId = 1

  function remember() {
    local.delete(cacheId)
    if (!dirty) return
    if (local.size >= 12) local.delete(local.keys().next().value!)
    local.set(cacheId, { revision: view.revision, material: view.material, draft })
  }
  function updateTag() {
    const changed = dirty && !evaluated
    const conclusion = changed || view.stale ? 'pending' : view.assessment.conclusion
    tag.className = 'rv-result rv-' + conclusion
    tag.textContent = conclusions[conclusion]
    sub.textContent = evaluated ? '预览 · 尚未保存' : dirty ? '有未保存的修改' : view.stale ? '依据已变化'
      : view.revision ? '规格 v' + view.revision : ''
    toggle.querySelector('span')!.textContent = form.hidden ? '核对需求' : '收起核对'
    toggle.setAttribute('aria-label', form.hidden ? '核对需求' : '收起核对')
    toggle.title = toggle.getAttribute('aria-label')!
  }
  function edited() {
    dirty = true
    evaluated = false
    remember()
    downstream.replaceChildren()
    result.replaceChildren()
    summary.replaceChildren()
    toast.replaceChildren()
    updateTag()
  }
  function savedOutcome() {
    if (downstream.childElementCount && !dirty && !evaluated && downstream.dataset.digest === view.digest) return
    downstream.replaceChildren()
    downstream.dataset.digest = view.digest ?? ''
    if (dirty || evaluated || !view.digest || view.stale) return
    const a = view.assessment
    if (a.conclusion === 'configuration') downstream.append(hint('按已核实的配置处理，无需取码。'))
    if (a.conclusion === 'collaboration') downstream.append(hint('先按协同清单确认上下游条件。'))
    if (a.development.length && (a.conclusion === 'development' || a.conclusion === 'partial')) {
      const link = el('div', 'rv-next')
      downstream.append(hint('已确认开发范围 · ' + a.development.join('、') + ' · 可继续定位源码'), link)
      after?.(link, { ...handle }, view)
    }
  }

  async function load() {
    top.hidden = true
    toast.replaceChildren(status('正在读取核对记录…'))
    try {
      const data = await request<ReviewView>('reviewGet', { ...handle })
      if (!root.isConnected) return
      const pending = local.get(cacheId)
      view = data
      dirty = !!pending && pending.material === view.material && pending.revision === view.revision
      draft = copy(dirty ? pending!.draft : view.draft)
      remember()
      const priorIds = [...draft.clauses, ...view.history.flatMap(item => item.draft.clauses)]
      nextId = 1 + Math.max(0, ...priorIds.map(c => Number(c.id.match(/^AC(\d+)$/)?.[1] || 0)))
      toast.replaceChildren()
      top.hidden = false
      draw()
    } catch (error) {
      toast.replaceChildren(warning(describe(error), load))
    }
  }

  type Action = 'reviewGet' | 'reviewEvaluate' | 'reviewSave' | 'knowledgeImport' | 'knowledgeRestore'
  async function run(action: Action, payload: object, feedback: HTMLElement) {
    if (busy || !root.isConnected) return
    busy = true
    root.inert = true
    const writing = action === 'reviewSave'
    const preview = action === 'reviewEvaluate'
    const input = writing || preview ? { draft: copy(draft), material: view.material, revision: view.revision } : payload
    const keepDraft = dirty && !preview && !writing
    feedback.replaceChildren(status(preview ? '正在核对…' : action === 'reviewGet' ? '正在读取资料…' : '正在保存…'))
    try {
      const next = await request<ReviewView>(action, { ...handle, ...input })
      if (!root.isConnected) return
      if (next.material !== view.material || !writing && next.revision !== view.revision) {
        downstream.replaceChildren()
        throw Error('资料或规格已更新，请重新打开本单核对。')
      }
      view = next
      draft = keepDraft ? draft : copy(next.draft)
      dirty = keepDraft || preview
      evaluated = preview
      remember()
      draw()
      if (preview || writing) {
        summary.replaceChildren(status(preview ? '核对预览 · ' + conclusions[view.assessment.conclusion] :
          '已保存规格 v' + view.revision + ' · ' + conclusions[view.assessment.conclusion]))
        if (view.assessment.changes.length || view.assessment.issues.some(v => /变更|确认人/.test(v))) {
          const changed = form.querySelector<HTMLDetailsElement>('[data-section="change"]')
          if (changed) changed.open = true
        }
        summary.scrollIntoView?.({ block: 'nearest' })
      } else {
        toast.replaceChildren(status(action === 'reviewGet' ? '已更新本院资料' :
          action === 'knowledgeRestore' ? '已恢复资料，旧版仍可查阅' : '已登记本院资料'))
        const node = form.querySelector<HTMLDetailsElement>('[data-section="knowledge"]')
        if (node) node.open = true
      }
    } catch (error) {
      feedback.replaceChildren(warning(describe(error)))
    } finally {
      busy = false
      root.inert = false
    }
  }

  function draw() {
    updateTag()
    savedOutcome()
    if (form.hidden && !form.childElementCount) return
    const opened = new Set([...form.querySelectorAll<HTMLDetailsElement>('details[open][data-section]')]
      .map(block => block.dataset.section))
    const initial = form.childElementCount === 0
    const criteria = el('div', 'rv-criteria')
    const records = el('div')
    const progress = el('div')
    summary = el('div', 'rv-summary')
    result = el('div', 'rv-evidence')
    const current = () => sameSite(view.draft, draft)

    function refreshCriteria(focusId?: string) {
      const expanded = new Set([...criteria.querySelectorAll<HTMLDetailsElement>('details[open]')].map(d => d.dataset.section))
      add.disabled = draft.clauses.length >= 40
      add.title = add.disabled ? '每单最多 40 个验收项' : '新增验收项'
      criteria.replaceChildren()
      const blocks = draft.clauses.map((clause, index) => {
        const block = criterion({
          draft, clause, entries: current() ? view.entries : [], first: index === 0,
          dirty: edited, redraw: () => refreshCriteria(clause.id),
          remove: () => {
            draft.clauses.splice(index, 1)
            edited()
            refreshCriteria()
          },
        })
        block.open = clause.id === focusId || expanded.has(clause.id) || opened.has(clause.id) || initial && !index && !view.revision
        return block
      })
      criteria.append(...blocks)
      if (focusId) blocks.find(b => b.dataset.section === focusId)?.querySelector('textarea')?.focus()
    }
    function siteChanged() {
      // Never silently carry checked evidence or a reference across versions.
      for (const clause of draft.clauses) {
        clause.verified = clause.permission = clause.setting = clause.siteVersion = false
        delete clause.reference
      }
      edited()
      refreshCriteria()
      records.hidden = !current()
      progress.replaceChildren(hint('本院版本或院区已变化，请重新核实依据。'))
    }
    const site = pair(
      text('本院版本', draft.version, v => { draft.version = v; siteChanged() }, '填写产品版本'),
      text('院区 · 按需填写', draft.campus, v => { draft.campus = v; siteChanged() }, '同院配置有差异时填写'),
    )
    const fetch = button('查阅本院资料', () => {
      if (!draft.version.trim()) return progress.replaceChildren(warning('请先填写本院产品版本。'))
      void run('reviewGet', { campus: draft.campus.trim(), versionName: draft.version.trim() }, progress)
    }, 'link', 'refresh')
    const scope = fold('范围、排除项与保留行为',
      text('本次范围', draft.scope, v => { draft.scope = v; edited() }, '', 3),
      text('明确不改', draft.excluded, v => { draft.excluded = v; edited() }, '', 2),
      text('保留行为', draft.preserve, v => { draft.preserve = v; edited() }, '', 2))
    scope.dataset.section = 'scope'
    const change = fold('确认业务变更',
      text('确认人', draft.confirmedBy, v => { draft.confirmedBy = v; edited() }),
      text('变更依据', draft.reason, v => { draft.reason = v; edited() }, '何时、因何改变了哪些业务行为', 2))
    change.dataset.section = 'change'
    const add = button('新增验收项', () => {
      if (draft.clauses.length >= 40) return
      const clause = newClause('AC' + String(nextId++).padStart(2, '0'))
      draft.clauses.push(clause)
      edited()
      refreshCriteria(clause.id)
    }, 'link', 'plus')
    const title = el('div', 'ib-line')
    title.append(el('strong', '', '验收项'), add)
    refreshCriteria()

    const actions = el('div', 'rv-actions')
    const preview = button('预览结论', () => run('reviewEvaluate', {}, summary), 'quiet')
    const save = button('保存核对', () => run('reviewSave', {}, summary), 'secondary', 'check')
    actions.append(preview, save)
    records.append(knowledge(view, draft, run))
    records.hidden = !current()
    const attachments = materialChecks(handle, row.info, view, draft, edited)
    if (!dirty || evaluated) result.append(decision(view.assessment))

    form.replaceChildren(hint('当前医院 · ' + hospital), site, fetch, progress, records, scope,
      attachments, title, criteria, change, actions, summary, result, history(handle, view))
    for (const block of form.querySelectorAll<HTMLDetailsElement>('details[data-section]')) {
      if (opened.has(block.dataset.section)) block.open = true
    }
  }

  void load()
}
