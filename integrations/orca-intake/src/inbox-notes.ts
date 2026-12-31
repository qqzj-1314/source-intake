import { button, call, describe, el, fold, hint, stamp, status, warning, type Context } from './inbox-dom'
import type { CaseRow } from './case-types'
import type { Round } from './project-rounds'

type ProjectNotes = {
  notes: string; stamp: string; attachments: number; total: number
  rounds: Round[]; saveAs: string
  needsSync?: boolean; divergent?: boolean; fromRoot?: boolean; sentCount?: number; legacy?: boolean
}
type Draft = Pick<ProjectNotes, 'notes' | 'stamp'>
type Selection = { editRound?: number; drafts: Map<number, Draft> }

// Keep unsaved text across navigation inside this editor only. The content is
// never put in browser storage or shared between accounts or workspaces.
const drafts = new WeakMap<HTMLElement, { epoch: string; values: Map<string, Selection> }>()

export function projectNotes(article: HTMLElement, ctx: Context, row: CaseRow, onRevision: () => void) {
  const owner = article.closest<HTMLElement>('.inbox') ?? article
  const epoch = ctx.settings.epoch
  if (drafts.get(owner)?.epoch !== epoch) drafts.set(owner, { epoch, values: new Map() })
  const cache = drafts.get(owner)!.values
  const key = JSON.stringify([row.archiveId, row.root])
  const selection: Selection = cache.get(key) ?? { drafts: new Map() }
  cache.set(key, selection)
  const target = { archiveId: row.archiveId, version: row.version }
  const root = el('section', 'ib-notes')
  const head = el('div', 'ib-note-head')
  const picker = el('select', 'ib-input')
  picker.setAttribute('aria-label', '说明目录')
  picker.addEventListener('change', () => {
    const value = Number(picker.value)
    void read(value === current?.rounds.at(-1)?.number ? undefined : value)
  })
  const reload = button('重读文件', () => void read(selection.editRound), 'link', 'refresh')
  const count = hint('')
  const legacy = el('span')
  legacy.hidden = true
  head.append(el('strong', '', '补充说明（选填）'), picker, reload, count, legacy)
  const editor = el('textarea', 'ib-input')
  editor.rows = 6
  editor.setAttribute('aria-label', '补充说明')
  editor.placeholder = '可补充现场沟通结果、参考功能或操作路径'
  const line = el('div', 'ib-line')
  const destination = el('strong', 'ib-save-to')
  const files = hint('')
  const message = el('div')
  message.setAttribute('aria-live', 'polite')
  const save = button('保存说明', () => ctx.report(write), 'secondary', 'check')
  const info = hint('')
  info.append(destination, files)
  line.append(info, save)
  const list = el('div', 'ib-rounds')
  const feedback = el('div')
  feedback.setAttribute('aria-live', 'polite')
  const history = fold('查看说明目录', list, feedback)
  history.hidden = true
  root.append(head, editor, line, message, history)
  article.append(root)

  let current: ProjectNotes | undefined
  let selected: Round | undefined
  let serial = 0
  let busy = false
  const active = () => ctx.current() && root.isConnected
  function lock(value: boolean) {
    busy = picker.disabled = reload.disabled = value
    if (value) editor.readOnly = save.disabled = true
  }
  async function openRound(round: Round) {
    if (!active()) return
    feedback.replaceChildren(status('正在打开「' + round.name + '」…'))
    try {
      await call<{ path: string }>(ctx, 'openProjectRound', { ...target, round: round.number })
      if (active()) feedback.replaceChildren(status('已打开「' + round.name + '」的 README.md'))
    } catch (e) {
      if (active()) feedback.replaceChildren(warning(describe(e)))
    }
  }
  function showHistory(rounds: Round[]) {
    history.hidden = false
    history.querySelector('summary')!.textContent = '查看说明目录 · ' + rounds.length + ' 份'
    feedback.replaceChildren()
    list.replaceChildren()
    for (const round of [...rounds].reverse()) {
      const item = el('div', 'ib-line')
      item.append(button('打开' + round.name, () => ctx.report(() => openRound(round)), 'link', 'open'),
        hint('材料 v' + round.version + ' · ' + stamp(round.createdAt) + label(round)))
      list.append(item)
    }
  }
  function label(round: Round) {
    if (current?.sentCount === undefined) return ''
    if (round.delivery === 'unknown') return ' · 回执待核实'
    if (round.delivery) return ' · 已交办'
    return round.locked ? ' · 已交接' : ' · 草稿'
  }
  function edited() {
    if (!current || !selected || !active() || busy || editor.readOnly) return
    const dirty = editor.value !== current.notes
    const sync = current.needsSync && !selected.locked
    save.disabled = !dirty && !sync || editor.value.length > 60000
    if (dirty) {
      selection.drafts.set(selected.number, { notes: editor.value, stamp: current.stamp })
      message.replaceChildren(save.disabled ? warning('补充说明最多 60,000 个字符，请缩短后保存。')
        : hint('尚未保存，切换需求会暂存草稿。关闭页面前请保存。'))
    } else {
      selection.drafts.delete(selected.number)
      message.replaceChildren()
      if (sync) message.append(hint(current.fromRoot ? '已读到根目录的外部修改，保存后同步到本轮文件。'
        : '已读取外部编辑的修改说明，保存后同步项目记录。'))
    }
    if (current.divergent)
      message.append(warning('根目录副本与本轮内容不一致。当前显示本轮文件，保存时会先备份根目录的补充说明。'))
  }
  function show(view: ProjectNotes, editRound?: number) {
    const round = editRound === undefined ? view.rounds.at(-1) : view.rounds.find(r => r.number === editRound)
    if (!round) throw Error('未找到该说明目录，请刷新需求。')
    if (selected && selected.number !== round.number) onRevision()
    selection.editRound = editRound
    selected = round
    current = { ...view, notes: view.notes.replace(/\r\n?/g, '\n') }
    picker.replaceChildren(...[...view.rounds].reverse().map(r => {
      const option = el('option', '', r.name + label(r))
      option.value = String(r.number)
      return option
    }))
    picker.value = String(round.number)
    const draft = selection.drafts.get(round.number)
    editor.value = draft?.notes ?? current.notes
    const historical = round.number !== view.rounds.at(-1)?.number
    const readOnly = historical && round.locked
    count.textContent = view.sentCount === undefined ? '' : (view.legacy ? '已核实交办 ' : '已交办 ') + view.sentCount + ' 次'
    legacy.hidden = !view.legacy
    destination.textContent = readOnly ? '此说明已交办或交接，仅供查阅。' :
      round.name !== view.saveAs ? '下次保存到「' + view.saveAs + '」，保留之前的文档。' :
      '保存到 requirements/' + round.name + '/修改说明.md'
    if (view.sentCount !== undefined && !readOnly) {
      if (round.delivery === 'unknown') destination.textContent = '上次交办回执待核实，继续保存将另建草稿。'
      else if (round.locked) destination.textContent = '本轮已交办或交接，继续保存将另建草稿。'
      else destination.textContent += ' · 保存不计次'
    }
    files.textContent = '项目内有 需求说明.md、补充说明.md' +
      (view.total ? ' · 附件/ 已存 ' + view.attachments + ' / ' + view.total + ' 份' : '')
    showHistory(view.rounds)
    lock(false)
    save.disabled = true
    if (draft && draft.notes !== current.notes && (readOnly || draft.stamp !== view.stamp)) {
      editor.readOnly = true
      const choices = el('div', 'ib-line')
      choices.append(button('采用文件内容', () => {
        selection.drafts.delete(round.number)
        show(view, editRound)
      }, 'quiet'))
      if (!readOnly) choices.append(button('继续编辑草稿', () => {
        editor.readOnly = false
        edited()
        editor.focus()
      }, 'secondary'))
      message.replaceChildren(warning('文件已在其他地方更改。上方为未保存的草稿，下方为文件内容。'),
        el('pre', '', current.notes || '（文件为空）'), choices)
      return
    }
    editor.readOnly = !!readOnly
    message.replaceChildren()
    edited()
  }
  const params = (editRound?: number) => editRound === undefined ? target : { ...target, editRound }
  async function read(editRound?: number, background = false) {
    if (!active() || busy) return
    const request = ++serial
    if (!background) {
      lock(true)
      message.replaceChildren(status('正在读取项目材料…'))
    }
    try {
      const view = await call<ProjectNotes>(ctx, 'projectNotes', { ...params(editRound), refreshNotes: true })
      if (!active() || request !== serial) return
      if (background && current?.stamp === view.stamp && current.saveAs === view.saveAs &&
          current.sentCount === view.sentCount && JSON.stringify(current.rounds) === JSON.stringify(view.rounds)) return
      show(view, editRound)
    } catch (e) {
      if (!active() || request !== serial) return
      lock(false)
      if (selected) picker.value = String(selected.number)
      editor.readOnly = save.disabled = true
      message.replaceChildren(warning(describe(e), () => void read(editRound), '重新读取'))
    }
  }
  async function write() {
    if (!active() || !current || !selected || save.disabled || busy) return
    ++serial
    lock(true)
    message.replaceChildren(status('正在保存说明…'))
    try {
      const view = await call<ProjectNotes>(ctx, 'saveProjectNotes', {
        ...params(selection.editRound), notes: editor.value, stamp: current.stamp,
      })
      if (!active()) return
      selection.drafts.delete(selected.number)
      show(view, selection.editRound)
      message.replaceChildren(status('已保存到项目中的 requirements/' + selected.name + '/修改说明.md'))
    } catch (e) {
      if (!active()) return
      lock(false)
      editor.readOnly = save.disabled = false
      message.replaceChildren(warning(describe(e), () => void read(selection.editRound), '重新读取'))
    }
  }
  editor.addEventListener('input', edited)
  editor.addEventListener('keydown', event => {
    if (event.key === 's' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault()
      save.click()
    }
  })
  root.addEventListener('refresh-notes', () => void read(selection.editRound, true))
  void read(selection.editRound)
  function snapshot() {
    const round = selected
    if (!active() || !current || !round || !row.version || busy || (editor.readOnly && !round.locked))
      throw Error('请先核对本轮材料和补充说明。')
    if (editor.value !== current.notes) throw Error('请先保存补充说明，再发送本轮需求。')
    if (round.version !== row.version || current.rounds.some(r => r.number > round.number && r.delivery))
      throw Error('请切换到当前材料对应的最新说明后再操作。')
    return { version: row.version, stamp: current.stamp, round: round.number }
  }
  function sealed() {
    if (current?.sentCount !== undefined) void read(selection.editRound, true)
  }
  return {snapshot, sealed, legacy, version: row.version}
}
