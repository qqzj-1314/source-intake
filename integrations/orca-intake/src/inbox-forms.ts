import type { CaseRow, Settings } from './case-types'
import { botSetupPane } from './inbox-bot-setup'
import { button, call, checkbox, describe, el, field, fold, hint, icon, input, pane, status, warning, type Context } from './inbox-dom'

export function settingsPane(target: HTMLElement, ctx: Context, saved: (result: Settings) => void, message = '') {
  const { article, footer, feedback } = pane(target, '接单设置', ctx.back)
  const prefs = ctx.settings
  const acceptor = input('BOS 接受人', prefs.acceptor, '按 BOS 中的姓名填写')
  const account = input('账号别名', prefs.account, '本机')
  const baseDir = input('建档根目录', prefs.baseDir, '请选择可写的本地目录')
  const token = input('BOS 令牌', '', prefs.hasToken ? '已配置，留空保留' : 'IMEDWAY_BOS_TOKEN', 'password')
  const gateway = input('网关密钥', '', prefs.hasGateway ? '已配置，留空保留' : 'IMEDWAY_GATEWAY_KEY', 'password')
  const clear = checkbox('清除本机密钥库中的两项凭据')
  const userEnv = checkbox('读取 Windows 当前用户的 BOS 环境变量', prefs.useUserEnv === true)
  if (message) article.append(warning(message))
  const pair = el('div', 'ib-pair')
  pair.append(field('BOS 接受人', acceptor, '仅查询此人的待办'), field('账号别名', account, '不同账号的档案分开存放'))
  article.append(pair, field('建档根目录', baseDir, '每家医院一个目录，项目默认用需求标题命名，建档前可以修改。'))

  const secretFields = el('div', 'ib-fields')
  const state = prefs.protected ? '两项凭据请同时填写或同时留空。仅保存在系统密钥库。' : '系统密钥库不可用，不能保存新凭据。'
  secretFields.append(userEnv.line, hint('勾选后优先读取当前用户的 IMEDWAY_GATEWAY_KEY 和 IMEDWAY_BOS_TOKEN。不会改写环境变量或显示密钥。'))
  const ordinary = el('div', 'ib-fields')
  ordinary.append(hint(state))
  if (prefs.fromEnvironment) secretFields.append(hint('检测到运行环境中的凭据。清除本机记录不会清除环境变量。'))
  ordinary.append(field('网关密钥', gateway, 'IMEDWAY_GATEWAY_KEY'), field('BOS 令牌', token, 'IMEDWAY_BOS_TOKEN'))
  secretFields.append(ordinary)
  if (prefs.useUserEnv || !prefs.fromEnvironment && (prefs.hasToken || prefs.hasGateway)) secretFields.append(clear.line)
  function toggleSecrets() {
    ordinary.hidden = userEnv.field.checked
    token.disabled = gateway.disabled = !prefs.protected || clear.field.checked || userEnv.field.checked
    if (token.disabled) token.value = gateway.value = ''
  }
  clear.field.addEventListener('change', toggleSecrets)
  userEnv.field.addEventListener('change', toggleSecrets)
  toggleSecrets()
  const configured = prefs.hasToken && prefs.hasGateway
  const group = fold('BOS 连接 · ' + (configured ? '已配置' : '待配置'), secretFields)
  group.open = !configured
  article.append(botSetupPane(), group)
  const save = button('保存设置', () => ctx.report(async () => {
    if (!!token.value.trim() !== !!gateway.value.trim()) {
      group.open = true
      feedback.replaceChildren(warning('请同时填写网关密钥与 BOS 令牌，或同时留空。'))
      return
    }
    const fields = {
      account: account.value.trim(), acceptor: acceptor.value.trim(), baseDir: baseDir.value.trim(),
      useUserEnv: userEnv.field.checked,
      ...(token.value.trim() && !token.disabled ? { token: token.value.trim() } : {}),
      ...(gateway.value.trim() && !gateway.disabled ? { gateway: gateway.value.trim() } : {}),
      ...(clear.field.checked ? { clearToken: true } : {}),
    }
    token.value = gateway.value = ''
    feedback.replaceChildren(status('正在保存设置…'))
    try {
      const settings = await call<Settings>(ctx, 'saveSettings', fields)
      if (ctx.current()) saved(settings)
    } catch (error) {
      if (ctx.current()) feedback.replaceChildren(warning(describe(error)))
    }
  }), 'primary')
  footer.append(save)
}

export function manualPane(target: HTMLElement, ctx: Context, preview: (result: CaseRow) => void, initial?: CaseRow) {
  const { article, footer, feedback } = pane(target, '手工建档', ctx.back)
  const info = initial?.info
  const number = input('单号', info?.number, '留空自动生成')
  const title = input('需求标题', info?.title, '例如 会诊明细增加会诊人筛选')
  const hospital = input('医院', info?.hospital, '填写医院名称')
  const summary = el('textarea', 'ib-input')
  summary.setAttribute('aria-label', '需求说明')
  summary.value = info?.summary ?? ''
  summary.placeholder = '记录业务范围、原有行为和预期结果'
  summary.rows = 6
  const pair = el('div', 'ib-pair')
  pair.append(field('医院', hospital), field('单号 · 选填', number))
  article.append(field('需求标题', title), pair, field('需求说明', summary), hint('先预览再建档，后续可以关联 BOS 单号。'))
  const next = button('预览档案', () => {
    for (const [control, name] of [[title, '需求标题'], [hospital, '医院']] as const) {
      if (!control.value.trim()) {
        feedback.replaceChildren(warning('请填写' + name + '。'))
        control.focus()
        return
      }
    }
    void ctx.report(async () => {
      feedback.replaceChildren(status('正在准备预览…'))
      try {
        const row = await call<CaseRow>(ctx, 'manual', {
          number: number.value.trim(), title: title.value.trim(),
          summary: summary.value.trim(), hospital: hospital.value.trim(),
        })
        if (ctx.current()) preview(row)
      } catch (error) {
        if (ctx.current()) feedback.replaceChildren(warning(describe(error)))
      }
    })
  }, 'primary')
  footer.append(next)
  title.focus()
}

export async function diagnosticsPane(target: HTMLElement, ctx: Context) {
  const { article, footer } = pane(target, '运行自检', ctx.back)
  const results = el('div', 'results')
  article.append(hint('我的需求 · 本机自检不连接医院，也不调用模型。'), results)
  const again = button('重新检查', run, 'secondary', 'pulse')
  footer.append(again)
  async function run() {
    if (again.disabled) return
    again.disabled = true
    results.replaceChildren(status('正在检查本机环境…'))
    try {
      type Check = { name: string; ok: boolean; detail: string }
      const data = await call<{ checks: Check[] }>(ctx, 'diagnostics')
      if (!ctx.current()) return
      results.replaceChildren(...data.checks.map(item => {
        const row = el('div', 'check ' + (item.ok ? 'passed' : 'attention'))
        row.append(icon(item.ok ? 'check' : 'alert'), el('strong', '', item.name),
          el('span', '', item.ok ? '通过' : '待处理'), el('p', '', item.detail))
        return row
      }))
    } catch (error) {
      if (ctx.current()) results.replaceChildren(warning(describe(error)))
    } finally {
      again.disabled = false
    }
  }
  await run()
}
