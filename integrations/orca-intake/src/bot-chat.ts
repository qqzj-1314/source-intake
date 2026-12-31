import { randomUUID } from 'node:crypto'
import { callOrca, type WorkspaceOptions } from './workspace'

export type Bot = { id: string; name: string; paused: boolean }
export type Admission = { status: 'accepted' | 'queued' | 'unknown'; requestId?: string }
const identifier = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(s)
const wrong = () => Error('未能核实所选 Bot 的专属会话。请在 Orca 核对账号与原会话，不会改发到 Home。')

export function botRuntime(options: WorkspaceOptions) {
  const call = <T>(args: string[], phase: string) => callOrca(options, args, phase) as Promise<T>
  async function list() {
    const {bots} = await call<{bots: Bot[]}>(['bot','list'], '读取 Bot')
    if (!Array.isArray(bots) || bots.some(b => !identifier(b?.id) || typeof b.name !== 'string' ||
        !b.name.trim() || /[\x00-\x1f]/.test(b.name) || typeof b.paused !== 'boolean') ||
        new Set(bots.map(b => b.id)).size !== bots.length) throw wrong()
    return bots.map(({id,name,paused}) => ({id,name,paused}))
  }

  async function verify(bot: Bot, id: string) {
    type Chat = {id: string; home: boolean; closed: boolean}
    const r = await call<{bot: string; chats: Chat[]}>(['bot','chats','--bot',bot.id,'--all'], '核对专属会话')
    const hits = r.chats?.filter(c => c.id === id)
    if (!identifier(id) || r.bot !== bot.name || hits?.length !== 1 || hits[0].home !== false ||
        typeof hits[0].closed !== 'boolean') throw wrong()
    return hits[0]
  }

  async function open(bot: Bot, id: string) {
    const r = await call<{bot: string; chatId: string; sessionId: string; focused: boolean}>(
      ['bot','chats','open',id,'--bot',bot.id,'--focus'], '打开专属会话')
    return r.bot === bot.name && r.chatId === id && r.sessionId === id && r.focused === true
  }

  // --chat new requires a real sender. Use only our own new, idle terminal.
  // The bootstrap contains no case data. The actual task is sent as a user
  // message after checking the new chat belongs to the selected local bot.
  async function create(bot: Bot, selector: string, title: string) {
    const result = await call<{terminal: {handle: string}}>(
      ['terminal','create','--worktree',selector,'--title','我的需求 · 建立会话'], '建立发件终端')
    const handle = result.terminal?.handle
    if (!identifier(handle) || !handle.startsWith('term_')) throw wrong()
    try {
      const subject = '我的需求 · ' + randomUUID().slice(0, 12)
      const r = await call<{message: {from_handle: string; to_handle: string; subject: string}}>(
        ['orchestration','send','--from',handle,'--to','bot:'+bot.id,'--chat','new','--type','handoff',
          '--subject',subject,'--body','插件正在建立独立会话。仅等待用户在此会话发送任务，无需回复发件终端。请勿读取资料、派工或写入记忆。','--full'],
        '建立专属会话')
      const m = r.message
      const id = /^orca_session_id:([a-z0-9_-]+)$/i.exec(m?.to_handle)?.[1]
      if (!id || m.from_handle !== handle || m.subject !== subject) throw wrong()
      if ((await verify(bot,id)).closed) throw wrong()
      // Renaming is cosmetic. Routing always uses the receipt, never the title.
      await call(['chat','rename','--session',id,'--name',title], '命名会话').catch(() => undefined)
      return id
    } finally {
      await call(['terminal','close','--terminal',handle], '收起发件终端').catch(() => undefined)
    }
  }

  async function send(id: string, text: string): Promise<Admission> {
    type Result = {status: string; receipt: {kind: string; orcaSessionId: string; requestId: string;
      delivery: string; chat: {sessionId: string}}}
    const result = await call<Result>(['agent','send','orca_session_id:'+id,text], '发送需求')
    const r = result.receipt
    if (result.status !== 'accepted' || r?.kind !== 'chat' || !identifier(r.requestId) ||
        r.orcaSessionId !== id || r.chat?.sessionId !== id ||
        !['admitted_submitted','admitted_queued'].includes(r.delivery)) return {status:'unknown'}
    return {status:r.delivery === 'admitted_queued' ? 'queued' : 'accepted', requestId:r.requestId}
  }
  return {list, verify, create, send, open}
}
