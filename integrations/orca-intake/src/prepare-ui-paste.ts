import { request } from './bridge'
import { button, el, field, hint, input, warning } from './inbox-dom'
import { PASTE_MAX_BYTES, PASTE_PART_BYTES, type PreparationView } from './prepare-types'
import type { Submit } from './prepare-ui-files'

export async function requestPaste(input: Record<string, unknown>, progress: (message: string) => void) {
  const { text, ...target } = input
  if (typeof text !== 'string') throw Error('请先粘贴源码。')
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  async function send<T>(name: string, payload: object) {
    try { return await request<T>(name, payload) }
    catch (error) {
      // Orca shares the panel budget across windows. Retry only a refusal
      // before dispatch, never a timeout or other ambiguous write result.
      if (!(error instanceof Error) || !/too many panel requests/i.test(error.message)) throw error
      progress('本机请求较多，10 秒后继续传送…')
      await wait(10_100)
      return request<T>(name, payload)
    }
  }
  if (text.length <= PASTE_PART_BYTES && new Blob([JSON.stringify(text)]).size <= 48 * 1024)
    return send<PreparationView>('preparePaste', input)

  const bytes = new TextEncoder().encode(text)
  const { upload } = await send<{ upload: string }>('preparePasteBegin', { ...target, bytes: bytes.length })
  try {
    const parts = Math.ceil(bytes.length / PASTE_PART_BYTES)
    let started = Date.now()
    for (let i = 0; i < parts; i++) {
      // The host accepts 120 requests in 10 seconds, including other UI activity.
      if (i && i % 90 === 0) {
        const remaining = 10_100 - (Date.now() - started)
        if (remaining > 0) {
          progress('已传送 ' + i + ' / ' + parts + ' 段，稍后自动继续…')
          await wait(remaining)
        }
        started = Date.now()
      }
      progress('正在本机传送源码 ' + (i + 1) + ' / ' + parts + ' 段…')
      const offset = i * PASTE_PART_BYTES
      const part = bytes.subarray(offset, offset + PASTE_PART_BYTES)
      const data = btoa(String.fromCharCode(...part))
      const { next } = await send<{ next: number }>('preparePastePart', { upload, offset, data })
      if (next !== offset + part.length) throw Error('源码分段未收齐，请重新加入清单。')
    }
    progress('正在核对完整源码…')
    return await send<PreparationView>('preparePaste', { ...target, upload })
  } catch (error) {
    await request('preparePasteCancel', { upload }).catch(() => {})
    throw error
  }
}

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
        if (text.length > PASTE_MAX_BYTES || new Blob([text]).size > PASTE_MAX_BYTES) {
          feedback.replaceChildren(warning('粘贴内容过大，单个文件及每批源码合计最多 16 MiB。草稿已保留。'))
          return
        }
        if (/[\uD800-\uDFFF]/u.test(text)) {
          feedback.replaceChildren(warning('源码含不完整的 Unicode 字符，请检查后再粘贴。'))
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
      actions.append(add, clear, hint('长代码可一次粘贴，按 UTF-8 保存。每批最多 16 MiB，确认导入才写入项目。'))
      editor.replaceChildren(field('源码文件名', filename, '支持 CSP、JS、CSS、CLS。完整类可留空文件名，按 Class 声明识别。'),
        field('源码内容', source), feedback, actions)
      changed()
    }
    return box
  }
  const filename = () => drafts.get(selected || '')?.file.trim() ?? selected
  return { render, choose, submitted, unfinished, filename }
}
