import { callOrca, locateWorkspace, type Workspace, type WorkspaceOptions } from './workspace'

export type WorkerReceipt = {
  status: 'accepted' | 'unknown'
  worker?: { kind: 'structured' | 'terminal'; id: string; workspace: string; title?: string }
}
type Launch = {
  outcome?: { kind?: string; sessionId?: string; handle?: string }
  worktreeId?: string
  prompt?: { outcome?: string }
}
const identifier = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(s)

// Use an ordinary agent tab in this workspace. A supervised orchestration Run
// would need a coordinator and a separate sender, neither of which is needed here.
export function directWorker(options: WorkspaceOptions) {
  const call = <T>(args: string[], phase: string) => callOrca(options, args, phase) as Promise<T>
  async function prepare(root: string) {
    const ws = await locateWorkspace(root, {cli: options.cli, register: true})
    if (!ws.selector) throw Error('未能核实本机工作区。')
    const {agents} = await call<{agents: {id: string}[]}>(
      ['agent','installed','--worktree',ws.selector], '检查 Codex')
    if (!Array.isArray(agents) || !agents.some(agent => agent?.id === 'codex'))
      throw Error('当前项目没有可用的 Codex。请检查 Orca 的智能体设置，或选择其他交办方式。')
    return ws
  }

  // The caller must commit the pending receipt before this single launch.
  async function launch(ws: Workspace, prompt: string): Promise<WorkerReceipt> {
    const result = await call<Launch & {launch?: Launch}>([
      'agent','launch','--agent','codex','--worktree',ws.selector!,'--focus','--prompt',prompt,
    ], '启动开发 Worker')
    const {outcome, prompt: delivery, worktreeId} = result.launch ?? result
    if ([worktreeId, result.worktreeId].some(id => id !== undefined && id !== ws.id)) return {status:'unknown'}
    if (!outcome) return {status:'unknown'}
    const {kind} = outcome
    if (kind !== 'structured' && kind !== 'terminal') return {status:'unknown'}
    const id = kind === 'structured' ? outcome.sessionId : outcome.handle
    if (!identifier(id) || (kind === 'terminal' && !id.startsWith('term_'))) return {status:'unknown'}
    const confirmed = delivery?.outcome === (kind === 'structured' ? 'journaled' : 'handed-to-terminal')
    return {status:confirmed ? 'accepted' : 'unknown', worker:{kind,id,workspace:ws.id}}
  }

  async function name(worker: NonNullable<WorkerReceipt['worker']>, title: string) {
    if (worker.kind !== 'structured') return
    const r = await call<{sessionId: string}>(['chat','rename','--session',worker.id,'--name',title], '命名开发会话')
    if (r.sessionId === worker.id) worker.title = title
  }

  async function view(root: string, receipt: WorkerReceipt) {
    const {worker,status} = receipt
    const state = status === 'unknown' ? '直接开发回执待核实。' : '本轮已交给开发 Worker。'
    let opened = false
    let location = '请在本单工作区核对原会话。'
    if (worker && identifier(worker.id)) {
      const ws = await locateWorkspace(root, {cli:options.cli}).catch(() => undefined)
      if (ws && ws.id === worker.workspace) {
        if (worker.kind === 'terminal' && worker.id.startsWith('term_')) {
          const r = await call<{focus: {navigated: boolean}}>(
            ['terminal','switch','--terminal',worker.id], '查看开发终端').catch(() => undefined)
          opened = r?.focus?.navigated === true
          location = opened ? '已切到开发终端。' : '请核对本单终端 ' + worker.id + '。'
        } else if (worker.kind === 'structured') {
          // Orca cannot focus a specific non-Bot chat. Reveal the verified
          // workspace and identify the original tab; never launch a replacement.
          const r = await options.host?.host.call('workspace.open',{workspaceId:ws.id})
            .catch(() => undefined) as {opened?: boolean} | undefined
          opened = r?.opened === true
          location = (opened ? '已打开项目，' : '请在本单项目中') +
            (worker.title ? '查看「' + worker.title + '」。' : '核对会话 ' + worker.id + '。')
        }
      }
    }
    return {opened,status,message:state + location + '未重复派工。'}
  }
  return {prepare, launch, name, view}
}
