import { request } from './bridge'
import { button, checkbox, describe, el, fold, hint, stamp, status, warning, type Action } from './inbox-dom'
import type { Attachment, CaseInfo } from './case-types'
import type { Assessment, CaseHandle, ReviewView, SpecDraft } from './review-types'
import { conclusions, list } from './review-ui-fields'

type Page = { name: string; sha256: string; content: string; total: number; offset: number; unsupported: boolean }

function collect(info: CaseInfo): Attachment[] {
  return [...info.attachments, ...info.linked.flatMap(collect)]
}

export function materialChecks(handle: CaseHandle, info: CaseInfo, view: ReviewView, draft: SpecDraft, dirty: Action) {
  const files = view.attachments ?? collect(info)
  const region = el('div')
  if (!files.length) return region
  const panel = fold('核实附件 · ' + files.length)
  panel.dataset.section = 'attachments'
  const selected = new Set(draft.attachments)
  for (const item of files) {
    const block = el('div', 'rv-attachment')
    const box = checkbox(item.name, selected.has(item.id))
    box.field.disabled = !handle.archiveId || !item.sha256
    box.field.setAttribute('aria-label', '已核实 ' + item.sourceNumber + ' ' + item.name)
    box.field.addEventListener('change', () => {
      if (box.field.checked) selected.add(item.id)
      else selected.delete(item.id)
      draft.attachments = [...selected]
      dirty()
    })
    const row = el('div', 'ib-line')
    row.append(box.line)
    const label = [item.sourceNumber, item.critical ? '关键附件' : '附件']
    const content = el('div')
    block.append(row, hint(label.join(' · ')), content)
    if (box.field.disabled) block.append(hint('请先将此附件保存到当前档案，再核对内容。'))
    else {
      const read = button('只读查看', () => readPage(0), 'link')
      row.append(read)
      async function readPage(offset: number) {
        if (read.disabled) return
        read.disabled = true
        content.replaceChildren(status('正在读取附件…'))
        try {
          const page = await request<Page>('reviewAttachment', { ...handle, attachmentId: item.id, offset })
          if (page.sha256 !== item.sha256 || page.name !== item.name || page.offset !== offset)
            throw Error('附件版本与当前记录不一致，请重新核对。')
          const close = button('收起', () => content.replaceChildren(), 'quiet')
          const bar = el('div', 'ib-line')
          bar.append(close)
          content.replaceChildren(hint('SHA-256 ' + page.sha256))
          if (page.unsupported) content.append(hint('此格式不能直接预览，请在本机核实后再勾选。'))
          else {
            const offsetEnd = page.offset + page.content.length
            const preview = el('pre', '', page.content || '附件为空')
            preview.tabIndex = 0
            if (page.offset > 0) bar.append(button('上一页', () => readPage(Math.max(0, page.offset - 12000)), 'link'))
            if (page.content && offsetEnd < page.total) bar.append(button('下一页', () => readPage(offsetEnd), 'link'))
            content.append(preview, hint('已显示至 ' + offsetEnd + ' / ' + page.total + ' 字符'))
          }
          content.append(bar)
        } catch (error) {
          content.replaceChildren(warning(describe(error), () => readPage(offset)))
        } finally {
          read.disabled = false
        }
      }
    }
    panel.append(block)
  }
  panel.insertBefore(hint('只读查看不会核实附件。请本人确认内容后再勾选。'), panel.children[1])
  region.append(panel)
  return region
}

export function decision(a: Assessment) {
  const out = el('div', 'rv-decision')
  const lines = a.lines.map(line => {
    const name = line.id + ' · ' + conclusions[line.result]
    const issues = [...line.issues, ...line.sources]
    if (!issues.length) return hint(name)
    return fold(name, ...issues.map(hint))
  })
  const items = [
    list('待确认', a.issues), list('配置核对单', a.checklist), list('协同清单', a.coordination),
    list('变更前后与影响', a.changes), list('需要重验', a.recheck),
  ]
  out.append(...items.filter(node => node.childElementCount))
  if (a.development.length) out.append(hint('开发范围 · ' + a.development.join('、')))
  if (lines.length) out.append(fold('逐项结论与来源 · ' + lines.length, ...lines))
  return out
}

function report(handle: CaseHandle, revision: number) {
  const panel = el('div', 'rv-report')
  const body = el('div')
  const open = button('查看核对单 v' + revision, async () => {
    if (open.disabled) return
    if (body.childElementCount) { body.replaceChildren(); return }
    open.disabled = true
    body.append(status('正在读取核对单…'))
    try {
      const result = await request<{ content: string }>('reviewReport', { ...handle, revision })
      const raw = el('textarea', 'ib-input')
      raw.value = result.content
      raw.rows = 10
      raw.readOnly = true
      raw.setAttribute('aria-label', '核对单 v' + revision)
      const select = button('选中全文', () => { raw.focus(); raw.select() }, 'link')
      body.replaceChildren(raw, select, hint('使用 Ctrl+C 复制已选内容。'))
    } catch (error) {
      body.replaceChildren(warning(describe(error), () => { body.replaceChildren(); open.click() }))
    } finally {
      open.disabled = false
    }
  }, 'link', 'file')
  panel.append(open, body)
  return panel
}

export function history(handle: CaseHandle, view: ReviewView) {
  const out = el('div')
  if (!view.history.length) return out
  const versions = fold('规格历史 · ' + view.history.length)
  versions.dataset.section = 'history'
  for (const item of view.history) {
    const label = 'v' + item.revision + ' · ' + conclusions[item.assessment.conclusion] + ' · ' + stamp(item.at)
    const entry = fold(label)
    const d = item.draft
    entry.append(hint([d.hospital, d.campus, d.version].filter(Boolean).join(' · ')),
      el('p', 'rv-rule', d.scope), hint('保留 ' + (d.preserve || '未填写')),
      hint('不含 ' + (d.excluded || '未填写')))
    if (d.confirmedBy || d.reason) entry.append(hint([d.confirmedBy, d.reason].filter(Boolean).join(' · ')))
    entry.append(decision(item.assessment), report(handle, item.revision))
    versions.append(entry)
  }
  out.append(versions)
  return out
}
