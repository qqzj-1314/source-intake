import { button, checkbox, describe, el, field, hint, input, warning } from './inbox-dom'
import { pendingFiles } from './prepare-ui-paste'
import { pullPath } from './pull-path'
import type { PreparationView } from './prepare-types'
import type { Submit } from './prepare-ui-files'

function paths(files: string[]) {
  const list = el('div', 'pr-pull-paths')
  for (const file of files) list.append(el('code', '', file))
  return list
}

// This selection lives only in the mounted case. The worker owns pairing
// credentials, source bytes and the identity of any interrupted request.
export function pullPanel() {
  let targets: PreparationView['pullTargets']
  let targetId = ''
  let prefix = 'imedical/web'
  let file: string | undefined
  let all = false

  function choose(name: string) {
    file = name
    all = false
  }

  function receive(view: PreparationView) {
    if (view.pullTargets) {
      targets = view.pullTargets
      if (!targets.some(x => x.id === targetId)) targetId = ''
    }
    if (file && view.local.some(x => x.file === file)) file = undefined
    if (pendingFiles(view).length < 2) all = false
  }

  function render(view: PreparationView, submit: Submit) {
    const box = el('section', 'pr-pull')
    const task = view.pullPending
    if (task) {
      box.append(el('strong', '', '待收取 · ' + task.label), paths(task.files),
        hint('仅核实原任务，收取完成前不会再次提交。'),
        button('继续收取', () => {
          if (box.isConnected) submit('preparePullResume', { task: task.task })
        }, 'secondary', 'refresh'))
      return box
    }
    const select = el('select', 'ib-input')
    select.setAttribute('aria-label', '已绑定医院')
    const empty = el('option', '', !targets ? '请读取已绑定医院' :
      targets.length ? '请选择医院和设备' : '未找到配对设备，请在本机收件工具中核对')
    empty.value = ''
    select.append(empty)
    for (const t of targets || []) {
      const state = (t.online ? '在线' : '离线') + (t.matches ? ' · 本单医院' : '')
      const option = el('option', '', t.label + ' · ' + state)
      option.value = t.id
      option.disabled = !t.online
      select.append(option)
    }
    select.value = targetId
    select.disabled = !targets?.length
    const top = el('div', 'ib-line')
    top.append(field('已绑定医院', select), button('刷新医院', () => {
      if (box.isConnected) submit('preparePullTargets', {})
    }, 'link', 'refresh'))
    const note = el('div')
    const pending = pendingFiles(view)
    if (file === undefined) file = pending[0] || ''
    const picker = el('select', 'ib-input')
    picker.setAttribute('aria-label', '拉取待补文件')
    for (const name of [...pending, '']) {
      const option = el('option', '', name || '自填文件名')
      option.value = name
      picker.append(option)
    }
    picker.value = pending.includes(file) ? file : ''
    const group = el('div', 'ib-line')
    const every = checkbox('拉取全部待补（' + pending.length + ' 个）', all)
    if (pending.length) group.append(field('待补文件', picker))
    if (pending.length > 1) group.append(every.line)
    const filename = input('拉取文件名', file, '例如 csp/List.csp、List.js、web.List.cls')
    filename.maxLength = 360
    const manual = field('拉取文件名', filename)
    const web = input('Web 前缀', prefix, '例如 imedical/web')
    web.maxLength = 360
    const webField = field('Web 前缀', web)
    const preview = el('div')
    const actions = el('div', 'ib-line pr-actions')
    const start = button('拉取源码', () => {
      if (box.isConnected && !start.disabled) submit('preparePull', { targetId, files: selection(), prefix })
    }, 'secondary', 'arrow')
    actions.append(hint('拉取后加入源码清单，可先预览，确认导入才写入项目。'), start)
    box.append(top, note, group, manual, webField, preview, actions)

    function selection() {
      return all ? pending : file?.trim() ? [file.trim()] : []
    }
    function update() {
      const target = targets?.find(x => x.id === targetId)
      note.replaceChildren()
      if (target && !target.online) {
        note.append(warning('设备当前离线，请上线后刷新医院。'))
      } else if (target) {
        note.append(hint('需求归属「' + view.handle.hospital + '」 · 源码取自「' + target.label + '」'))
      } else if (targets?.length) {
        note.append(hint(targets.some(x => x.online)
          ? '可选择任意已绑定的在线医院，需求仍归属「' + view.handle.hospital + '」。'
          : '当前没有在线设备，请检查院端服务后刷新医院。'))
      }
      const names = selection()
      manual.hidden = all || !!picker.value
      picker.disabled = all
      webField.hidden = !!names.length && names.every(name => /\.cls$/i.test(name))
      start.disabled = true
      if (!names.length) return preview.replaceChildren()
      try {
        const requested = names.map(name => pullPath(name, prefix))
        if (new Set(requested.map(name => name.normalize('NFKC').toLowerCase())).size !== requested.length)
          throw Error('多个文件对应同一院端路径，请核对清单。')
        if (names.some(n => view.local.some(f => f.file.toLowerCase() === n.toLowerCase())))
          throw Error('清单已有同名文件，请先核对，确需重取时移除原选择。')
        if (view.local.length + names.length > 40) throw Error('加入后将超过 40 个文件，请先分批导入。')
        preview.replaceChildren(hint('实际请求路径 · ' + requested.length + ' 个文件'), paths(requested))
        start.disabled = !target?.online
      } catch (err) {
        preview.replaceChildren(warning(describe(err)))
      }
    }
    select.addEventListener('change', () => { targetId = select.value; update() })
    picker.addEventListener('change', () => {
      if (!picker.value) filename.value = file || ''
      file = picker.value || filename.value
      update()
      if (!picker.value) filename.select()
    })
    every.field.addEventListener('change', () => { all = every.field.checked; update() })
    filename.addEventListener('input', () => { file = filename.value; update() })
    web.addEventListener('input', () => { prefix = web.value.trim(); update() })
    update()
    return box
  }
  return { render, choose, receive, loaded: () => !!targets }
}
