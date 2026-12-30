import type { CaseRow, DiscardPreview } from './case-types'
import { button, call, describe, el, field, fold, hint, input, pane, status, warning, type Context } from './inbox-dom'
import { displayRoot, projectName, suggestedName } from './project-name'

export function projectField(ctx: Context, row: CaseRow, hospital: () => string) {
  const block = el('div', 'ib-project')
  const control = input('项目名称', row.projectName || suggestedName(row.info.title), '填写项目文件夹名')
  const path = el('code')
  const issue = el('div')
  path.setAttribute('aria-live','polite')
  block.append(field('项目名称', control), path, issue)
  function preview() {
    path.textContent = ''
    issue.replaceChildren()
    try {
      const name = projectName(control.value, '')
      if (hospital()) path.textContent = displayRoot(ctx.settings.baseDir, hospital(), name)
      else issue.append(hint('填写归属医院后显示完整目录。'))
      return name
    } catch (e) {
      issue.append(warning(describe(e)))
    }
  }
  control.addEventListener('input', preview)
  preview()
  return {block, control, preview}
}

export function restartPanel(article: HTMLElement, footer: HTMLElement, feedback: HTMLElement, ctx: Context,
  row: CaseRow, selected: Set<string>, archived: (row: CaseRow) => void) {
  const note = el('section', 'ib-location ib-restart')
  article.append(note)
  if(row.workspace === 'blocked') {
    note.append(warning('无法核实项目目录或「需求说明.md」的归属。请检查原目录，确认后刷新列表。'))
    if (row.root) note.append(el('code', '', row.root))
    return
  }
  const pending = row.workspace === 'pending'
  note.append(el('h3', '', pending ? '待处理' : '原项目目录已移走或删除'),
    hint(row.key === 'archive-'+row.archiveId ? '保留本机需求和已存附件，重新核对需求并选择源码。' :
      '按本次预览重新建档。原档案保留在本机，核对和选码重新开始。'))
  if (row.recycledTo) note.append(fold('查看工作台回收站位置',el('code','',row.recycledTo)))
  else if(row.root) note.append(fold('查看原项目路径',el('code','',row.root)))
  const project = projectField(ctx,row,()=>row.info.hospital||row.suggested||'')
  article.append(project.block)
  const save = button('重新建档', () => {
    const name = project.preview()
    if(!name) return project.control.focus()
    void ctx.report(async()=>{
      feedback.replaceChildren(status('正在重新建档…'))
      try {
        const saved = await call<CaseRow>(ctx,'refile',{key:row.key,archiveId:row.archiveId,
          version:row.version,workspaceStamp:row.workspaceStamp,projectName:name,confirmed:true,
          ...(selected.size?{selected:[...selected]}:{})})
        if(ctx.current()) archived(saved)
      } catch(e) {
        if(ctx.current()) feedback.replaceChildren(warning(describe(e)))
      }
    })
  },'primary','folder')
  if(row.info.hospital && row.suggested && row.info.hospital !== row.suggested){
    feedback.append(warning('医院归属不一致，请先核对。'))
    save.disabled = true
  }
  footer.append(save)
}

export async function confirmDiscard(target: HTMLElement, ctx: Context, row: CaseRow, done: (row: CaseRow) => void) {
  const {article, footer, feedback} = pane(target,'删除本地项目',ctx.back,row.info.number)
  const cancel = button('取消',ctx.back,'secondary')
  const args = {archiveId:row.archiveId,version:row.version}
  const box = el('div','ib-location ib-discard')
  article.append(box)
  footer.append(cancel)
  async function check() {
    box.replaceChildren(status('正在核对本机项目目录…'))
    feedback.replaceChildren()
    footer.replaceChildren(feedback,cancel)
    try {
      const info = await call<DiscardPreview>(ctx,'discardPreview',args)
      if(!ctx.current())return
      if(info.number!==row.info.number||info.root!==row.root||info.hospital!==row.info.hospital||info.title!==row.info.title)
        throw Error('项目已变化，请刷新列表后再操作。')
      box.replaceChildren(el('h3','',info.title),hint(info.hospital+' · '+info.number),el('code','',info.root))
      if (row.projectName && row.projectName !== info.title)
        box.insertBefore(hint('项目名称 · '+row.projectName),box.lastElementChild)
      box.append(el('p','',info.missing ? '原目录已不存在。本次只将需求从「最近处理」转到「待处理」，不会删除其他文件。' :
        '整个项目文件夹将移入建档根目录下的「.工作台回收站」，包括源码和你修改过的文件。需求将转到「待处理」。'),
        hint('保留本机需求原文和已存附件，可重新建档。BOS 工单保持不变。'))
      const confirm = button(info.missing?'转为待处理':'确认删除并转待处理',()=>ctx.report(async()=>{
        confirm.disabled = true
        feedback.replaceChildren(status(info.missing?'正在更新状态…':'正在移入工作台回收站…'))
        try {
          const result = await call<CaseRow>(ctx,'discardArchive',{...args,token:info.token,confirmed:true})
          if(ctx.current())done(result)
        } catch(e) {
          if(ctx.current())feedback.replaceChildren(warning(describe(e),check,'重新核对'))
        }
      }),info.missing?'primary':'primary ib-danger')
      footer.append(confirm)
    } catch(e) {
      if(ctx.current())box.replaceChildren(warning(describe(e),check,'重新核对'))
    }
  }
  await check()
}
