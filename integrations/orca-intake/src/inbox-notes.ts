import { button, call, describe, el, field, fold, hint, stamp, status, warning, type Context } from './inbox-dom'
import type { CaseRow } from './case-types'

type Round = { number: number; name: string; version: number; createdAt: string }
type ProjectNotes = {
  notes: string; stamp: string; attachments: number; total: number
  rounds: Round[]; saveAs: string
}
type Draft = Pick<ProjectNotes, 'notes' | 'stamp'>

// Keep unsaved text across navigation inside this editor only. The content is
// never put in browser storage or shared between accounts or workspaces.
const drafts = new WeakMap<HTMLElement, { epoch: string; values: Map<string, Draft> }>()

export function projectNotes(article: HTMLElement, ctx: Context, row: CaseRow, onRevision: () => void) {
  const owner = article.closest<HTMLElement>('.inbox') ?? article
  const epoch = ctx.settings.epoch
  if (drafts.get(owner)?.epoch !== epoch) drafts.set(owner, { epoch, values: new Map() })
  const cache = drafts.get(owner)!.values
  const key = JSON.stringify([row.archiveId, row.root])
  const target = { archiveId: row.archiveId, version: row.version }
  const root = el('section', 'ib-notes')
  const editor = el('textarea', 'ib-input')
  editor.rows = 4
  editor.setAttribute('aria-label', '补充说明')
  editor.placeholder = '可补充现场沟通结果、参考功能或操作路径'
  editor.value = cache.get(key)?.notes ?? ''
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
  const history = fold('修改记录', list, feedback)
  history.hidden = true
  root.append(field('补充说明（选填）', editor), line, message, history)
  article.append(root)

  let current: ProjectNotes | undefined
  const active = () => ctx.current() && root.isConnected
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
    history.querySelector('summary')!.textContent = '修改记录 · ' + rounds.length + ' 次'
    feedback.replaceChildren()
    list.replaceChildren()
    for (const round of [...rounds].reverse()) {
      const item = el('div', 'ib-line')
      item.append(button('打开' + round.name, () => ctx.report(() => openRound(round)), 'link', 'open'),
        hint('材料 v' + round.version + ' · ' + stamp(round.createdAt)))
      list.append(item)
    }
  }
  function edited() {
    if (!current || !active()) return
    const dirty = editor.value !== current.notes
    save.disabled = !dirty || editor.value.length > 60000
    if (dirty) {
      cache.set(key, { notes: editor.value, stamp: current.stamp })
      message.replaceChildren(save.disabled ? warning('补充说明最多 60,000 个字符，请缩短后保存。')
        : hint('尚未保存，关闭此页前请保存说明。'))
    } else {
      cache.delete(key)
      message.replaceChildren()
    }
  }
  function show(view: ProjectNotes) {
    if (current && (current.stamp !== view.stamp || current.rounds.at(-1)?.number !== view.rounds.at(-1)?.number)) onRevision()
    current = { ...view, notes: view.notes.replace(/\r\n?/g, '\n') }
    const draft = cache.get(key)
    editor.value = draft?.notes ?? current.notes
    destination.textContent = '下次保存到「' + view.saveAs + '」' +
      (view.saveAs === view.rounds.at(-1)?.name ? '，后续修改会另建文件夹。' : '，保留之前的文档。')
    files.textContent = '项目内有 需求说明.md、补充说明.md' +
      (view.total ? ' · 附件/ 已存 ' + view.attachments + ' / ' + view.total + ' 份' : '')
    showHistory(view.rounds)
    if (draft && draft.stamp !== view.stamp && draft.notes !== current.notes) {
      // An external editor or another instance changed the file. Keep both
      // texts visible until the user chooses which version to work from.
      editor.readOnly = save.disabled = true
      const choices = el('div', 'ib-line')
      choices.append(button('采用文件内容', () => {
        cache.delete(key)
        show(view)
      }, 'quiet'), button('继续编辑草稿', () => {
        editor.readOnly = false
        edited()
        editor.focus()
      }, 'secondary'))
      message.replaceChildren(warning('补充说明.md 已在其他地方更改。上方为未保存的草稿，下方为文件内容。'),
        el('pre', '', current.notes || '（文件为空）'), choices)
      return
    }
    editor.readOnly = false
    edited()
  }
  async function read() {
    if (!active()) return
    editor.readOnly = save.disabled = true
    message.replaceChildren(status('正在读取项目材料…'))
    try {
      const view = await call<ProjectNotes>(ctx, 'projectNotes', target)
      if (active()) show(view)
    } catch (e) {
      if (active()) message.replaceChildren(warning(describe(e), read, '重新读取'))
    }
  }
  async function write() {
    if (!active() || !current || save.disabled) return
    editor.readOnly = save.disabled = true
    message.replaceChildren(status('正在保存说明…'))
    try {
      const view = await call<ProjectNotes>(ctx, 'saveProjectNotes', {
        ...target, notes: editor.value, stamp: current.stamp,
      })
      if (!active()) return
      cache.delete(key)
      show(view)
      message.replaceChildren(status('已保存到项目中的 requirements/' + view.rounds.at(-1)!.name + '/修改说明.md'))
    } catch (e) {
      if (!active()) return
      editor.readOnly = save.disabled = false
      message.replaceChildren(warning(describe(e), read, '重新读取'))
    }
  }
  editor.addEventListener('input', edited)
  editor.addEventListener('keydown', event => {
    if (event.key === 's' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault()
      save.click()
    }
  })
  void read()
  function snapshot() {
    const round = current?.rounds.at(-1)
    if (!active() || !current || !round || !row.version || editor.readOnly)
      throw Error('请先核对本轮材料和补充说明。')
    if (editor.value !== current.notes) throw Error('请先保存补充说明，再发送本轮需求。')
    return { version: row.version, stamp: current.stamp, round: round.number }
  }
  function sealed() {
    if (current && current.saveAs === current.rounds.at(-1)?.name)
      destination.textContent = '本轮已交办，下次保存会另建修改文件夹。'
  }
  return {snapshot, sealed}
}
