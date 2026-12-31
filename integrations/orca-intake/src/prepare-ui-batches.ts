import { button, checkbox, el, fold, hint, stamp } from './inbox-dom'
import type { BatchView, PreparationView, RemoteStatus, TrackState } from './prepare-types'
import { fileList, type Submit } from './prepare-ui-files'

const states: Record<TrackState, string> = {
  draft: '已保存本次选择', submitting: '正在提交，需核实结果', waiting: '等待原任务',
  staged: '待导入', blocked: '导入已停止', applying: '导入待核实', imported: '已导入，尚未打开',
  opening: '打开结果待核实', opened: '已打开', reverting: '撤回结果待核实', reverted: '已撤回',
  uncertain: '结果未知，需核实原任务', quarantined: '已隔离，需人工核实', offline: '设备离线',
}
const receipts: Record<RemoteStatus, string> = {
  waiting: '等待返回', confirmed: '回执已确认', expired: '任务已过期', unknown: '回执未知', failed: '任务失败',
}

export function pendingTask(batch: BatchView) {
  return batch.kind === 'hospital' && (batch.canPoll || ['submitting', 'waiting', 'uncertain'].includes(batch.state) ||
    batch.ack === 'unknown' || batch.ack === 'waiting')
}

function supplement(batch: BatchView, submit: Submit) {
  const block = fold('核对补取范围')
  const files = new Set<string>()
  function add(title: string, names: string[]) {
    if (!names.length) return
    block.append(hint(title))
    for (const name of names) {
      const check = checkbox(name)
      check.field.setAttribute('aria-label', '补取 ' + name)
      check.field.addEventListener('change', () => {
        if (check.field.checked) files.add(name)
        else files.delete(name)
        confirm.disabled = !files.size
      })
      block.append(check.line)
    }
  }
  const confirm = button('确认补取所选文件', () => {
    if (files.size) submit('prepareSupplement', { batch: batch.id, files: [...files], confirmed: true })
  }, 'secondary')
  confirm.disabled = true
  const missing = new Set(batch.missing)
  add('原清单未返回', [...missing])
  add('从实际文件发现的新引用', [...new Set(batch.discovered)].filter(name => !missing.has(name)))
  block.append(hint('在原设备上另建一批，只取勾选的文件。'), confirm)
  return block
}

function undo(batch: BatchView, submit: Submit) {
  const panel = fold('撤回本批导入')
  const check = checkbox('确认仅撤回本批未修改的文件，保留后续修改')
  const confirm = button('确认撤回本批', () => {
    if (check.field.checked) submit('prepareRevert', { batch: batch.id, confirmed: true })
  }, 'secondary')
  confirm.disabled = true
  check.field.addEventListener('change', () => { confirm.disabled = !check.field.checked })
  panel.append(check.line, confirm)
  return panel
}

function provenance(batch: BatchView) {
  const body = fold('批次来源与文件清单')
  body.append(hint(name(batch) + ' · ' + stamp(batch.at)))
  body.append(hint('批次 ' + batch.id))
  if (batch.parent) body.append(hint('原批次 ' + batch.parent))
  if (batch.batchId) body.append(hint('导入记录 ' + batch.batchId))
  if (batch.device) body.append(hint('设备 ' + batch.device))
  if (batch.task) body.append(hint('原任务 ' + batch.task))
  if (batch.ack) body.append(hint(receipts[batch.ack]))
  if (batch.requested.length) body.append(el('pre', '', batch.requested.join('\n')))
  return body
}

function name(batch: BatchView) {
  return batch.kind === 'local' ? '本地补入' : batch.parent ? '补取' : '设备取码'
}

type ShowEntry = (button: HTMLButtonElement) => void

function overview(batch: BatchView) {
  const summary = el('dl', 'pr-summary')
  const entry = batch.project?.entry ?? batch.entry
  const script = batch.project?.script ?? (entry && /\.js$/i.test(entry) ? entry : undefined)
  function row(label: string, value?: string) {
    const cell = el('dd')
    cell.append(el('code', '', value || '—'))
    summary.append(el('dt', '', label), cell)
  }
  row('项目主入口', entry)
  row('主 JS', script)
  row('主方法', batch.project?.method)
  return summary
}

export function batchPanel(view: PreparationView, batch: BatchView, submit: Submit, allowSupplement: () => boolean, showEntry?: ShowEntry) {
  const root = el('section', 'pr-batch')
  root.dataset.batchId = batch.id
  const opened = batch.state === 'opened'
  if (!opened) {
    const title = el('div', 'ib-line')
    title.append(el('strong', '', states[batch.state]), hint(name(batch) + ' · ' + stamp(batch.at)))
    root.append(title)
    if (batch.message) root.append(el('div', 'pr-message', batch.message))
  }
  if (batch.stale) root.append(hint('本批对应的材料、目标或清单已变化，请核对当前版本。'))
  if (batch.ack && batch.ack !== 'confirmed') root.append(hint(receipts[batch.ack]))
  if ((opened || batch.state === 'imported') && batch.items.length) root.append(overview(batch))
  const actions = el('div', 'ib-line pr-actions')
  const resume = () => submit('prepareResume', { batch: batch.id })
  const unsent = batch.kind === 'hospital' && (batch.state === 'offline' || batch.state === 'draft')
  if (batch.canPoll) actions.append(button('只查原任务', resume, 'secondary', 'refresh'))
  else if (batch.canApply) actions.append(button('继续导入本批', resume, 'secondary', 'arrow'))
  else if (batch.canRetry && unsent) {
    if (allowSupplement()) {
      actions.append(button('继续取 ' + batch.requested.length + ' 个文件', () => {
        if (allowSupplement()) resume()
      }, 'secondary', 'arrow'))
    } else root.append(hint('请在「源码定位」核实本批对应的取码清单和设备。'))
  } else if (batch.canRetry) actions.append(button(batch.state === 'imported' || batch.state === 'opening'
    ? '继续打开入口' : '核实并继续本批', resume, 'secondary', 'refresh'))
  const owner = batch.project ? view.batches.find(b => b.id === batch.project?.batch) : batch
  const entry = batch.project?.entry ?? batch.entry
  if (batch.canOpen && owner?.canOpen && entry && !batch.canRetry && owner.items.some(file =>
      file.file === entry && (file.state === 'written' || file.state === 'identical'))) {
    const open = button('打开入口', () => submit('prepareOpen', { batch: owner.id, file: entry }), 'secondary', 'open')
    open.title = '在 Orca 打开 ' + entry
    if (showEntry && !batch.stale && !pendingTask(batch)) showEntry(open)
    else actions.append(open)
  }
  if (actions.childElementCount) root.append(actions)
  if (pendingTask(batch)) root.append(hint('请核实原任务，未确认前不会重新提交。'))
  const tools = opened ? fold('文件与操作') : root
  if (tools !== root) {
    tools.classList.add('pr-tools')
    root.append(tools)
  }
  if (batch.kind === 'hospital' && (batch.missing.length || batch.discovered.length) &&
      !batch.stale && !pendingTask(batch) && batch.ack === 'confirmed' &&
      ['opened', 'imported', 'blocked'].includes(batch.state) &&
      !view.batches.some(other => other.parent === batch.id && other.state !== 'reverted')) {
    if (allowSupplement()) tools.append(supplement(batch, (action, values) => {
      if (allowSupplement()) submit(action, values)
    }))
    else tools.append(hint('在「源码定位」打开当前取码清单后可补取。'))
  }
  if (batch.items.length) {
    const details = fold('查看文件 · ' + batch.items.length)
    details.dataset.prepareSection = 'files'
    // Most visits only use the summary and entry. Keep an opened viewer intact across toggles.
    details.addEventListener('toggle', function populate() {
      if (!details.open || !details.isConnected) return
      details.removeEventListener('toggle', populate)
      const files = fileList(view.handle, submit, batch)
      for (const item of batch.items) files.add(item)
      details.append(files.list, files.viewer)
    })
    tools.append(details)
  }
  tools.append(provenance(batch))
  if (batch.canRevert && batch.state !== 'reverted') tools.append(undo(batch, submit))
  return root
}

export function batches(view: PreparationView, submit: Submit, canSupplement: (batch: BatchView) => boolean, showEntry?: ShowEntry) {
  const area = el('div', 'pr-batches')
  const current = view.batches.find(batch => batch.id === view.selected) ?? view.batches[0]
  if (!current) return area
  const render = (batch: BatchView) => batchPanel(view, batch, submit, () => canSupplement(batch),
    batch === current ? showEntry : undefined)
  const panel = render(current)
  area.append(panel)
  if (view.batches.length > 1) {
    const history = fold('其他批次 · ' + (view.batches.length - 1))
    for (const item of view.batches) {
      if (item.id === current.id) continue
      const row = fold([name(item), item.entry, states[item.state], stamp(item.at)].filter(Boolean).join(' · '))
      row.dataset.batchId = item.id
      row.addEventListener('toggle', () => {
        if (row.open && !row.querySelector('.pr-batch')) row.append(render(item))
      })
      history.append(row)
    }
    const container = panel.querySelector('.pr-tools') ?? area
    container.append(history)
  }
  return area
}
