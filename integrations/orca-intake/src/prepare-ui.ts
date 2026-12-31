import { request } from './bridge'
import { button, describe, el, field, fold, hint, input, status, warning, type DetailExtension } from './inbox-dom'
import { localTargets } from './directory-local'
import { pasteDrafts, pendingFiles, mergeFiles, requestPaste } from './prepare-ui-paste'
import { pullPanel } from './prepare-ui-pull'
import { mountLocator } from './locator-ui'
import { batches, pendingTask } from './prepare-ui-batches'
import { localFiles, type SourceAction, type Submit } from './prepare-ui-files'
import { remotePanel, type RemoteAction } from './prepare-ui-remote'
import type { Listings } from './case-types'
import type { CaseHandle } from './review-types'
import type { LocateContext, LocateHandle, LocatorView, Plan } from './locator-types'
import type { BatchView, PreparationView } from './prepare-types'

type Action = RemoteAction | SourceAction
const progress: Record<Action, string> = {
  prepareTargets: '正在读取本院配对设备…', prepareBind: '正在核实设备和目录…',
  prepareStart: '正在准备档案并只读取回已确认文件…', prepareResume: '正在核实本批记录…',
  prepareOpen: '正在打开工作副本…', prepareRevert: '正在核对并撤回本批…',
  prepareSupplement: '正在补取已确认的文件…', preparePick: '请选择本机已获准使用的源码文件…',
  preparePaste: '正在检查粘贴的源码…', prepareCandidates: '正在保存待补文件名…',
  preparePullTargets: '正在读取已绑定医院和设备状态…', preparePull: '正在从所选医院拉取源码…',
  preparePullResume: '正在核实原任务并收取源码…',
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
    target.replaceChildren()
    return
  }
  let handle = initial
  let view: PreparationView | undefined
  let authority: Authority | undefined
  let generation = 0
  let busy = false
  let choosing = false
  let localOpen = false
  let pasteOpen = false
  let pullOpen = false
  const drafts = pasteDrafts()
  const pull = pullPanel()
  let entry = ''
  const locator = el('div', 'pr-locator')
  locator.hidden = true
  const root = el('section', 'pr')
  const alerts = el('div', 'pr-alerts')
  const content = el('div')
  const history = el('div')
  root.append(alerts, content, history)
  target.replaceChildren(root, locator)
  const live = () => root.isConnected
  const authorized = () => authority?.slot.isConnected && locator.contains(authority.slot) &&
    !authority.slot.closest('[data-source-editing]') ? authority : undefined

  function focusPaste() {
    const source = content.querySelector('textarea')
    source?.focus({ preventScroll: true })
    content.querySelector('.pr-paste')?.scrollIntoView?.({ block: 'nearest' })
  }
  // Called inside the inbox's write guard, from either a directory result
  // or the frozen plan. Do not infer a hospital or change device selection.
  async function bringFiles(files: string[]) {
    await initialRead
    if (!live() || !view || busy || root.inert) throw Error('请先返回需求，重新核实本单后再带入。')
    const snapshot = view
    const next = await request<PreparationView>('prepareCandidates', {
      ...handle, revision: snapshot.revision, files: mergeFiles(snapshot, files),
    })
    if (!live() || view !== snapshot) throw Error('本单已变化，请重新打开需求核对待补文件。')
    const pending = pendingFiles(next)
    drafts.choose(files.find(name => pending.includes(name)))
    pullOpen = false
    localOpen = pasteOpen = true
    await accept(next, 'prepareCandidates')
  }
  function checkDraft() {
    const name = drafts.unfinished()
    if (name === undefined) return true
    drafts.choose(name)
    pullOpen = false
    localOpen = pasteOpen = true
    draw()
    focusPaste()
    alerts.replaceChildren(warning('还有粘贴的源码未加入清单。请先加入清单或清空当前草稿。'))
    alerts.scrollIntoView?.({ block: 'nearest' })
    return false
  }
  localTargets.set(root, { hospital: initial.hospital, number: row.info.number, save: bringFiles, focus: focusPaste, checkDraft })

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
    const pasteError = el('div')
    const pastePlan = button('按清单粘贴代码', async () => {
      if (gate !== authorized() || view !== snapshot) return
      let saved = false
      await actions.report(async () => {
        try {
          await bringFiles(gate.plan.files)
          saved = true
        } catch (error) {
          pasteError.replaceChildren(warning(describe(error)))
        }
      })
      if (saved) focusPaste()
    }, 'link')
    gate.slot.append(pastePlan, pasteError)
  }
  function canSupplement(batch: BatchView) {
    return !!view?.targetId && !!batch.planId && batch.planId === authorized()?.plan.id && !view.batches.some(pendingTask)
  }
  function submitFor(snapshot: PreparationView): Submit {
    return (action, payload) => {
      if (snapshot !== view || !live()) return
      if (['prepareRemove', 'prepareImport', 'preparePaste', 'prepareCandidates', 'preparePull', 'preparePullResume'].includes(action))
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
      pullOpen = false
      localOpen = !localOpen
      reveal()
    }, 'link', 'folder')
    const close = button('关闭补入', () => {
      pullOpen = false
      localOpen = false
      reveal()
      toggle.focus()
    }, 'quiet', 'close')
    const pending = pendingFiles(current)
    const paste = button('粘贴代码', () => {
      pullOpen = false
      localOpen = pasteOpen = true
      reveal()
      focusPaste()
    }, 'link pr-paste-toggle', 'plus')
    const hospital = button('医院拉取', () => {
      const filename = pasteOpen && drafts.filename()
      if (filename) pull.choose(filename)
      pasteOpen = false
      localOpen = pullOpen = true
      reveal()
      if (!current.pullPending && !pull.loaded()) submitFor(current)('preparePullTargets', {})
    }, 'link', 'pulse')
    const count = hint([current.pullPending ? '有待收取任务' : '', pending.length ? '待补 ' + pending.length + ' 个' : '',
      current.local.length ? '已选 ' + current.local.length + ' 个文件' : ''].filter(Boolean).join(' · '))
    const locate = button('源码定位', () => {
      locator.hidden = !locator.hidden
      locate.setAttribute('aria-expanded', String(!locator.hidden))
      if (!locator.hidden && !locator.childElementCount) void loadLocator()
    }, 'link', 'search')
    locate.setAttribute('aria-expanded', String(!locator.hidden))
    line.append(toggle, paste, hospital, locate, count, close)
    const reveal = () => {
      toggle.setAttribute('aria-expanded', String(localOpen))
      area.hidden = close.hidden = !localOpen
      paste.setAttribute('aria-expanded', String(pasteOpen && localOpen))
      hospital.setAttribute('aria-expanded', String(pullOpen && localOpen))
      if (localOpen && !area.childElementCount) {
        area.append(localFiles(handle, current.local, current.conflicts, entry, value => { entry = value }, submitFor(current)))
      }
      if (!pullOpen) area.querySelector('.pr-pull')?.remove()
      if (!pasteOpen) area.querySelector('.pr-paste')?.remove()
      if (localOpen && pullOpen && !area.querySelector('.pr-pull'))
        area.prepend(pull.render(current, submitFor(current)))
      if (localOpen && pasteOpen && !area.querySelector('.pr-paste'))
        area.prepend(drafts.render(current, submitFor(current)))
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
    pull.receive(next)
    if (next.pullPending && action === 'prepareGet' && !pasteOpen) localOpen = pullOpen = true
    if ((action === 'preparePull' || action === 'preparePullResume') && !next.pullPending &&
        next.local.length > (view?.local.length || 0) && !pendingFiles(next).length) pullOpen = false
    if (action === 'preparePick' || action === 'prepareRemove') localOpen = true
    if (action === 'preparePaste') drafts.submitted()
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
    if ((action === 'prepareImport' || action === 'prepareStart') && !checkDraft()) return
    if (action === 'prepareStart' && actions.getSelectedAttachments?.().length) {
      alerts.replaceChildren(warning('请先确认建档下载已选附件，再按本单清单取码。'))
      alerts.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (action === 'prepareImport' && actions.getSelectedAttachments) {
      payload = { ...payload, selected: actions.getSelectedAttachments() }
    }
    await actions.report(async () => {
      if (!live() || busy) return
      busy = true
      ++generation
      const remote = ['prepareStart', 'prepareTargets', 'prepareBind'].includes(action)
      const feedback = remote ? authorized()?.slot : alerts
      if (!feedback) { busy = false; return }
      const message = status(progress[action])
      feedback.replaceChildren(message)
      try {
        const input = { ...handle, ...payload }
        const result = action === 'preparePaste'
          ? await requestPaste(input, text => { message.textContent = text })
          : await request<PreparationView>(action, input)
        await accept(result, action)
      } catch (error) {
        // Do not offer a second remote submit, import or revert after an uncertain result.
        const preserve = ['preparePick', 'prepareRemove', 'preparePaste', 'prepareCandidates', 'prepareTargets', 'preparePullTargets'].includes(action)
        const tooLarge = action === 'preparePaste' && /message too large/i.test(describe(error))
        failed(tooLarge ? Error('消息超过本机限制，草稿已保留。请先另存为 UTF-8 文件，从下方选择本地文件，核对后清空草稿。') : error, !preserve)
        if (preserve && remote) drawRemote()
        if (action === 'preparePaste') alerts.scrollIntoView?.({ block: 'nearest' })
      } finally {
        busy = false
      }
    })
    if (action === 'preparePaste' && live() && !alerts.childElementCount) focusPaste()
  }

  // Keep the locator optional. No knowledge lookup, business decision or device
  // query is made on opening a ticket. Source settings affect this case only.
  async function loadLocator() {
    if (!live()) return
    locator.replaceChildren(status('正在读取源码来源…'))
    try {
      const source = await request<LocateContext>('locateContext', { ...handle })
      if (!live() || source.site.hospital !== handle.hospital) return
      const { site } = source
      const campus = input('源码院区', site.campus, '可选')
      const version = input('源码版本', site.version, '可选')
      const detail = el('div')
      const feedback = el('div')
      const apply = button('应用来源', () => actions.report(async () => {
        if (!live() || !detail.isConnected || busy || root.inert || locator.inert) return
        busy = locator.inert = root.inert = true
        feedback.replaceChildren(status('正在更新源码来源…'))
        try {
          const state = await request<PreparationView>('prepareSourceSite', {
            ...handle, reviewDigest: source.digest, campus: campus.value.trim(), sourceVersion: version.value.trim(),
          })
          if (!live()) return
          detail.replaceChildren()
          authority = undefined
          await accept(state, 'prepareGet')
          await loadLocator()
        } catch (error) {
          feedback.replaceChildren(warning(describe(error)))
        } finally {
          busy = locator.inert = root.inert = false
        }
      }), 'secondary')
      const settings = fold(['源码来源', site.campus, site.version].filter(Boolean).join(' · '),
        hint('同一医院有多个院区或版本时按需指定。切换来源后需要重新选择设备和文件清单。'),
        field('院区', campus), field('版本', version), apply, feedback)
      const changed = () => {
        const editing = campus.value.trim() !== site.campus || version.value.trim() !== site.version
        apply.disabled = !editing
        if (detail.hidden === editing) return
        detail.hidden = editing
        detail.toggleAttribute('data-source-editing', detail.hidden)
        if (authority) drawHistory()
      }
      changed()
      campus.oninput = version.oninput = changed
      locator.replaceChildren(settings, detail)
      mountLocator(detail, handle, source, approved)
    } catch (error) {
      locator.replaceChildren(warning(describe(error), loadLocator))
    }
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
  monitor.observe(locator, { childList: true, subtree: true })
  const initialRead = inspect()
}
