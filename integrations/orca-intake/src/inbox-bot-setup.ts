import { request } from './bridge'
import { button, describe, el, field, fold, hint, icon, status, warning } from './inbox-dom'

const names = ['研发主管', '需求分析师', '质量验收工程师']
const labels = { ready: '已就绪', missing: '未创建', blocked: '需处理', change: '待配置' }
type Setup = {
  stamp: string
  roles: { name: string; state: keyof typeof labels; detail: string }[]
  codex: boolean
  backup?: string
}

function creationGuide(missing: string[]) {
  const guide = el('div', 'ib-fields')
  const list = missing.join('、')
  const prompt = el('textarea', 'ib-input')
  prompt.setAttribute('aria-label', '创建 Bot 提示')
  prompt.readOnly = true
  prompt.rows = 5
  prompt.value = '请用 orca bot create --offer 逐个提议创建本机 Codex Bot，名称为' + list +
    '。每张卡由我本人批准。跳过已有的同名 Bot，不修改已有配置，不发送任务。'
  const feedback = status('')
  const copy = button('复制创建提示', async () => {
    try {
      await navigator.clipboard.writeText(prompt.value)
      feedback.textContent = '已复制，粘贴到已有 Bot 的对话中即可。'
    } catch {
      prompt.focus()
      prompt.select()
      feedback.textContent = '已全选，请按 Ctrl+C 复制。'
    }
  }, 'link')
  guide.append(hint('在 Orca 左栏 Bots 点「+」，用本机 Codex 分别新建' + list + '。名称须一致，创建后点「重新检查」。'),
    field('已有 Bot 也可用这段提示', prompt, '请逐张批准创建卡片。插件不会自动发消息。'), copy, feedback)
  return guide
}

export function botSetupButton(container: HTMLElement, settings: () => void) {
  return button('配置三 Bot 协作', () => {
    settings()
    const group = container.querySelector<HTMLDetailsElement>('.ib-bot-setup')
    if (!group) return
    group.open = true
    group.querySelector('summary')?.focus()
    group.scrollIntoView?.({ block: 'start' })
  }, 'secondary', 'gear')
}

export function botSetupPane(): HTMLElement {
  const result = el('div', 'ib-fields')
  const backup = hint('')
  backup.hidden = true
  const check = button('重新检查', () => run(), 'secondary', 'refresh')
  const group = fold('三 Bot 协作', result, backup, check)
  group.classList.add('ib-bot-setup')
  group.addEventListener('toggle', () => {
    if (group.open) void run()
  })

  async function run(stamp?: string) {
    if (check.disabled || !group.isConnected) return
    check.disabled = true
    result.replaceChildren(status(stamp ? '正在备份并应用配置…' : '正在检查本机 Bot…'))
    try {
      const info = stamp
        ? await request<Setup>('botSetupApply', { stamp })
        : await request<Setup>('botSetupCheck', {})
      if (info.backup) {
        backup.hidden = false
        backup.textContent = '最近备份 · ' + info.backup
      }
      const { roles, codex } = info
      if (roles.length !== names.length || !names.every(name => roles.some(role => role.name === name))) {
        throw Error('角色清单不完整，请重新检查。')
      }
      const rows = el('div', 'results')
      for (const role of roles) {
        const ready = role.state === 'ready'
        const row = el('div', 'check ' + (ready ? 'passed' : 'attention'))
        row.append(icon(ready ? 'check' : 'alert'), el('strong', '', role.name),
          el('span', '', labels[role.state]), el('p', '', role.detail))
        rows.append(row)
      }
      result.replaceChildren(codex ? hint('已检测到 Codex CLI，首次使用请确认已登录。')
        : warning('未检测到 Codex CLI。请先在 Orca 配置并登录 Codex。'), rows)
      const missing = roles.filter(role => role.state === 'missing').map(role => role.name)
      if (missing.length) result.append(creationGuide(missing))
      if (roles.every(role => role.state === 'ready')) {
        result.append(status('三个角色已就绪。登录 Codex 后，打开「本地练习」→ DEMO-01，点发送按钮旁的箭头选「研发主管（Spec 协作）」。'))
      } else if (info.stamp && roles.every(role => role.state === 'ready' || role.state === 'change')) {
        const apply = button('备份并应用配置', () => {
          if (apply.isConnected) void run(info.stamp)
        }, 'primary')
        result.append(warning('将先备份，再替换待配置的同名 Bot 的 SOUL.md 和专属技能 SKILL.md。'), apply)
      }
    } catch (error) {
      result.replaceChildren(warning(describe(error)))
    } finally {
      check.disabled = false
    }
  }
  return group
}
