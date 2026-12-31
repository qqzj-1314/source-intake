import { projectField, restartPanel } from './inbox-project'
import { projectNotes } from './inbox-notes'
import { botButton } from './inbox-bot'
import { localTargets } from './directory-local'
import { suggestedName } from './project-name'
import type { Attachment, CaseInfo, CaseRow, FileIntent } from './case-types'
import { button, call, checkbox, describe, el, field, fold, hint, icon, input, onEnter, pane, stamp, status, statusBadge, warning, type Context } from './inbox-dom'

type Options = {
  directory?:()=>void
  refresh?:()=>void
  mode: 'recent' | 'preview' | 'manual' | 'legacy'
  candidates: CaseRow[]
  link?: CaseRow
  lookup: (number: string, manual?: CaseRow) => void
  edit: (row: CaseRow) => void
  archived: (row: CaseRow) => void
}

const states: Record<Attachment['state'], string> = {
  pending: '未下载', failed: '下载失败', stored: '已存未读', extracted: '已提取', verified: '已核实',
}

function attachments(info: CaseInfo): Attachment[] {
  return [...info.attachments, ...info.linked.flatMap(attachments)]
}

function original(info: CaseInfo, recent: boolean) {
  const out = el('div', 'ib-original')
  out.append(el('p', 'summary', info.summary || '未提供说明'))
  if (info.raw && info.raw !== info.summary) out.append(fold('查看原文', el('pre', '', info.raw)))
  if (info.linked.length) {
    const nodes = info.linked.map(other => {
      const data = el('div', 'ib-linked')
      data.append(el('strong', '', other.number + ' · ' + other.title))
      const labels = [other.bosStatus && (recent ? '建档时 · ' : '状态 · ') + other.bosStatus, other.hospital, other.acceptor, other.attachments.length + ' 份附件'].filter(Boolean)
      data.append(hint(labels.join(' · ')), original(other, recent))
      return data
    })
    const block = fold('关联单 · ' + nodes.length, ...nodes)
    block.open = true
    out.append(block)
  }
  return out
}

function compare(manual: CaseRow, bos: CaseInfo, hospital: string) {
  const panel = el('div', 'ib-comparison')
  const rows = [
    ['项目', '手工档案', 'BOS 单'],
    ['单号', manual.info.number, bos.number],
    ['医院', manual.info.hospital, hospital],
    ['标题', manual.info.title, bos.title],
    ['说明', manual.info.summary, bos.summary],
    ['关联单', manual.info.linked.map(r => r.number).join('、'), bos.linked.map(r => r.number).join('、')],
    ['附件', attachments(manual.info).map(f => f.name).join('、'), attachments(bos).map(f => f.name).join('、')],
  ]
  const table = el('table')
  for (const [i, cols] of rows.entries()) {
    const row = el('tr', i && cols[1] !== cols[2] ? 'ib-different' : '')
    for (const [j, text] of cols.entries()) row.append(el(!i || !j ? 'th' : 'td', '', text || '—'))
    table.append(row)
  }
  panel.append(table)
  if (manual.root) panel.append(hint('沿用目录 ' + manual.root))
  if (manual.info.hospital !== hospital)
    panel.append(warning('医院名称不同，请核实本单归属。不同医院的档案不能合并。'))
  return panel
}

function attachmentBox(files: Attachment[], number: string, allowDownload: boolean,
  selected: Set<string>, update: () => void) {
  const node = el('section', 'ib-attachments')
  const top = el('div', 'ib-line')
  top.append(el('h3', '', '附件 · ' + files.length))
  const empty = button('全部取消', () => {
    const checked = !selected.size
    for (const box of boxes) box.checked = checked
    selected.clear()
    if (checked) files.forEach(f => selected.add(f.id))
    revise()
  }, 'link')
  const boxes: HTMLInputElement[] = []
  function revise() {
    const text = selected.size ? '全部取消' : '全选'
    empty.textContent = text
    empty.title = text
    empty.setAttribute('aria-label', text)
    update()
  }
  if (allowDownload && files.length > 1) top.append(empty)
  node.append(top)
  for (const file of files) {
    const line = el('div', 'ib-attachment')
    const label = el('label')
    if (allowDownload) {
      const box = el('input')
      box.type = 'checkbox'
      box.checked = selected.has(file.id)
      box.addEventListener('change', () => {
        if (box.checked) selected.add(file.id)
        else selected.delete(file.id)
        revise()
      })
      label.append(box)
      boxes.push(box)
    } else label.append(icon('file'))
    const title = el('span')
    title.append(el('span', '', file.name),
      hint((number === file.sourceNumber ? '主单 ' : '关联单 ') + file.sourceNumber + (file.critical ? ' · 关键附件' : '')))
    label.append(title)
    const state = el('span', 'ib-state ib-' + file.state, states[file.state])
    line.append(label, state)
    if (file.text) line.append(fold('查看已提取内容', el('pre', '', file.text)))
    node.append(line)
  }
  if (files.some(f => f.state === 'failed'))
    node.append(hint('部分附件下载失败，可重新查看 BOS 原文与附件后补下载。'))
  return node
}

export function detailPane(target: HTMLElement, ctx: Context, row: CaseRow, options: Options) {
  const { info } = row
  const recent = options.mode === 'recent'
  const legacy = options.mode === 'legacy'
  const manual = options.mode === 'manual'
  const bos = !legacy && info.source === 'BOS'
  const { article, footer, feedback } = pane(target, info.title, ctx.back, info.number)
  const ext = el('div', 'ib-extension')
  const actions = { account: ctx.settings.account, report: ctx.report, archived: options.archived }
  const origin = legacy ? '旧档只读预览' : bos ? 'BOS' : '手工需求'
  const meta = el('p', 'origin')
  if (bos && (!recent || info.bosStatus)) meta.append(statusBadge(info.bosStatus, recent))
  meta.append([origin, info.hospital, info.acceptor && '接受人 ' + info.acceptor,
    info.group && info.group !== info.hospital && '发起组 ' + info.group, stamp(info.updatedAt)].filter(Boolean).join(' · '))
  article.append(meta)
  if (legacy) article.append(hint('仅预览旧档资料。确认后在本地建档，原文件和旧库不变。'))
  for (const issue of row.issues ?? []) article.append(warning(issue))
  article.append(original(info, recent))
  if(options.directory)article.append(button('用本单检索源码目录',options.directory,'link dx-case','search'))
  const files = attachments(info)
  const selected = new Set(bos && !recent ? files.map(f => f.id) : [])
  if (files.length) article.append(attachmentBox(files, info.number, bos && !recent && row.workspace!=='blocked',
    selected, row.workspace ? ()=>{} : refresh))
  if(row.workspace) {
    restartPanel(article,footer,feedback,ctx,row,selected,options.archived)
    return
  }
  if (recent) {
    const location = el('div', 'ib-location')
    location.append(el('h3', '', ['已建档', row.version && 'v' + row.version, stamp(row.archivedAt)].filter(Boolean).join(' · ')))
    if (row.root) location.append(el('code', '', row.root))
    article.append(location, ext)
    const notes = projectNotes(article, ctx, row, () => bot?.roundChanged())
    const bot = row.archiveId && row.root ? botButton({ archiveId: row.archiveId, feedback, project: { ctx, ...notes } }) : undefined
    if (bos) {
      article.append(button('重新查看 BOS 原文与附件', () => options.lookup(info.number), 'link', 'refresh'))
    } else {
      const number = input('要关联的 BOS 单号', '', '输入单号')
      const lookup = () => {
        if (!/^\d+$/.test(number.value.trim())) {
          feedback.replaceChildren(warning('请填写要关联的 BOS 数字单号。'))
          return number.focus()
        }
        options.lookup(number.value.trim(), row)
      }
      const line = el('div', 'ib-line')
      line.append(number, button('对比两单', lookup, 'secondary'))
      onEnter(number, lookup)
      article.append(fold('关联 BOS 单号', line))
    }
    const open = button('继续处理', () => ctx.report(async () => {
      feedback.replaceChildren(status('正在打开工作区…'))
      try {
        const result = await call<{ path: string }>(ctx, 'openCase', { archiveId: row.archiveId })
        feedback.replaceChildren(status('已打开 ' + result.path))
      } catch (error) {
        feedback.replaceChildren(warning(describe(error),options.refresh,'刷新项目'))
      }
    }), 'primary', 'open')
    footer.append(open)
    if (bot) footer.append(bot.group)
    const onEntry = (source?: HTMLButtonElement) => {
      const label = source ? '打开需求说明' : '继续处理'
      open.querySelector('span')!.textContent = label
      open.setAttribute('aria-label', label)
      open.title = label
      open.className = source ? 'secondary' : 'primary'
      footer.replaceChildren(feedback, open)
      if (source) {
        source.className = 'primary'
        footer.append(source)
      }
      if (bot) footer.append(bot.group)
    }
    ctx.extend?.(ext, row, ctx.settings.epoch, { ...actions, onEntry })
    return
  }

  const hospital = input('归属医院', info.hospital || row.suggested, '确认医院后建档')
  hospital.readOnly = bos && !!info.hospital
  const wrongHospital = !!(bos && row.archiveId && info.hospital && row.suggested && row.suggested !== info.hospital)
  const remember = checkbox('记住此发起组的归属')
  if (!hospital.readOnly) {
    article.append(field('归属医院', hospital, info.group ? '未勾选时仅本次使用' : '仅用于本单'))
    if (info.group) article.append(remember.line)
  }

  const project = row.archiveId ? undefined : projectField(ctx,row,()=>hospital.value.trim())
  if(project) {
    article.append(project.block)
    hospital.addEventListener('input',project.preview)
  }
  const choices = options.candidates.filter(c => c.info.source === 'manual' && c.archiveId && !c.workspace)
  const chooser = el('select', 'ib-input')
  chooser.setAttribute('aria-label', '选择手工档案')
  const none = el('option', '', '不关联手工档案')
  none.value = ''
  chooser.append(none)
  const comparison = el('div')
  const confirm = checkbox('已核对两单差异，确认关联到所选手工档案')
  const issue = el('div')
  if (wrongHospital) issue.append(warning('同号档案的医院与来源冲突，已停止更新。'))
  const group = fold('关联已有手工档案', chooser, comparison)
  if (bos && choices.length && (!row.archiveId || !!options.link)) {
    for (const entry of choices) {
      const option = el('option', '', [entry.info.number, entry.info.hospital, entry.info.title].join(' · '))
      option.value = entry.archiveId!
      chooser.append(option)
    }
    if (options.link) {
      chooser.value = options.link.archiveId ?? ''
      group.open = true
    }
    article.append(group)
  }
  article.append(issue, ext, hint('建档后可在本页补充说明，原文和已下载的附件会存入项目目录。'))
  const pendingLink = () => choices.find(c => c.archiveId === chooser.value)
  const conflict = (match: CaseRow) => !!row.archiveId && row.archiveId !== match.archiveId
  function review() {
    confirm.field.checked = false
    const match = pendingLink()
    comparison.replaceChildren()
    if(project) project.block.hidden=!!match
    if (match) {
      group.open = true
      comparison.append(compare(match, info, hospital.value.trim()))
      if (conflict(match)) comparison.append(warning('此 BOS 单号已建档，不能关联到另一份手工档案。'))
      else comparison.append(confirm.line)
    }
    refresh()
  }
  function refresh() {
    const match = pendingLink()
    const caption = match ? '确认关联' : row.archiveId ? '更新档案' : '确认建档'
    const action = selected.size ? caption + ' · 下载 ' + selected.size + ' 份' : caption
    save.textContent = save.title = action
    save.setAttribute('aria-label', action)
    save.disabled = wrongHospital || !!match && (conflict(match) || !confirm.field.checked || match.info.hospital !== hospital.value.trim())
    feedback.replaceChildren()
    if (match && !confirm.field.checked) {
      feedback.append(button('请核对两单差异', () => {
        group.open = true
        chooser.focus()
      }, 'link'))
    } else if (files.length && bos && !selected.size) {
      feedback.append(hint('仅归档文字材料'))
    } else if (match) {
      feedback.append(hint('关联 ' + match.info.number))
    }
  }
  chooser.addEventListener('change', review)
  hospital.addEventListener('input', review)
  confirm.field.addEventListener('change', refresh)
  // A hidden match must still be visible at the action. Never infer a link from
  // a shared number or name. The Worker revalidates the two archive identities.
  const save = button('确认建档', () => {
    if (localTargets.get(ext.querySelector('.pr') || ext)?.checkDraft() === false) return
    if (!hospital.value.trim()) {
      feedback.replaceChildren(warning('请确认归属医院。'))
      return hospital.focus()
    }
    const match = pendingLink()
    if (wrongHospital || (match && (conflict(match) || !confirm.field.checked || match.info.hospital !== hospital.value.trim()))) return review()
    if (options.link && !choices.some(c => c.archiveId === options.link?.archiveId)) {
      feedback.replaceChildren(warning('原手工档案不可用，请回到最近处理重新选择。'))
      return
    }
    const name = !match && project ? project.preview() : undefined
    if(!match && project && !name) return project.control.focus()
    const intent: FileIntent = {
      ...(name && name!==suggestedName(info.title) ? {projectName:name} : {}),
      key: row.key, hospital: hospital.value.trim(), remember: !!info.group && remember.field.checked,
      selected: [...selected], ...(match ? { linkId: match.archiveId } : {}),
    }
    void ctx.report(async () => {
      feedback.replaceChildren(status(selected.size ? '正在处理已选附件…' : '正在建档…'))
      try {
        const archived = await call<CaseRow>(ctx, 'file', intent)
        if (ctx.current()) options.archived(archived)
      } catch (error) {
        feedback.replaceChildren(warning(describe(error)))
      }
    })
  }, 'primary')
  if (manual) footer.append(button('返回编辑', () => options.edit(row), 'quiet'))
  if (legacy) footer.append(button('取消', ctx.back, 'quiet'))
  footer.append(save)
  review()
  if (ctx.extend) {
    const attach = () => {
      const name = hospital.value.trim()
      ext.replaceChildren()
      localTargets.delete(ext)
      const archiveFirst = legacy || wrongHospital || !!pendingLink() || !!options.link
      if (!name) {
        ext.append(hint('填写归属医院后可导入源码。'))
        // A BOS ticket may carry only an initiating group. Let the operator
        // confirm the hospital while keeping the current directory selection.
        if (!archiveFirst) localTargets.set(ext, {
          number: info.number, hospital: '', checkDraft: () => true,
          async save(names, confirmed) {
            if (!ctx.current() || !ext.isConnected || !confirmed || hospital.readOnly)
              throw Error('请重新打开单据，确认归属医院。')
            hospital.value = confirmed
            hospital.dispatchEvent(new Event('change'))
            const current = localTargets.get(ext.querySelector('.pr') || ext)
            if (!current || current.hospital !== confirmed)
              throw Error('请返回需求核对归属医院和项目名称。')
            await current.save(names)
          },
          focus() { localTargets.get(ext.querySelector('.pr') || target)?.focus() },
        })
        return
      }
      const projectName=project && !pendingLink()?project.preview():undefined
      if(project&&!pendingLink()&&!projectName)return
      ctx.extend?.(ext, { ...row, projectName:projectName===suggestedName(info.title)?undefined:projectName,
        info: { ...info, hospital: name } }, ctx.settings.epoch, { ...actions, archiveFirst,
          ...(bos && !archiveFirst ? { getSelectedAttachments: () => [...selected] } : {}) })
    }
    hospital.addEventListener('input', () => {
      // Discard links to the previous hospital immediately, before the next
      // response has a chance to render. Only read after the change is committed.
      localTargets.delete(ext)
      ext.replaceChildren(hint('填写归属医院后可导入源码。'))
    })
    project?.control.addEventListener('input',()=>{localTargets.delete(ext);ext.replaceChildren()})
    project?.control.addEventListener('change',attach)
    if(project)onEnter(project.control,()=>project.control.blur())
    chooser.addEventListener('change', attach)
    hospital.addEventListener('change', attach)
    onEnter(hospital, () => hospital.blur())
    attach()
  }
}
