import { request } from './bridge'
import { button, describe, el, hint, status, warning, type DetailExtension } from './inbox-dom'
import { mountReview } from './review-ui'
import { mountLocator } from './locator-ui'
import { batches, pendingTask } from './prepare-ui-batches'
import { localFiles, type SourceAction, type Submit } from './prepare-ui-files'
import { remotePanel, type RemoteAction } from './prepare-ui-remote'
import type { Listings } from './case-types'
import type { CaseHandle } from './review-types'
import type { LocateHandle, LocatorView, Plan } from './locator-types'
import type { BatchView, PreparationView } from './prepare-types'

type Action = RemoteAction | SourceAction
const progress: Record<Action, string> = {
  prepareTargets: '正在读取本院配对设备…', prepareBind: '正在核实设备和目录…',
  prepareStart: '正在准备档案并只读取回已确认文件…', prepareResume: '正在核实本批记录…',
  prepareOpen: '正在打开工作副本…', prepareRevert: '正在核对并撤回本批…',
  prepareSupplement: '正在补取已确认的文件…', preparePick: '请选择本机已获准使用的源码文件…',
  prepareRemove: '正在移出已选文件…', prepareImport: '正在核实原始字节和工作副本…',
}
type Authority = { slot: HTMLElement; plan: Plan }

export const mountPreparation: DetailExtension = (target, row, epoch, actions) => {
  const initial: CaseHandle = {
    key: row.key, epoch, hospital: (row.info.hospital || row.suggested || '').trim(),
    ...(!row.archiveId && row.projectName ? {projectName:row.projectName} : {}),
    ...(row.archiveId ? { archiveId: row.archiveId, version: row.version } : {}),
  }
  if (!initial.hospital || actions.archiveFirst) {
    mountReview(target, row, epoch, mountLocator)
    return
  }
  let handle = initial
  let view: PreparationView | undefined
  let authority: Authority | undefined
  let generation = 0
  let busy = false
  let choosing = false
  let localOpen = false
  let entry = ''
  const review = el('div')
  const root = el('section', 'pr')
  const alerts = el('div', 'pr-alerts')
  const content = el('div')
  const history = el('div')
  root.append(alerts, content, history)
  target.replaceChildren(review, root)
  const live = () => root.isConnected
  const authorized = () => authority?.slot.isConnected && review.contains(authority.slot) ? authority : undefined

  function locateBatch(id: string) {
    const element = [...history.querySelectorAll<HTMLElement>('[data-batch-id]')].find(item => item.dataset.batchId === id)
    if (!element) return
    for (let node: HTMLElement | null = element; node && node !== history; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement) node.open = true
    }
    element.tabIndex = -1
    element.focus()
    element.scrollIntoView?.({ block: 'nearest' })
  }
  function drawRemote() {
    const gate = authorized()
    const snapshot = view
    if (!gate || !snapshot) return
    const close = () => {
      choosing = false
      drawRemote()
    }
    gate.slot.replaceChildren(remotePanel(snapshot, gate.plan, choosing, close, (action, payload) => {
      if (gate !== authorized() || view !== snapshot) return
      void perform(action, payload)
    }, locateBatch))
  }
  function canSupplement(batch: BatchView) {
    return !!view?.targetId && !!batch.planId && batch.planId === authorized()?.plan.id && !view.batches.some(pendingTask)
  }
  function submitFor(snapshot: PreparationView): Submit {
    return (action, payload) => {
      if (snapshot !== view || !live()) return
      if (action === 'prepareRemove' || action === 'prepareImport')
        payload = { ...payload, revision: snapshot.revision }
      void perform(action, payload)
    }
  }
  function drawHistory() {
    actions.onEntry?.()
    if (view) history.replaceChildren(batches(view, submitFor(view), canSupplement, actions.onEntry))
  }
  function draw() {
    const current = view
    if (!current) return
    content.replaceChildren()
    if (current.message) content.append(hint(current.message))
    const line = el('div', 'ib-line pr-top')
    const area = el('div')
    const toggle = button('本地补入', () => {
      localOpen = !localOpen
      reveal()
    }, 'link', 'folder')
    const close = button('关闭补入', () => {
      localOpen = false
      reveal()
      toggle.focus()
    }, 'quiet', 'close')
    const count = hint(current.local.length ? '已选 ' + current.local.length + ' 个文件' : '')
    line.append(toggle, count, close)
    const reveal = () => {
      toggle.setAttribute('aria-expanded', String(localOpen))
      area.hidden = close.hidden = !localOpen
      if (localOpen && !area.childElementCount) {
        area.append(localFiles(handle, current.local, current.conflicts, entry, value => { entry = value }, submitFor(current)))
        if (!handle.archiveId && row.info.source === 'BOS' && (row.info.attachments.length || row.info.linked.length))
          area.append(hint('本次仅建档和导入源码。需要下载已选附件时，请先用下方的确认建档。'))
      }
    }
    area.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.stopPropagation()
      close.click()
    })
    reveal()
    content.append(line, area)
    drawHistory()
    drawRemote()
  }

  function failed(error: unknown, reset = true) {
    if (!live()) return
    if (reset) {
      view = undefined
      actions.onEntry?.()
      authorized()?.slot.replaceChildren()
      content.replaceChildren()
      history.replaceChildren()
    }
    alerts.replaceChildren(warning(describe(error), () => inspect(), '重新核实本单'))
    if (reset) alerts.append(hint('尚未确认当前状态。只读取本机记录，不重复提交。'))
  }

  async function accept(next: PreparationView, action: Action | 'prepareGet') {
    if (!live()) return
    const current = next.handle
    if (current.epoch !== epoch || current.hospital !== initial.hospital ||
        (initial.archiveId ? initial.archiveId !== current.archiveId : !current.archiveId && current.key !== initial.key)) {
      throw Error('账号、所属医院或档案已变化，请重新打开本单。')
    }
    handle = { ...current }
    if (handle.archiveId && (handle.archiveId !== initial.archiveId || handle.version !== initial.version)) {
      // Replace all old preview controls. Reuse the inbox's existing archive transition, including
      // its selected row, instead of letting the old P1 form write against an expired preview.
      const recent = await request<Listings>('recent', { epoch })
      if (!live()) return
      const archive = recent.rows.find(item => item.archiveId === handle.archiveId)
      if (recent.account !== actions.account || !archive || archive.info.hospital !== initial.hospital ||
          archive.version !== handle.version || archive.info.number !== row.info.number)
        throw Error('建档结果与最近记录不一致，请刷新最近处理。')
      actions.archived(archive)
      return
    }
    choosing = action === 'prepareTargets'
    if (action === 'preparePick' || action === 'prepareRemove') localOpen = true
    if (action === 'prepareImport' && next.selected) localOpen = false
    view = next
    alerts.replaceChildren()
    draw()
  }
  async function inspect() {
    if (!live() || busy) return
    const token = ++generation
    root.inert = true
    try {
      const next = await request<PreparationView>('prepareGet', { ...handle })
      if (token === generation) await accept(next, 'prepareGet')
    } catch (error) {
      if (token === generation) failed(error)
    } finally {
      if (token === generation) root.inert = false
    }
  }
  async function perform(action: Action, payload: object) {
    if (!live() || !view || root.inert || busy) return
    await actions.report(async () => {
      if (!live() || busy) return
      busy = true
      ++generation
      const remote = ['prepareStart', 'prepareTargets', 'prepareBind'].includes(action)
      const feedback = remote ? authorized()?.slot : alerts
      if (!feedback) { busy = false; return }
      feedback.replaceChildren(status(progress[action]))
      try {
        const result = await request<PreparationView>(action, { ...handle, ...payload })
        await accept(result, action)
      } catch (error) {
        // Do not offer a second remote submit, import or revert after an uncertain result.
        const preserve = action === 'preparePick' || action === 'prepareRemove' || action === 'prepareTargets'
        failed(error, !preserve)
        if (preserve && remote) drawRemote()
      } finally {
        busy = false
      }
    })
  }

  function approved(slot: HTMLElement, origin: LocateHandle, result: LocatorView) {
    const plan = result.frozen
    if (!live() || !plan || result.stale || plan.reviewDigest !== origin.reviewDigest ||
        plan.site.hospital !== handle.hospital || origin.epoch !== epoch || origin.key !== initial.key) return
    authority = { slot, plan }
    choosing = false
    void inspect()
  }
  // The locator removes its continuation immediately when the scope changes. Retire dependent
  // controls outside that subtree too, including any partially checked supplement list.
  const monitor = new MutationObserver(() => {
    if (authority && !authorized()) {
      authority = undefined
      choosing = false
      drawHistory()
    }
  })
  monitor.observe(review, { childList: true, subtree: true })
  mountReview(review, row, epoch, (slot, context, saved) => mountLocator(slot, context, saved, approved))
  void inspect()
}
