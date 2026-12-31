import { button, el, field, hint, input, warning } from './inbox-dom'
import { PASTE_JSON_BYTES, type PreparationView } from './prepare-types'
import type { Submit } from './prepare-ui-files'

const key = (s: string) => s.normalize('NFC').toLowerCase()
export function pendingFiles(view: PreparationView) {
  const staged = new Set(view.local.map(x => key(x.file)))
  return (view.candidates || []).filter(file => !staged.has(key(file)))
}
export function mergeFiles(view: PreparationView, names: string[]) {
  const files = new Map((view.candidates || []).map(file => [key(file), file]))
  for (const name of names) if (!files.has(key(name))) files.set(key(name), name)
  return [...files.values()]
}

// Only filenames and explicitly staged sources go to the Worker. Unsubmitted
// text is kept by this mounted case, including while a file picker is open.
export function pasteDrafts() {
  const drafts = new Map<string, { file: string; text: string }>()
  let selected: string | undefined
  function choose(file?: string) {
    selected = file
  }
  function submitted() {
    drafts.delete(selected || '')
    selected = undefined
  }
  function unfinished() {
    return [...drafts].find(([, draft]) => draft.text.trim())?.[0]
  }
  function render(view: PreparationView, submit: Submit) {
    const box = el('section', 'pr-paste')
    const pending = pendingFiles(view)
    // A disk pick can stage a name for which the user has also typed a draft.
    for (const [name, draft] of drafts)
      if (name && draft.text.trim() && !pending.includes(name)) pending.push(name)
    const editor = el('div')
    const picker = el('select', 'ib-input')
    picker.setAttribute('aria-label', '待补文件')
    if (selected === undefined || selected && !pending.includes(selected)) selected = pending[0] || ''
    if (pending.length) {
      const tools = el('div', 'ib-line')
      const remove = button('移出待补', () => {
        if (selected) submit('prepareCandidates', { files: view.candidates!.filter(file => file !== selected) })
      }, 'quiet')
      tools.append(hint('待补 ' + pending.length + ' 个'), picker, remove)
      box.append(tools)
      for (const name of [...pending, '']) {
        const option = el('option', '', name || '自填文件名')
        option.value = name
        picker.append(option)
      }
      picker.value = selected
      picker.addEventListener('change', () => {
        choose(picker.value)
        edit()
      })
      function edit() {
        remove.hidden = !selected
        fields(remove)
      }
      edit()
    } else fields()
    box.append(editor)
    function fields(remove?: HTMLButtonElement) {
      const name = selected || ''
      const draft = drafts.get(name) || { file: name, text: '' }
      const filename = input('源码文件名', draft.file, '例如 csp/List.csp、List.js、web.List.cls')
      filename.maxLength = 360
      const source = el('textarea', 'ib-input')
      source.setAttribute('aria-label', '源码内容')
      source.spellcheck = false
      source.rows = 7
      source.placeholder = '在这里粘贴一个文件的完整源码（Ctrl + V）'
      source.value = draft.text
      const feedback = el('div')
      const actions = el('div', 'ib-line')
      const add = button('加入源码清单', () => {
        const text = source.value
        if (!text.trim()) {
          feedback.replaceChildren(warning('请先粘贴源码。'))
          return source.focus()
        }
        if (text.length > PASTE_JSON_BYTES || new Blob([JSON.stringify(text)]).size > PASTE_JSON_BYTES) {
          feedback.replaceChildren(warning('单次粘贴内容过大，请保存为文件后选择本地文件。'))
          return
        }
        submit('preparePaste', { file: filename.value.trim(), text })
      }, 'secondary', 'plus')
      function changed() {
        draft.file = filename.value
        draft.text = source.value
        drafts.set(name, draft)
        if (remove) {
          remove.disabled = !!draft.text
          remove.title = draft.text ? '先加入清单或清空当前草稿' : '移出待补'
        }
        feedback.replaceChildren()
      }
      filename.addEventListener('input', changed)
      source.addEventListener('input', changed)
      const clear = button('清空草稿', () => {
        filename.value = name
        source.value = ''
        changed()
        source.focus()
      }, 'quiet')
      actions.append(add, clear, hint('按 UTF-8 保存。加入后可预览，确认导入才写入项目。'))
      editor.replaceChildren(field('源码文件名', filename, '支持 CSP、JS、CSS、CLS。完整类可留空文件名，按 Class 声明识别。'),
        field('源码内容', source), feedback, actions)
      changed()
    }
    return box
  }
  const filename = () => drafts.get(selected || '')?.file.trim() ?? selected
  return { render, choose, submitted, unfinished, filename }
}
