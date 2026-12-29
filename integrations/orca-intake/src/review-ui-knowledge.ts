import { button, checkbox, el, field, fold, hint, input, stamp, warning } from './inbox-dom'
import { kinds, option, pair, sameSite, today } from './review-ui-fields'
import type { KnowledgeEntry, ReviewView, Site, SpecDraft } from './review-types'

type Change = (action: 'knowledgeImport' | 'knowledgeRestore', params: object, destination: HTMLElement) => void

export function knowledge(view: ReviewView, draft: SpecDraft, change: Change) {
  const entries = view.entries.filter(entry => sameSite(entry, draft))
  const panel = fold('本院资料 · ' + entries.length)
  panel.dataset.section = 'knowledge'
  panel.classList.add('rv-knowledge')
  const actor = input('资料维护人', draft.confirmedBy, '本次登记或恢复的负责人')
  const key = input('资料编号', '', '例如 CONSULT_EXPORT')
  const revision = input('资料修订号', '1', '', 'number')
  revision.min = '1'
  const title = input('资料标题')
  const kind = el('select', 'ib-input')
  kind.setAttribute('aria-label', '资料类别')
  kind.append(...Object.entries(kinds).map(([value, label]) => option(label, value)))
  const source = input('资料出处', '', '版本说明或核实记录所在位置')
  const checkedAt = input('核实日期', today(), '', 'date')
  const validUntil = input('有效期至', '', '', 'date')
  const content = el('textarea', 'ib-input')
  content.setAttribute('aria-label', '资料内容')
  content.rows = 3
  content.placeholder = '仅记录脱敏规则、适用条件或核实结果'
  const retired = checkbox('废弃本条资料，保留历史')
  const feedback = el('div')

  const entryForm = fold('登记或更新一条资料')
  entryForm.dataset.section = 'entry-form'
  const site = (): Site => ({ hospital: draft.hospital, campus: draft.campus.trim(), version: draft.version.trim() })
  function valid(destination: HTMLElement) {
    if (!draft.version.trim() || !actor.value.trim()) {
      destination.replaceChildren(warning(!draft.version.trim() ? '先填写本院版本。' : '请填写资料维护人。'))
      if (!actor.value.trim()) actor.focus()
      return false
    }
    return true
  }
  function revise(entry: KnowledgeEntry) {
    entryForm.open = true
    key.value = entry.key
    revision.value = String(entry.revision + 1)
    kind.value = entry.kind
    title.value = entry.title
    source.value = entry.source
    content.value = entry.content
    checkedAt.value = entry.checkedAt
    validUntil.value = entry.validUntil
    retired.field.checked = entry.retired
    feedback.replaceChildren()
    key.focus()
  }
  const save = button('登记资料', () => {
    if (!valid(feedback)) return
    if (!Number.isSafeInteger(revision.valueAsNumber) || revision.valueAsNumber < 1 || !validUntil.value || !checkedAt.value) {
      feedback.replaceChildren(warning('请填写正整数修订号、核实日期及有效期。'))
      return
    }
    const entry: KnowledgeEntry = {
      ...site(), title: title.value.trim(), source: source.value.trim(), content: content.value.trim(),
      kind: kind.value as KnowledgeEntry['kind'], checkedAt: checkedAt.value, validUntil: validUntil.value,
      key: key.value.trim(), revision: revision.valueAsNumber, retired: retired.field.checked,
    }
    change('knowledgeImport', { entry, actor: actor.value.trim() }, feedback)
  }, 'secondary', 'plus')
  entryForm.append(pair(field('资料编号', key), field('修订号', revision)),
    pair(field('标题', title), field('类别', kind)), field('出处', source),
    pair(field('核实日期', checkedAt), field('有效期至', validUntil)),
    field('内容', content), retired.line, feedback, save)

  panel.append(hint('资料按医院、院区和版本分开。手册和标准配置只能作为参考。'),
    field('资料维护人', actor))
  for (const entry of entries) {
    const state = entry.retired ? '已废弃' : entry.validUntil < today() ? '已过期' : entry.checkedAt > today() ? '未生效' : kinds[entry.kind]
    const info = fold(entry.title + ' · v' + entry.revision + ' · ' + state)
    info.append(hint([entry.key, entry.source, entry.checkedAt + ' 至 ' + entry.validUntil].join(' · ')),
      el('p', 'rv-rule', entry.content), button('基于此版更新', () => revise(entry), 'link'))
    panel.append(info)
  }
  panel.append(entryForm)
  if (view.events.length) {
    const eventLog = fold('资料变更记录 · ' + view.events.length)
    eventLog.dataset.section = 'events'
    const targets: ReviewView['events'] = []
    for (const event of view.events) {
      const action = event.action === 'restore' ? '恢复自 v' + event.from : event.action === 'retire' ? '废弃' : '登记'
      eventLog.append(hint([event.key + ' v' + event.revision, action, event.actor, stamp(event.at)].join(' · ')))
      const active = entries.find(e => e.key === event.key)
      if (active && active.revision > event.revision) targets.push(event)
    }
    if (targets.length) {
      const previous = el('select', 'ib-input')
      previous.setAttribute('aria-label', '选择资料历史版本')
      previous.append(option('选择要恢复的旧版', ''), ...targets.map((event, i) =>
        option(event.key + ' v' + event.revision + ' · ' + stamp(event.at), String(i))))
      const restoreMessage = el('div')
      const restore = button('确认恢复旧版', () => {
        if (previous.value === '' || !valid(restoreMessage)) return
        const target = targets[Number(previous.value)]
        change('knowledgeRestore', {
          site: site(), entryKey: target.key, revision: target.revision, actor: actor.value.trim(),
        }, restoreMessage)
      }, 'secondary')
      restore.disabled = true
      previous.addEventListener('change', () => { restore.disabled = previous.value === '' })
      eventLog.append(field('恢复到旧版内容', previous, '恢复会登记为新修订，原来的记录继续保留。'), restoreMessage, restore)
    }
    panel.append(eventLog)
  }
  return panel
}
