import { request } from './bridge'
import { button, describe, el, field, fold, hint, input, onEnter, status, warning } from './inbox-dom'
import type { CaseHandle } from './review-types'
import type { BatchView, ReadView, StageFile } from './prepare-types'

export type SourceAction = 'preparePaste' | 'prepareCandidates' | 'prepareRemove' | 'prepareOpen' | 'prepareResume' |
  'prepareRevert' | 'prepareSupplement' | 'preparePick' | 'prepareImport' |
  'preparePullTargets' | 'preparePull' | 'preparePullResume'
export type Submit = (action: SourceAction, values: object) => void
type Mode = 'source' | 'diff'
const labels: Record<StageFile['state'], string> = {
  ready: '可导入', identical: '内容相同', conflict: '需处理冲突',
  unknown: '未核实', written: '已导入', reverted: '已撤回',
}

function renderLines(page: ReadView, mode: Mode, line: number) {
  const panel = el('div', 'diff pr-code')
  panel.tabIndex = 0
  const content = el('div', 'lines')
  if (mode === 'diff') {
    for (const item of page.diff ?? []) {
      const row = el('div', 'line ' + item.kind)
      row.append(el('span', 'n', String(item.before ?? '')), el('span', 'n', String(item.after ?? '')),
        el('span', 'prefix', item.kind === 'remove' ? '−' : item.kind === 'add' ? '+' : ''), el('code', '', item.text))
      content.append(row)
    }
  } else {
    for (const [offset, text] of page.lines.entries()) {
      const index = page.start + offset
      const row = el('div', 'pr-code-line' + (index === line ? ' pr-current' : ''))
      row.append(el('span', 'n', String(index)), el('code', '', text))
      content.append(row)
    }
  }
  panel.append(content)
  return panel
}

// One viewer per list. A slow response may not replace a later file or diff.
export function fileList(handle: CaseHandle, submit: Submit, batch?: BatchView) {
  const list = el('div', 'pr-files')
  const viewer = el('div', 'pr-reader')
  let requestId = 0
  function add(item: StageFile) {
    const row = el('div', 'pr-file')
    const head = el('div', 'ib-line')
    head.append(el('code', '', item.file), el('span', 'pr-mark pr-' + item.state, labels[item.state]))
    const encoding = item.working ? '原件 ' + item.encoding + ' → 工作副本 UTF-8' : item.encoding
    const meta = fold([encoding || '编码未知', item.bytes.toLocaleString('zh-CN') + ' 字节', item.origin].filter(Boolean).join(' · '),
      hint('SHA-256'), el('code', '', item.sha256))
    if (item.working) meta.append(hint('工作副本 · ' + item.working.bytes.toLocaleString('zh-CN') + ' 字节 · SHA-256'),
      el('code', '', item.working.sha256))
    else if (item.hospital && /^(GB18030|UTF-16)/.test(item.encoding)) meta.append(hint('将保留原件，工作副本转为 UTF-8。'))
    if (item.target) meta.append(hint('工作副本位置'), el('code', '', item.target))
    row.append(head, meta)
    if (item.issue) row.append(hint(item.issue))
    const actions = el('div', 'ib-line')
    const open = button('只读查看', () => read('source'), 'link')
    open.setAttribute('aria-label', '只读查看 ' + item.file)
    let compare: HTMLButtonElement | undefined
    actions.append(open)
    if (!batch) {
      const remove = button('移除', () => submit('prepareRemove', { file: item.file, sha256: item.sha256 }), 'quiet')
      remove.setAttribute('aria-label', '移除 ' + item.file)
      actions.append(remove)
    } else if (item.state === 'written' || item.state === 'identical') {
      compare = button('查看差异', () => read('diff'), 'link')
      compare.setAttribute('aria-label', '查看差异 ' + item.file)
      actions.append(compare)
      if (batch.canOpen) {
        const launch = button('打开文件', () => submit('prepareOpen', { batch: batch.id, file: item.file }), 'link', 'open')
        launch.setAttribute('aria-label', '打开文件 ' + item.file)
        actions.append(launch)
      }
    }
    row.append(actions)
    list.append(row)

    async function read(mode: Mode, line = 1) {
      const id = ++requestId
      const close = button('关闭预览', () => {
        ++requestId
        viewer.replaceChildren()
        ;(mode === 'diff' && compare ? compare : open).focus()
      }, 'quiet', 'close')
      const bar = el('div', 'ib-line')
      bar.append(el('code', '', item.file), close)
      viewer.replaceChildren(bar, status('正在读取已选文件…'))
      try {
        const page = await request<ReadView>('prepareRead', {
          ...handle, ...(batch ? { batch: batch.id } : {}), file: item.file, sha256: item.sha256, mode, line,
        })
        if (!viewer.isConnected || requestId !== id) return
        if (page.file !== item.file || page.sha256 !== item.sha256) throw Error('文件或摘要已变化，请重新核实本次来源。')
        viewer.replaceChildren(bar, hint([page.origin, page.encoding, '只读'].filter(Boolean).join(' · ')))
        if (page.issue) viewer.append(hint(page.issue))
        if (mode === 'diff') {
          const practice = page.practice
          if (batch && practice) {
            const tools = el('div','ib-line')
            const message = el('div')
            const toggle = button(practice.recorded ? '移除此条历史' : '记入本院历史',async () => {
              toggle.disabled = true
              try {
                await request('prepareRemember',{...handle,batch:batch.id,file:item.file,sha256:item.sha256,
                  review:practice.review,changeHash:page.changeHash,remove:practice.recorded,confirmed:true})
                if(viewer.isConnected && requestId===id)await read('diff')
              } catch (e) {message.replaceChildren(warning(describe(e)));toggle.disabled=false}
            },'link')
            tools.append(toggle,hint(practice.scope+' · 仅供相似需求检索，保存单号、文件路径和检索词摘要，不保存代码。'))
            viewer.append(tools,message)
          }
          if (!page.diff?.length) {
            if (!page.issue) viewer.append(hint('未发现文本差异。原始字节以摘要为准。'))
            return
          }
          viewer.append(hint('左列为原版行号，右列为当前工作副本行号。'))
        } else {
          if (!page.lines.length) {
            if (!page.issue) viewer.append(hint('没有可安全显示的文本。'))
            return
          }
          const nav = el('div', 'ib-line pr-nav')
          const end = page.start + page.lines.length - 1
          nav.append(hint('第 ' + page.start + '–' + end + ' 行，共 ' + page.total + ' 行'))
          if (page.start > 1) nav.append(button('上一段', () => read('source', page.start - 1), 'link'))
          if (end < page.total) nav.append(button('下一段', () => read('source', end + 1), 'link'))
          if (page.total > page.lines.length) {
            const number = input('源码行号', '', '行号', 'number')
            number.min = '1'
            number.max = String(page.total)
            const jump = () => {
              const value = Number(number.value)
              if (!Number.isSafeInteger(value) || value < 1 || value > page.total) return number.focus()
              void read('source', value)
            }
            onEnter(number, jump)
            nav.append(number, button('跳转', jump, 'link'))
          }
          viewer.append(nav)
        }
        const panel = renderLines(page, mode, line)
        viewer.append(panel)
        panel.focus({ preventScroll: true })
        ;(panel.querySelector('.pr-current') ?? panel).scrollIntoView?.({ block: 'nearest' })
      } catch (error) {
        if (viewer.isConnected && requestId === id)
          viewer.replaceChildren(bar, warning(describe(error), () => read(mode, line)))
      }
    }
  }
  return { list, viewer, add }
}

export function localFiles(handle: CaseHandle, items: StageFile[], conflicts: string[], selected: string,
    select: (name: string) => void, submit: Submit) {
  const panel = el('div', 'pr-local')
  const picker = button(items.length ? '追加本地文件' : '选择本地文件', () => submit('preparePick', {}), 'secondary', 'folder')
  const top = el('div', 'ib-line')
  top.append(picker, hint('按选取的文件名和相对路径单独加入，不套用待补路径。'))
  panel.append(top)
  if (conflicts.length) {
    const note = el('div', 'pr-attention')
    note.append(el('strong', '', '存在冲突，请核对后再导入。'))
    for (const issue of conflicts) note.append(el('div', '', issue))
    panel.append(note)
  }
  if (!items.length) return panel
  const files = fileList(handle, submit)
  const entry = el('select', 'ib-input')
  entry.setAttribute('aria-label', '导入后打开的文件')
  let blocked = !!conflicts.length
  for (const item of items) {
    files.add(item)
    if (!['ready', 'identical'].includes(item.state)) {
      blocked = true
      continue
    }
    const option = el('option', '', item.file)
    option.value = item.file
    entry.append(option)
  }
  if ([...entry.options].some(option => option.value === selected)) entry.value = selected
  const change = () => select(entry.value)
  entry.addEventListener('change', change)
  change()
  panel.append(files.list, files.viewer)
  if (entry.options.length > 1) panel.append(field('导入后打开', entry))
  if (blocked && !conflicts.length) panel.append(hint('存在未核实文件，请先处理或移除对应项。'))
  const actions = el('div', 'ib-line pr-actions')
  const apply = button(handle.archiveId ? '导入本地文件' : '建档并导入', () => {
    if (!apply.disabled && entry.value) submit('prepareImport', { entry: entry.value })
  }, 'primary pr-main', 'arrow')
  apply.disabled = blocked || !entry.value
  actions.append(hint('仅导入本次选择，不连接设备，不覆盖已有修改。'), apply)
  panel.append(actions)
  return panel
}
