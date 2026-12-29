import { request } from './bridge'
import { button, checkbox, describe, el, field, fold, hint, input, onEnter, stamp, status, warning } from './inbox-dom'
import { pair, sameSite } from './review-ui-fields'
import { sources } from './locator-ui-sources'
import { splitEntry } from './locator-ui-menus'
import { directoryPicks } from './directory-picks'
import { directoryTargets } from './directory-ui'
import type { DirectoryPicks } from './directory-types'
import type { CaseHandle, ReviewView, Site } from './review-types'
import type { Candidate, LocateHandle, LocateQuery, LocatedFile, LocatorView, Plan } from './locator-types'

type After = (target: HTMLElement, handle: LocateHandle, view: LocatorView) => void
const roles: Record<LocatedFile['role'], string> = {
  entry: '入口', dependency: '引用依赖', additional: '手工补入', consumer: '上游使用者',
}
const purpose: Record<LocatedFile['purpose'], string> = {
  fetch: '需取回', reference: '仅参考', excluded: '已排除',
}
function cloneQuery(q: LocateQuery): LocateQuery {
  return { ...q, extras: [...q.extras], excluded: [...q.excluded] }
}
function sameQuery(a: LocateQuery, b: LocateQuery) {
  return a.query === b.query && a.entry === b.entry && a.menuId === b.menuId &&
    JSON.stringify(a.directory) === JSON.stringify(b.directory) &&
    a.params === b.params && a.permission === b.permission &&
    JSON.stringify([a.extras, a.excluded]) === JSON.stringify([b.extras, b.excluded])
}
function lines(text: string) {
  return [...new Set(text.split(/\r?\n/).map(s => s.trim()).filter(Boolean))]
}
function linesInput(label: string, value: string[], edit: (next: string[]) => void) {
  const area = el('textarea', 'ib-input')
  area.rows = 2
  area.setAttribute('aria-label', label)
  area.placeholder = '每行一个精确文件名'
  area.value = value.join('\n')
  area.addEventListener('input', () => edit(lines(area.value)))
  return area
}
function planHistory(items: Plan[]) {
  const panel = fold('清单历史 · ' + items.length)
  panel.dataset.locatorSection = 'history'
  for (const item of items) {
    const state = item.result.firstRound ? '首轮' : item.result.complete ? '完整' : '待补'
    const row = fold('v' + item.revision + ' · ' + item.entry + ' · ' + state)
    row.append(hint([item.site.hospital, item.site.campus, item.site.version, stamp(item.at)].filter(Boolean).join(' · ')),
      hint('开发项 ' + item.development.join('、')), el('pre', '', item.files.join('\n')))
    if (item.reason) row.append(hint(item.reason))
    if (item.previous) row.append(hint('上次计划 ' + item.previous))
    panel.append(row)
  }
  return panel
}

export function mountLocator(target: HTMLElement, handle: CaseHandle, view: ReviewView, after?: After) {
  target.replaceChildren()
  if (!view.digest || view.stale || !view.assessment.development.length ||
      !['development', 'partial'].includes(view.assessment.conclusion)) return
  const identity: LocateHandle = { ...handle, reviewDigest: view.digest }
  const site: Site = { hospital: handle.hospital, campus: view.draft.campus, version: view.draft.version }
  const root = el('section', 'lc')
  const top = el('div', 'lc-top')
  const message = el('div', 'lc-message')
  const editor = el('div', 'lc-editor')
  const next = el('div', 'lc-next')
  root.append(top, message, editor, next)
  target.append(root)
  let data: LocatorView
  let draft: LocateQuery
  let pending = false
  let dirty = false
  let reason = ''
  let active = false

  function valid() {
    const p = data.frozen
    return !!p && !dirty && !data.stale && p.reviewDigest === identity.reviewDigest &&
      p.catalog === data.catalog.digest && p.revision === data.revision && sameSite(p.site, site) &&
      sameQuery(p.query, data.query) && !!p.entry && p.entry === data.result.entry && p.files.includes(p.entry) &&
      p.result.firstRound === data.result.firstRound && p.result.complete === data.result.complete &&
      JSON.stringify(p.development) === JSON.stringify(view.assessment.development) &&
      JSON.stringify(p.files) === JSON.stringify(data.result.files.filter(file => file.purpose === 'fetch').map(file => file.file))
  }

  function headline() {
    const state = data.result
    const text = dirty ? '需重新分析' : active
      ? state.firstRound ? '首轮已确认 · 依赖待核实' : state.complete ? '清单已确认' : '已确认部分文件 · 待补'
      : !state.entry ? '待定位' : state.firstRound ? data.query.directory?'首轮清单待确认':'仅入口 · 依赖待核实' : state.complete ? '待确认清单' : '范围待核实'
    const tag = el('span', 'lc-state', text)
    top.replaceChildren(el('strong', '', '源码定位'), tag)
    if (active) {
      const toggle = button(editor.hidden ? '查看清单' : '收起清单', () => {
        editor.hidden = !editor.hidden
        headline()
      }, 'link')
      toggle.setAttribute('aria-expanded', String(!editor.hidden))
      top.append(toggle)
    }
  }
  function invalidate() {
    active = false
    next.replaceChildren()
    editor.hidden = false
    message.replaceChildren()
    headline()
  }

  type Action = 'locateGet' | 'locateAnalyze' | 'locateFreeze' | 'locatePick' | 'locateMenus'
  async function run(action: Action, payload: object = {}, feedback: HTMLElement = message) {
    if (pending || !root.isConnected) return
    pending = true
    root.inert = true
    const indexing = action === 'locatePick' || action === 'locateMenus'
    const reading = action === 'locateGet'
    const text = reading ? '正在读取本院索引…' : indexing ? '正在更新本院索引…' :
      action === 'locateFreeze' ? '正在核对清单…' : '正在核对入口与引用…'
    feedback.replaceChildren(status(text))
    if (!reading && active) {
      active = false
      next.replaceChildren()
      headline()
    }
    try {
      const current = reading ? undefined : data.catalog.digest
      const response = await request<LocatorView>(action, { ...identity, ...payload })
      if (!root.isConnected) return
      if (indexing && response.catalog.digest === current && action === 'locatePick') {
        // A different window may have revoked or replaced the plan while the picker was open.
        if (data.revision !== response.revision || data.frozen?.id !== response.frozen?.id || data.stale !== response.stale) {
          data = response
          dirty = true
          message.replaceChildren(warning('清单已在其他窗口变化，请重新分析。'))
        } else message.replaceChildren(hint('本院索引未变化，已保留当前选择。'))
        draw(false)
        return
      }
      let result = response
      if (indexing && !sameQuery(response.query, draft)) {
        // A catalog change has no authority to discard a user's explicit entry.
        try {
          result = await request<LocatorView>('locateAnalyze', {
            ...identity, query: cloneQuery(draft), catalogDigest: response.catalog.digest,
          })
        } catch (error) {
          if (!root.isConnected) return
          // The index was saved even if the draft could not be analysed. Keep its new revision.
          data = response
          dirty = true
          message.replaceChildren(warning('本院索引已更新。' + describe(error)))
          draw(false)
          return
        }
      }
      if (!root.isConnected) return
      data = result
      draft = cloneQuery(data.query)
      dirty = false
      if (reading || action === 'locateFreeze') reason = data.query.extras.length || data.query.excluded.length ? data.frozen?.reason ?? '' : ''
      message.replaceChildren()
      if (indexing) message.append(status('本院索引已更新 · v' + data.catalog.revision))
      draw()
    } catch (error) {
      if (!root.isConnected) return
      if (reading) message.replaceChildren(warning(describe(error), () => run('locateGet')))
      else feedback.replaceChildren(warning(describe(error), () => run('locateGet'), '重新读取'))
    } finally {
      pending = false
      root.inert = false
    }
  }

  function draw(reset = true) {
    active = valid()
    editor.replaceChildren()
    next.replaceChildren()
    editor.hidden = active && reset
    headline()
    const { result: r, catalog } = data
    const planned = r.files.filter(file => file.purpose === 'fetch')
    const limited = !r.complete || r.firstRound || r.issues.length > 0
    const exact = !!r.entry && planned.some(file => file.file === r.entry)
    const adjusted = !!(draft.extras.length || draft.excluded.length)
    const cold = !catalog.files.length && !catalog.menus.length
    const note = el('div', 'lc-note')
    const refresh = button('重新分析', analyze, 'secondary', 'refresh')
    const work = el('div', 'lc-result')
    const condition = checkbox(draft.directory ? '已核对本院入口、权限和本轮所选引用，取回后复核实际版本' :
      r.firstRound ? '只确认本轮精确入口，依赖需继续核实' : '已核对已知文件与待补项，本次仅确认已列范围')
    const why = input('范围调整依据', reason, '说明为什么补入或排除文件')
    const confirm = button(draft.directory ? '确认首轮清单 · '+planned.length+' 个文件' : r.firstRound ? '确认首轮入口' : limited ? '确认已有范围' : '确认清单 · ' + planned.length + ' 个文件',
      freeze, 'secondary', 'check')
    const actions = el('div', 'lc-actions')
    const freezeError = el('div')
    const checks = el('div')
    let pendingIndex = false
    function permit() {
      confirm.disabled = active || !exact || dirty || pendingIndex || limited && !condition.field.checked ||
        adjusted && !why.value.trim()
    }
    function changed() {
      dirty = true
      invalidate()
      work.hidden = true
      permit()
      if (!pendingIndex) note.replaceChildren(hint('范围已改动，重新分析后才能确认。'))
    }
    function indexEditing() {
      pendingIndex = true
      invalidate()
      permit()
      refresh.disabled = true
      note.replaceChildren(hint('请保存菜单或选择样本后再分析。'), button('放弃未提交的索引调整', () => draw(false), 'quiet'))
    }
    function normalizeEntry(feedback: HTMLElement) {
      try {
        const value = splitEntry(draft.entry, draft.params)
        draft.entry = entry.value = value.file
        draft.params = params.value = value.params
      } catch (error) {
        menuFields.open = true
        feedback.replaceChildren(warning(describe(error)))
        return false
      }
      return true
    }
    function analyze() {
      if (pendingIndex || !normalizeEntry(note)) return
      return run('locateAnalyze', { query: cloneQuery(draft), catalogDigest: catalog.digest }, note)
    }
    function freeze() {
      permit()
      if (confirm.disabled) return
      return run('locateFreeze', {
        query: cloneQuery(draft), analysis: data.analysis, revision: data.revision,
        reason: adjusted ? reason.trim() : '', confirmed: limited && condition.field.checked,
      }, freezeError)
    }
    why.addEventListener('input', () => {
      reason = why.value
      invalidate()
      permit()
    })
    condition.field.addEventListener('change', permit)

    const entry = input('精确入口', draft.entry, '指定入口，如 pages/Visit.csp')
    const query = input('业务入口名称', draft.query, '功能名称、菜单或页面')
    const menuId = input('选中菜单 ID', draft.menuId)
    const params = input('入口参数', draft.params, '原始参数，未指定留空')
    const permission = input('已核实的权限组', draft.permission)
    for (const [node, key] of [[entry, 'entry'], [query, 'query'], [menuId, 'menuId'],
      [params, 'params'], [permission, 'permission']] as const) {
      node.addEventListener('input', () => {
        if(key!=='permission')delete draft.directory
        if (key === 'query') {
          entry.value = draft.entry = ''
          menuId.value = draft.menuId = ''
          params.value = draft.params = ''
        } else if (key === 'entry' && draft.menuId) {
          menuId.value = draft.menuId = ''
          params.value = draft.params = ''
        }
        draft[key] = node.value.trim()
        changed()
      })
      onEnter(node, analyze)
    }
    function choose(file: string, candidate?: Candidate) {
      if (pendingIndex || candidate?.menu && !candidate.eligible) return
      delete draft.directory
      draft.entry = entry.value = file
      draft.menuId = menuId.value = candidate?.menu?.id ?? ''
      draft.params = params.value = candidate?.menu?.params ?? ''
      // A menu's required group is not proof that this user belongs to it.
      changed()
      void analyze()
    }

    const origin = sources({
      handle: identity, catalog, site, dirty: indexEditing, choose,
      index: (action, data, feedback) => {
        if (normalizeEntry(feedback)) void run(action, { ...data, catalogRevision: catalog.revision }, feedback)
      },
    })
    const menuFields = fold('菜单名称、参数和权限',
      field('业务入口名称', query), pair(field('选中菜单 ID', menuId), field('入口参数', params)),
      field('已核实的权限组', permission, '仅用于核对实际菜单可见范围。'))
    if (!r.entry && (catalog.menus.length||data.directory)) menuFields.open = true
    const identify = el('div', 'ib-line')
    identify.append(entry, refresh)

    function fileLine(file: LocatedFile) {
      const group = el('div', 'lc-file')
      const line = el('div', 'ib-line')
      line.append(el('code', '', file.file), el('span', 'lc-purpose lc-' + file.purpose, purpose[file.purpose]))
      group.append(line, hint(roles[file.role] + ' · ' + file.reason))
      const links = el('div', 'ib-line')
      const via = file.role === 'dependency' ? r.links.find(e => e.to === file.file && e.from) : undefined
      if (via&&catalog.files.some(f=>f.file===via.from)) {
        links.append(hint(via.from), origin.jump(via.from, via.line))
      } else if (file.sha256) {
        links.append(origin.jump(file.file, file.line || 1, file.sha256))
      }
      if (file.role !== 'entry' && file.purpose !== 'reference') {
        const excluded = file.purpose === 'excluded'
        const action = button(excluded ? '撤回排除' : '排除', () => {
          if (pendingIndex) return
          const remove = (items: string[]) => items.filter(s => s.toLowerCase() !== file.file.toLowerCase())
          draft.extras = remove(draft.extras)
          draft.excluded = remove(draft.excluded)
          if (!excluded) draft.excluded.push(file.file)
          extras.value = draft.extras.join('\n')
          excludedFiles.value = draft.excluded.join('\n')
          changes.open = true
          changed()
          void analyze()
        }, 'link')
        action.setAttribute('aria-label', (excluded ? '撤回排除 ' : '排除 ') + file.file)
        links.append(action)
      }
      if (links.childElementCount) group.append(links)
      return group
    }

    if (data.stale) editor.append(hint('原计划与本次范围或版本不一致，请重新确认。'))
    const slot=el('div','lc-directory')
    const renderPicks=(picks:DirectoryPicks)=>directoryPicks(picks,identity.epoch,draft,(choice,item,file)=>{
      if(pendingIndex||pending)return
      draft.directory=choice
      draft.entry=entry.value=file
      draft.params=params.value=item.params
      draft.menuId=menuId.value=''
      changed()
      void analyze()
    },file=>{
      if(pendingIndex||pending)return
      if(!draft.extras.some(v=>v.toLowerCase()===file.toLowerCase())){
        draft.extras=[...draft.extras,file]
        extras.value=draft.extras.join('\n')
        changed()
      }
      changes.open=true
      extras.focus()
    })
    if(data.directory)slot.append(renderPicks(data.directory))
    const browse=button('检索完整目录',()=>root.dispatchEvent(new CustomEvent('browse-source-directory',{bubbles:true})),'link','search')
    const lookup=el('div','ib-line')
    lookup.append(browse,hint('按菜单、页面字段、脚本内容、文件名或个人标签补查'))
    editor.append(slot,lookup)
    const currentTerm=()=>draft.query===data.query.query?(data.directory?.query||draft.query):draft.query
    directoryTargets.set(root,()=>pending||!slot.isConnected||!site.version?undefined:{site,handle,term:currentTerm(),resume})
    async function resume(preferred:string){
      if(pending||!slot.isConnected)return
      pending=true
      root.inert=true
      try{
        const picks=await request<DirectoryPicks>('directorySuggest',{
          ...identity,site,term:currentTerm(),preferred,
        })
        if(!slot.isConnected)return
        data.directory=picks
        if(draft.directory&&draft.directory.stamp!==picks.stamp){
          changed()
          message.replaceChildren(hint('目录快照已更新，原选择需要重新核对。其他输入已保留。'))
        }
        const panel=renderPicks(picks)
        slot.replaceChildren(panel)
        if(preferred){
          editor.hidden=false
          panel.open=true
          headline()
          panel.scrollIntoView?.({block:'nearest'})
          panel.querySelector<HTMLButtonElement>('.dx-hit button')?.focus()
        }
      }catch(error){
        if(!slot.isConnected)return
        if(draft.directory)changed()
        message.replaceChildren(warning(describe(error),()=>void resume(''),'刷新候选'))
      }finally{
        pending=false
        root.inert=false
      }
    }
    if (r.entry) editor.append(el('code', 'lc-entry', r.entry), hint(r.selected ? '菜单 ' + r.selected + ' · ' + (r.candidates.find(c => c.id === r.selected)?.menu?.params || '空参数') : '本次入口'))
    else if (cold&&!data.directory) editor.append(hint('还没有本院索引，可以先指定已知入口或选择本地样本。支持 CSP、JS、CSS 和 CLS。'))
    const targets = fold('候选入口 · ' + r.candidates.length)
    targets.open = !r.entry
    for (const candidate of r.candidates) {
      const group = el('div', 'lc-item')
      const menu = candidate.menu
      const title = menu ? menu.id + ' · ' + (menu.path || menu.name) : candidate.name
      group.append(el('strong', '', title), el('code', 'lc-candidate', candidate.file))
      if (menu) {
        group.append(hint([menu.name, menu.params || '空参数', menu.permission && '权限组 ' + menu.permission,
          !menu.enabled && '停用', menu.script && '跳转脚本 ' + menu.script].filter(Boolean).join(' · ')))
      }
      group.append(hint(candidate.reason))
      const options = el('div', 'ib-line')
      if (catalog.files.some(f => f.file === candidate.file)) options.append(origin.jump(candidate.file, candidate.line || 1))
      const chosen = menu ? r.selected === menu.id : r.entry === candidate.file
      if (chosen) options.append(hint('已选入口'))
      else {
        const pick = button('选择入口', () => choose(candidate.file, candidate), 'link')
        pick.disabled = !!menu && (!candidate.eligible || !menu.enabled || !sameSite(menu, site))
        pick.setAttribute('aria-label', '选择入口 ' + candidate.id)
        options.append(pick)
      }
      group.append(options)
      targets.append(group)
    }
    if (r.candidates.length) editor.append(targets)
    const extras = linesInput('手工补入', draft.extras, items => { draft.extras = items; changed() })
    const excludedFiles = linesInput('排除文件', draft.excluded, items => { draft.excluded = items; changed() })
    const changes = fold('补入或排除文件', field('手工补入', extras), field('排除文件', excludedFiles))
    changes.open = adjusted
    editor.append(menuFields, identify, changes, note)

    if (cold) editor.append(origin.panel)
    if (r.issues.length && !(cold && !r.entry && !draft.entry && !draft.menuId && !draft.params)) {
      const issues = el('div', 'lc-issues')
      issues.append(el('strong', '', exact ? '仍需核实' : '请核对入口'), el('div', '', r.issues[0]))
      if (r.issues.length > 1) {
        const more = fold('其他待核实项 · ' + (r.issues.length - 1))
        for (const text of r.issues.slice(1)) more.append(el('div', '', text))
        issues.append(more)
      }
      work.append(issues)
    }
    if (exact) {
      const manifest = fold('本次取码 · ' + planned.length + ' 个文件')
      manifest.open = planned.length <= 5
      for (const file of planned) manifest.append(fileLine(file))
      work.append(manifest)
    }
    const reference = r.files.filter(file => file.purpose === 'reference')
    const omitted = r.files.filter(file => file.purpose === 'excluded')
    if (omitted.length) work.append(fold('已排除 · ' + omitted.length, ...omitted.map(fileLine)))
    if (r.links.length) {
      const links = fold('引用依据 · ' + r.links.length)
      links.dataset.locatorSection = 'links'
      for (const edge of r.links) {
        const row = el('div', 'lc-item')
        const line = el('div', 'ib-line')
        line.append(el('code', '', edge.from), origin.jump(edge.from, edge.line))
        row.append(line, hint(edge.reference + (edge.to ? ' → ' + edge.to : '')))
        if (edge.issue) row.append(hint(edge.issue))
        links.append(row)
      }
      work.append(links)
    }
    if (reference.length || r.regression.length) {
      const regression = fold(draft.directory?'其余引用与回归入口':'反向使用者与回归入口',
        hint(draft.directory?'未选的本院样本引用和反向使用者仅供参考，不进入本次取码清单。':'其他业务页面仅作参考，不在本次修改范围内。'))
      regression.dataset.locatorSection = 'regression'
      for (const item of reference) regression.append(fileLine(item))
      for (const item of r.regression) regression.append(el('div', 'lc-item', item))
      work.append(regression)
    }
    if (exact && !active) {
      const previous = data.history[0]
      if (previous && sameSite(previous.site, site)) {
        const names = planned.map(file => file.file)
        const added = names.filter(file => !previous.files.includes(file))
        const removed = previous.files.filter(file => !names.includes(file))
        if (added.length || removed.length) {
          const delta = el('div', 'lc-delta')
          delta.append(hint('对比清单 v' + previous.revision))
          if (added.length) delta.append(el('div', '', '新增 ' + added.join('、')))
          if (removed.length) delta.append(el('div', '', '移出 ' + removed.join('、')))
          work.append(delta)
        }
      }
      if (adjusted) checks.append(field('范围调整依据', why))
      if (limited) checks.append(condition.line)
      actions.append(hint('仅保存清单，暂不取码。'), confirm)
      work.append(checks, actions, freezeError)
    }
    work.hidden = dirty
    editor.append(work)
    if (!cold) editor.append(origin.panel)
    if (catalog.files.length) editor.append(fold('精确搜索源码', origin.search))
    if (data.history.length) editor.append(planHistory(data.history))
    editor.append(origin.excerpt)
    permit()
    if (active && data.frozen) {
      const plan = data.frozen
      next.append(el('div', 'lc-summary', 'v' + plan.revision + ' · ' + plan.entry + ' · ' + plan.files.length + ' 个文件'))
      if (limited) next.append(hint(r.firstRound
        ? data.query.directory?'仅确认本轮入口和所选文件，取回后核实版本和依赖。':'首轮仅确认已知入口及静态脚本，取回源码后仍需核实依赖。'
        : '本轮仍有待核实项，查看清单可逐条核对。'))
      const extension = el('div', 'lc-after')
      next.append(extension)
      after?.(extension, identity, data)
    }
  }
  void run('locateGet')
}
