import { button, el, field, hint } from './inbox-dom'
import type { Plan } from './locator-types'
import type { PreparationView } from './prepare-types'
import { pendingTask } from './prepare-ui-batches'

export type RemoteAction = 'prepareStart' | 'prepareTargets' | 'prepareBind'

export function remotePanel(data: PreparationView, plan: Plan, choosing: boolean, close: () => void,
    run: (action: RemoteAction, payload: object) => void, jump: (id: string) => void) {
  const panel = el('div', 'pr-remote')
  const previous = data.batches.find(pendingTask) ?? data.batches.find(batch =>
    batch.kind === 'hospital' && batch.planId === plan.id)
  if (previous) {
    const line = el('div', 'ib-line')
    line.append(hint(pendingTask(previous) ? '上次任务结果待核实，先查原任务。' : '此清单已有取码记录。'),
      button('查看原批次', () => jump(previous.id), 'link'))
    panel.append(line)
    return panel
  }
  const { hospital, campus, version } = plan.site
  panel.append(hint([hospital, campus, version].filter(Boolean).join(' · ')))
  const targets = () => run('prepareTargets', {})
  if (choosing) {
    const bar = el('div', 'ib-line')
    bar.append(button('刷新设备', targets, 'link', 'refresh'), button('取消选择设备', close, 'quiet'))
    panel.append(bar)
    if (!data.targets.length) {
      panel.append(hint('本院当前没有可选设备。可先建档或从本地补入。'))
      return panel
    }
    const select = el('select', 'ib-input')
    select.setAttribute('aria-label', '配对设备')
    const blank = el('option', '', '选择本院已授权的设备')
    blank.value = ''
    select.append(blank)
    for (const target of data.targets) {
      const label = [target.label, target.environment, target.namespace, target.online ? '在线' : '离线'].filter(Boolean)
      const option = el('option', '', label.join(' · '))
      option.value = target.id
      select.append(option)
    }
    const pick = button('记住设备', () => {
      if (!pick.disabled && select.value) run('prepareBind', { targetId: select.value })
    }, 'secondary', 'check')
    pick.disabled = true
    const status = hint('')
    select.addEventListener('change', () => {
      const chosen = data.targets.find(item => item.id === select.value)
      pick.disabled = !chosen
      status.textContent = chosen && !chosen.online ? '设备当前离线，可先建档，待设备上线后再取。' : ''
    })
    panel.append(field('配对设备', select, '仅记住本院当前版本、院区和目录下的选择。'), status, pick)
  } else {
    const tools = el('div', 'ib-line')
    if (data.targetId) {
      tools.append(hint(data.targetLabel || '已记住本院设备'), button('更换设备', targets, 'link'))
      const text = (data.handle.archiveId ? '取 ' : '建档并取 ') + plan.files.length + ' 个文件'
      const submit = button(text, () => run('prepareStart', {
        reviewDigest: plan.reviewDigest, planId: plan.id, targetId: data.targetId,
      }), 'primary pr-main', 'arrow')
      const actions = el('div', 'ib-line pr-actions')
      const offline = data.targets.find(item => item.id === data.targetId)?.online === false
      actions.append(hint(offline ? '设备离线时保留档案，稍后可继续。' : '只读取已确认的文件，不交给模型。'), submit)
      panel.append(tools, actions)
    } else {
      tools.append(hint('尚未选择设备，也可先建档或本地补入。'), button('查看配对设备', targets, 'link'))
      panel.append(tools)
    }
  }
  return panel
}
