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
    legacy: HTMLElement
    version?: number
  }
}

const worker = '开发 Worker'
const directRole = '由一个 Codex Worker 读取需求说明和本轮补充说明，直接修改代码并自测'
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
  menu.setAttribute('aria-label', '交办方式')
  // Direct development has no Bot ID. A real Bot named "direct" must keep
  // its own selection and receipt, even after switching between modes.
  let selected: Bot | undefined
  let busy = false
  let menuRequest = 0
  let revision = 0
  const opened = new Set<string | undefined>()
  const send = button('发送给' + worker, () => {
    if (project) void project.ctx.report(deliver)
    else void deliver()
  }, 'ib-bot-send', 'send')
  const toggle = button('', choose, 'ib-bot-choose', 'arrow')
  toggle.title = '选择交办方式'
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', 'false')
  group.append(send, toggle, menu)
  const current = () => group.isConnected && (!project || project.ctx.current())
  if (project) {
    const check = button('核对旧交办', () => project.ctx.report(async () => {
      feedback.replaceChildren(status('正在核对旧版回执…'))
      try {
        const result = await request<{ matched: number }>('botReceipts', {
          epoch: project.ctx.settings.epoch, archiveId, version: project.version,
        })
        if (!current()) return
        project.sealed()
        feedback.replaceChildren(status(result.matched ? '已核对旧版回执，未发送消息。' :
          '未找到当前 Bot 的旧版回执，未发送消息。'))
      } catch (error) {
        if (current()) feedback.replaceChildren(warning(describe(error)))
      }
    }), 'link')
    check.title = '按本机 Bot 列表核对本单旧版回执，不会打开会话或发送消息'
    project.legacy.append(check)
  }
  function update() {
    const name = selected?.name ?? worker
    const reopen = opened.has(selected?.id)
    const label = !reopen ? '发送给' + name : selected ? '打开' + name + '会话' : '查看开发 Worker'
    send.querySelector('span')!.textContent = label
    send.setAttribute('aria-label', label)
    const scope = project ? '发送当前项目路径和本轮材料位置' : '仅发送隔离的练习项目，不含所选文件'
    if (selected) {
      const role = Object.hasOwn(roles, name) ? roles[name] : '按该 Bot 的职责处理'
      send.title = reopen ? label + '，不会重复派工' : scope + '，由' + name + role + '，并打开会话。'
    } else {
      send.title = reopen ? '查看本轮已交办的开发 Worker，尝试切换到对应工作区或终端，不会重复发送。' : scope + '，' + directRole + '。'
    }
    send.disabled = toggle.disabled = busy
  }
  function close() {
    ++menuRequest
    menu.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
  }
  function select(bot?: Bot) {
    selected = bot
    close()
    feedback.replaceChildren()
    update()
    send.focus()
  }
  async function choose() {
    if (!menu.hidden) return close()
    const token = ++menuRequest
    menu.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    const direct = button('直接开发（单 Worker）', () => select())
    direct.title = directRole
    direct.setAttribute('aria-pressed', String(!selected))
    const loading = status('正在读取 Bot…')
    menu.replaceChildren(direct, loading)
    if (!selected) direct.focus()
    try {
      const { bots: list } = await request<{ bots: Bot[] }>('botList', {})
      if (!current() || token !== menuRequest) return
      if (!list.length) {
        loading.textContent = '没有找到本机 Bot，仍可直接开发。要协作，请打开「设置 → 三 Bot 协作」。'
        return
      }
      const entries = list.map(bot => {
        const ambiguous = list.some(other => bot.name === other.name && bot.id !== other.id)
        const name = bot.name === '研发主管' ? '研发主管（Spec 协作）' : bot.name
        const label = name + (ambiguous ? ' · ' + bot.id.slice(0, 8) : '') + (bot.paused ? '（已暂停）' : '')
        const entry = button(label, () => select(bot), 'quiet')
        entry.disabled = bot.paused
        entry.setAttribute('aria-pressed', String(selected?.id === bot.id))
        return entry
      })
      loading.replaceWith(...entries)
      entries.find(item => !item.disabled && item.getAttribute('aria-pressed') === 'true')?.focus()
    } catch (error) {
      if (token === menuRequest) loading.replaceWith(warning(describe(error)))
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
    const id = selected?.id
    try {
      const target = project ? { epoch: project.ctx.settings.epoch, ...project.snapshot() } : {}
      const route = selected ? { botId: selected.id, botName: selected.name } : { mode: 'direct' }
      const reopen = opened.has(id)
      const checking = selected ? '正在打开会话…' : '正在查看开发 Worker…'
      feedback.replaceChildren(status(reopen ? checking : '正在发送给' + (selected?.name ?? worker) + '…'))
      sending = !reopen
      const result = await request<Receipt>(reopen ? 'botOpen' : 'botSend', {
        ...target, archiveId, ...route,
      })
      // Once admitted (or uncertain), further clicks only inspect the original target.
      if (started !== revision || !current()) return
      project?.sealed()
      opened.add(id)
      const state = result.status === 'queued' ? 'Orca 已接收，正在排队。' : 'Orca 已接收。'
      if (!selected) {
        const fallback = result.status === 'unknown' ? '发送回执待核实，请查看开发 Worker。' :
          !result.opened ? state + '请点击「查看开发 Worker」核对。' : reopen ? '已核对开发 Worker，未重复发送。' : state
        const render = result.status === 'unknown' || !result.opened ? warning : status
        feedback.replaceChildren(render(result.message || fallback))
      } else if (result.status === 'unknown') feedback.replaceChildren(warning(result.message || '发送回执待核实，请打开会话检查。'))
      else if (!result.opened) feedback.replaceChildren(warning(result.message || state + '请重新打开会话。'))
      else feedback.replaceChildren(status(result.message || (reopen ? '已打开会话。' : state + '已打开会话。')))
    } catch (error) {
      const message = describe(error)
      if (started !== revision || !current()) return
      if (sending && message.includes('未及时返回')) opened.add(id)
      feedback.replaceChildren(warning(message))
    } finally {
      busy = false
      update()
    }
  }
  update()
  return { group, roundChanged: () => { ++revision; opened.clear(); feedback.replaceChildren(); update() } }
}
