import { request } from './bridge'
import { button, describe, el, status, warning, type Context } from './inbox-dom'

type Bot = { id: string; name: string; paused: boolean }
type Receipt = { opened: boolean; status: 'accepted' | 'queued' | 'unknown'; message?: string }
type Options = {
  archiveId: string
  feedback: HTMLElement
  project?: {
    ctx: Context
    snapshot: () => { version: number; round: number; stamp: string }
    sealed: () => void
  }
}

const lead = '研发主管'
const roles: Record<string, string> = {
  研发主管: '安排需求分析、Codex 开发、独立验收及返工',
  需求分析师: '分析需求并编写 Spec，不修改源码',
  质量验收工程师: '独立验收现有修改，不修改源码',
}

// Resolve the bot only on user action. Opening a detail or filtering exercises
// must not call Orca, initialize a chat or grant access to any project.
export function botButton({ archiveId, feedback, project }: Options) {
  const group = el('div', 'ib-bot')
  const menu = el('div', 'ib-bot-menu')
  menu.hidden = true
  menu.setAttribute('role', 'group')
  menu.setAttribute('aria-label', '可选 Bot')
  let selected: Bot | undefined
  let busy = false
  let menuRequest = 0
  let revision = 0
  const opened = new Set<string>()
  const send = button('发送给研发主管', () => {
    if (project) void project.ctx.report(deliver)
    else void deliver()
  }, 'ib-bot-send', 'send')
  const toggle = button('', choose, 'ib-bot-choose', 'arrow')
  toggle.title = '选择其他 Bot'
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', 'false')
  group.append(send, toggle, menu)
  const current = () => group.isConnected && (!project || project.ctx.current())
  function update() {
    const name = selected?.name ?? lead
    const reopen = selected && opened.has(selected.id)
    const label = reopen ? '打开' + name + '会话' : '发送给' + name
    send.querySelector('span')!.textContent = label
    send.setAttribute('aria-label', label)
    const scope = project ? '发送当前项目路径和本轮材料位置' : '仅发送隔离的练习项目，不含所选文件'
    const role = Object.hasOwn(roles, name) ? roles[name] : '按该 Bot 的职责处理'
    send.title = reopen ? label + '，不会重复派工' : scope + '，由' + name + role + '，并打开会话。'
    send.disabled = toggle.disabled = busy
  }
  function close() {
    ++menuRequest
    menu.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
  }
  function select(bot: Bot) {
    selected = bot
    close()
    feedback.replaceChildren()
    update()
    send.focus()
  }
  async function bots() {
    const result = await request<{ bots: Bot[] }>('botList', {})
    if (!result.bots.length) throw Error('没有找到本机 Bot，请先在 Orca 中创建或启用 Bot。')
    return result.bots
  }
  async function choose() {
    if (!menu.hidden) return close()
    const token = ++menuRequest
    menu.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    menu.replaceChildren(status('正在读取 Bot…'))
    try {
      const list = await bots()
      if (!current() || token !== menuRequest) return
      const entries = list.map(bot => {
        const ambiguous = list.some(other => bot.name === other.name && bot.id !== other.id)
        const label = bot.name + (ambiguous ? ' · ' + bot.id.slice(0, 8) : '') + (bot.paused ? '（已暂停）' : '')
        const entry = button(label, () => select(bot), 'quiet')
        entry.disabled = bot.paused
        entry.setAttribute('aria-pressed', String(selected ? selected.id === bot.id : !ambiguous && bot.name === lead))
        return entry
      })
      menu.replaceChildren(...entries)
      entries.find(item => !item.disabled && item.getAttribute('aria-pressed') === 'true')?.focus()
    } catch (error) {
      if (token === menuRequest) menu.replaceChildren(warning(describe(error)))
    }
  }
  group.addEventListener('focusout', e => {
    if (!(e.relatedTarget instanceof Node) || !group.contains(e.relatedTarget)) close()
  })
  group.addEventListener('keydown', e => {
    if (!menu.hidden && e.key === 'Escape') {
      e.stopPropagation()
      close()
      toggle.focus()
    }
  })
  async function deliver() {
    if (!current() || busy) return
    close()
    busy = true
    update()
    let sending = false
    const started = revision
    try {
      const target = project ? { epoch: project.ctx.settings.epoch, ...project.snapshot() } : {}
      if (!selected) {
        feedback.replaceChildren(status('正在核对研发主管…'))
        const matches = (await bots()).filter(bot => bot.name === lead)
        if (!current()) return
        if (matches.length !== 1 || matches[0].paused)
          throw Error('找不到唯一可用的研发主管，请从下拉菜单选择 Bot。')
        selected = matches[0]
      }
      if (started !== revision) throw Error('本轮已变化，请核对后重新发送。')
      project?.snapshot() // Check for edits while resolving the default bot.
      const reopen = opened.has(selected.id)
      feedback.replaceChildren(status(reopen ? '正在打开会话…' : '正在发送给' + selected.name + '…'))
      sending = !reopen
      const result = await request<Receipt>(reopen ? 'botOpen' : 'botSend', {
        ...target, archiveId, botId: selected.id, botName: selected.name,
      })
      // Once admitted (or uncertain), further clicks can only reopen this chat.
      if (started !== revision || !current()) return
      project?.sealed()
      opened.add(selected.id)
      const state = result.status === 'queued' ? 'Orca 已接收，正在排队。' : 'Orca 已接收。'
      if (result.status === 'unknown') feedback.replaceChildren(warning(result.message || '发送回执待核实，请打开会话检查。'))
      else if (!result.opened) feedback.replaceChildren(warning(result.message || state + '请重新打开会话。'))
      else feedback.replaceChildren(status(result.message || (reopen ? '已打开会话。' : state + '已打开会话。')))
    } catch (error) {
      const message = describe(error)
      if (started !== revision || !current()) return
      if (selected && sending && message.includes('未及时返回')) opened.add(selected.id)
      feedback.replaceChildren(warning(message))
    } finally {
      busy = false
      update()
    }
  }
  update()
  return { group, roundChanged: () => { ++revision; opened.clear(); feedback.replaceChildren(); update() } }
}
