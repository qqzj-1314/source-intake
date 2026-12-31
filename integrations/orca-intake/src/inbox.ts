import { request } from './bridge'
import type { CaseRow, Listings, Settings, WorkspaceFields } from './case-types'
import { button, call, describe, el, field, hint, icon, input, onEnter, stamp, status, statusBadge, warning, type Context, type DetailExtension } from './inbox-dom'
import { detailPane } from './inbox-detail'
import { confirmDiscard } from './inbox-project'
import { diagnosticsPane, manualPane, settingsPane } from './inbox-forms'
import { botSetupButton } from './inbox-bot-setup'
import { directoryPane, directoryTargets } from './directory-ui'
import { localTargets } from './directory-local'
import { sourceMapPane } from './source-map-ui'

type Mode = 'recent' | 'pending' | 'bos'
type Batch = { query: string; selected: string; scroll: number; data?: Listings; filter?: string }
function batch(): Batch { return { query: '', selected: '', scroll: 0 } }
function identity(row: CaseRow) { return row.archiveId || row.key || row.info.number }
function localDate(offset: number) {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}

export function mountInbox(app: HTMLElement, practice: () => void, extend?: DetailExtension) {
  const root = el('div', 'inbox')
  app.replaceChildren(root)
  let settings: Settings
  let mode: Mode = 'recent'
  let batches = { recent: batch(), pending: batch(), bos: batch() }
  let serial = 0
  let lookupGeneration = 0
  let statusFilter = 'work'
  let writing = false
  let active: HTMLButtonElement[] = []
  let tabStop: HTMLButtonElement | undefined
  // Local filtering reuses only rows from the same response. A new account or
  // refresh gets fresh objects, even if its archive IDs happen to match.
  const localRows = new WeakMap<CaseRow, { node: HTMLButtonElement; item: HTMLElement }>()

  const toolbar = el('div', 'ib-top')
  const alias = el('span', 'ib-hint')
  const create = button('手工建档', () => manual(), 'secondary', 'plus')
  const settingsButton = button('设置', () => configure(), 'quiet ib-tool', 'gear')
  const diagnostic = button('自检', () => diagnosticsPane(detail, begin(true)), 'quiet ib-tool', 'pulse')
  // Start the pane before asking the form to render, including on compact screens.
  const exercise = button('本地练习', () => {
    ++serial
    window.removeEventListener('focus', verify)
    document.removeEventListener('visibilitychange', verify)
    practice()
  }, 'quiet ib-tool', 'flask')
  const catalog = button('源码目录', () => openDirectory(), 'link', 'folder')
  const map = button('源码地图', () => openCatalog(true), 'secondary ib-map', 'table')
  toolbar.append(el('h1', '', '我的需求'), alias, catalog, map, create, settingsButton, diagnostic, exercise)

  const main = el('div', 'desk')
  const list = el('section', 'list')
  list.setAttribute('aria-label', '需求列表')
  const detail = el('section', 'detail')
  detail.setAttribute('aria-label', '需求详情')
  main.append(list, detail)
  const tabs = el('div', 'ib-tabs')
  const recent = button('最近处理', () => switchTo('recent'))
  const pending = button('待处理', () => switchTo('pending'))
  const bos = button('BOS 需求', () => switchTo('bos'))
  const refresh = button('刷新', () => mode !== 'bos' ? loadRecent() : search(), 'quiet ib-tool', 'refresh')
  tabs.append(recent, pending, bos, refresh)
  const filter = el('div', 'filter')
  const query = input('搜索单号、标题或医院')
  query.className = ''
  query.maxLength = 120
  const clear = button('清空', () => {
    query.value = ''
    update()
    query.focus()
  }, 'quiet ib-tool clear', 'close')
  const go = button('查询', search, 'link')
  filter.append(icon('search'), query, clear, go)
  const dateRange = el('div', 'ib-date-range')
  const dateBox = el('details', 'ib-dates')
  const dateTitle = el('summary')
  const dates = el('div', 'ib-pair')
  const from = input('开始日期', localDate(-29), '', 'date')
  const until = input('结束日期', localDate(0), '', 'date')
  const quickDate = button('', () => {
    const days = from.value === localDate(-29) && until.value === localDate(0) ? 90 : 30
    from.value = localDate(1 - days)
    until.value = localDate(0)
    dateSummary()
    void search()
  }, 'link')
  function dateSummary() {
    const isDefault = from.value === localDate(-29) && until.value === localDate(0)
    const isLong = from.value === localDate(-89) && until.value === localDate(0)
    dateTitle.textContent = isDefault ? '近 30 天' : isLong ? '近 90 天' : (from.value || '开始') + ' 至 ' + (until.value || '结束')
    quickDate.textContent = isDefault ? '扩至 90 天' : '恢复 30 天'
    quickDate.setAttribute('aria-label', quickDate.textContent)
  }
  for (const field of [from, until]) field.addEventListener('change', () => {
    dateSummary()
    if (mode === 'bos') update()
  })
  dateSummary()
  dates.append(field('开始', from), field('结束', until))
  dateBox.append(dateTitle, dates, hint('包含开始和结束当天。按单号查询时不限日期。'))
  dateRange.append(dateBox, quickDate)
  const filters = el('div', 'ib-status-filters')
  filters.setAttribute('role', 'group')
  filters.setAttribute('aria-label', 'BOS 需求状态')
  const notice = el('div', 'ib-notice')
  const count = el('div', 'result-label')
  count.setAttribute('aria-live', 'polite')
  const rows = el('div', 'rows')
  const legacy = button('预览旧档案', previewLegacy, 'quiet', 'folder')
  legacy.title = '选择旧档案的 requirement.json，仅预览'
  const bottom = el('div', 'ib-bottom')
  bottom.append(legacy)
  list.append(tabs, filter, dateRange, filters, notice, count, rows, bottom)

  // Each navigation retires its requests. A late detail or an old account's
  // results cannot populate the new pane. Only mutating operations lock UI.
  function context(retire = true): Context {
    const id = retire ? ++serial : serial
    const current = () => root.isConnected && id === serial
    return {
      settings, extend, current, back,
      report: async task => {
        if (writing || !current()) return
        writing = true
        toolbar.inert = main.inert = true
        try { await task() }
        finally {
          writing = false
          toolbar.inert = main.inert = false
        }
      },
    }
  }
  function begin(expose: boolean) {
    if (!main.classList.contains('view-detail') || rows.clientHeight) batches[mode].scroll = rows.scrollTop
    if (notice.querySelector('.status')) notice.replaceChildren()
    main.classList.toggle('view-detail', expose)
    detail.replaceChildren()
    return context()
  }
  function back() {
    begin(false)
    rows.scrollTop = batches[mode].scroll
    const last = tabStop
    if (mode !== 'bos' && !batches[mode].data) { void loadRecent(); return }
    if (mode !== 'bos' && last?.getAttribute('aria-current') === 'true') {
      const previous = batches[mode].data?.rows.find(r => identity(r) === batches[mode].selected)
      if (previous) display(previous, 'recent', false)
      else overview()
    } else overview()
    const focus = last ?? query
    focus.focus({ preventScroll: true })
  }
  function configure(message = '') {
    settingsPane(detail, begin(true), value => { void start(value) }, message)
  }
  function manual(initial?: CaseRow) {
    manualPane(detail, begin(true), row => display(row, 'manual'), initial)
  }

  function overview() {
    const out = el('div', 'ib-start')
    if (mode === 'pending' && !batches.pending.data?.rows.length) {
      out.append(icon('folder'), el('h2', '', '待处理'), hint('删除本地项目后，可在这里重新建档。'))
    } else if (mode === 'recent' && !batches.recent.data) {
      out.append(icon('folder'), el('p', '', notice.querySelector('.failure') ? '最近处理暂不可用' : '正在读取本地档案…'))
    } else if (mode === 'recent' && !batches.recent.data?.rows.length && !batches.recent.data?.error) {
      out.append(icon('folder'), el('h2', '', '从一条需求开始'))
      if (!settings.acceptor || !settings.configured) {
        out.append(hint('连接 BOS 查看个人待办，也可以直接手工建档。'),
          button('设置 BOS 连接', () => configure(), 'secondary', 'gear'))
      } else {
        out.append(hint('最近处理的需求将保留在这里。'), button('查看我的 BOS 需求', () => switchTo('bos'), 'secondary', 'search'))
      }
    } else {
      out.append(icon('file'), el('p', '', '选择需求查看详情'), hint('浏览时不会建档或下载附件。'))
    }
    detail.replaceChildren(out)
  }
  function mark(selected = active.find(row => row.dataset.key === batches[mode].selected)) {
    if (tabStop) {
      tabStop.setAttribute('aria-current', 'false')
      tabStop.tabIndex = -1
    }
    tabStop = selected ?? active[0]
    if (tabStop) {
      tabStop.setAttribute('aria-current', String(!!selected))
      tabStop.tabIndex = 0
    }
  }
  function refreshHeader() {
    recent.setAttribute('aria-pressed', String(mode === 'recent'))
    pending.setAttribute('aria-pressed', String(mode === 'pending'))
    bos.setAttribute('aria-pressed', String(mode === 'bos'))
    query.value = batches[mode].query
    clear.hidden = !query.value
    quickDate.hidden = /^\d+$/.test(query.value.trim())
    query.placeholder = mode !== 'bos' ? '搜索单号、标题或医院' : '输入单号或标题'
    query.setAttribute('aria-label', query.placeholder)
    go.hidden = dateRange.hidden = mode !== 'bos'
  }
  function drawStatuses(data?: Listings) {
    filters.replaceChildren()
    if (mode !== 'bos' || !data?.statuses || !data.snapshot) return
    const shortcuts = el('div', 'ib-status-shortcuts')
    const choices = el('div', 'ib-status-choices')
    for (const {value, label, count} of data.statuses) {
      const chip = button(label, () => {
        if (value !== statusFilter) void queryList(value)
      }, 'ib-status-option')
      chip.setAttribute('aria-pressed', String(value === statusFilter))
      chip.setAttribute('aria-label', label + ' ' + count + ' 条')
      chip.append(el('span', 'ib-status-count', String(count)))
      const group = value === 'work' || value === 'all' ? shortcuts : choices
      group.append(chip)
    }
    filters.append(shortcuts)
    if (choices.childElementCount) filters.append(choices)
  }
  function drawCount(data: Listings | undefined, length: number) {
    const at = mode === 'bos' && stamp(data?.at)
    const total = mode === 'bos' ? data?.total ?? length : length
    const label = length < total ? '已显示 ' + length + ' / ' + total + ' 条' : total + ' 条'
    count.hidden = !data || (!length && !!(data.stale || data.error))
    count.textContent = count.hidden ? '' : [label, mode === 'bos' && settings.acceptor,
      at && (data?.stale ? '上次 ' : '') + at].filter(Boolean).join(' · ')
  }
  function rowButton(row: CaseRow, showArrow = true) {
    const { info } = row
    const node = button('', () => {
      if (writing || !node.isConnected) return
      batches[mode].selected = identity(row)
      mark(node)
      if (mode === 'bos') void lookup(info.number)
      else if (row.workspaceStamp) void checkLocation(row, true)
      else display(row, 'recent')
    }, 'case-row')
    node.dataset.key = identity(row)
    node.setAttribute('aria-current', 'false')
    node.tabIndex = -1
    const lines = el('div', 'row-info')
    const origin = info.hospital || row.suggested || (info.group ? '发起组 · ' + info.group : '待确认医院')
    const hospital = el('span', 'hospital', origin)
    hospital.title = origin
    if (info.source === 'BOS' && (mode === 'bos' || info.bosStatus))
      lines.append(statusBadge(info.bosStatus, mode !== 'bos'))
    lines.append(el('span', 'number', info.number), hospital)
    const tag = row.workspace === 'missing' ? '目录缺失' : row.workspace === 'pending' ? '待处理' :
      row.workspace === 'blocked' ? '需核对' : mode === 'recent' ? (info.source === 'manual' ? '手工' : 'BOS') :
      (row.archiveId ? '已建档' : '查看')
    lines.append(el('span', 'ib-kind', tag))
    node.append(el('strong', '', info.title || '未命名需求'), lines)
    if (showArrow) node.append(icon('arrow'))
    return node
  }
  function listItem(row: CaseRow) {
    const cached = localRows.get(row)
    if (cached) return cached
    const deletable = mode === 'recent' && !!row.archiveId && row.workspace !== 'blocked'
    const node = rowButton(row, !deletable)
    let item: HTMLElement = node
    if (deletable) {
      item = el('div', 'ib-task')
      const discard = button('', () => {
        if (writing || !node.isConnected) return
        batches[mode].selected = identity(row)
        mark(node)
        void confirmDiscard(detail, begin(true), row, toPending)
      }, 'quiet ib-delete', 'trash')
      discard.title = '删除本地项目并转待处理'
      discard.setAttribute('aria-label', '删除项目 ' + row.info.number)
      item.append(node, discard)
    }
    const result = { node, item }
    if (mode !== 'bos') localRows.set(row, result)
    return result
  }
  function appendMore() {
    if (mode === 'bos' && batches.bos.data?.next) {
      const more = button('加载更多', () => loadMore(more), 'link')
      rows.append(more)
    }
  }
  function drawList() {
    const state = batches[mode]
    drawStatuses(state.data)
    const keyword = state.query.trim().toLowerCase()
    let visible = state.data?.rows ?? []
    if (mode !== 'bos' && keyword) visible = visible.filter(({ info }) =>
      [info.number, info.title, info.hospital].some(v => v.toLowerCase().includes(keyword)))
    drawCount(state.data, visible.length)
    const items = visible.map(listItem)
    if (!items.length || items.length !== active.length || items.some(({ node }, i) => node !== active[i])) {
      active = items.map(({ node }) => node)
      rows.replaceChildren(...items.map(({ item }) => item))
      appendMore()
    }
    if (!active.length && state.data) {
      const empty = el('div', 'empty')
      const hasError = !!notice.childElementCount || state.data?.stale || state.data?.error
      if (!hasError) {
        const all = mode === 'bos' && state.data.statuses?.find(item => item.value === 'all')
        if (all && all.count && statusFilter !== 'all') {
          empty.append(el('p', '', '当前状态下没有需求'),
            button('查看全部 ' + all.count + ' 条', () => queryList('all'), 'link'))
        } else {
          empty.append(el('p', '', mode !== 'bos' ? keyword ? '本地没有匹配的需求' : mode === 'pending' ? '还没有待处理的需求' : '还没有最近处理的需求' : '没有符合条件的 BOS 需求'))
        }
        if (mode === 'recent' && !keyword) empty.append(botSetupButton(detail, configure))
        if (mode === 'recent') empty.append(button(keyword ? '在 BOS 查找' : '查看 BOS 需求', () => {
          batches.bos.query = state.query
          switchTo('bos', true)
        }, 'link'))
      }
      rows.append(empty)
    }
    mark()
    rows.scrollTop = state.scroll
  }

  function toPending(row: CaseRow) {
    if (batches.recent.data)
      batches.recent.data.rows = batches.recent.data.rows.filter(item => item.archiveId !== row.archiveId)
    batches.recent.selected = ''
    batches.bos = batch()
    mode = 'pending'
    batches.pending = { ...batch(), selected:identity(row),data:{rows:[row],account:settings.account,at:new Date().toISOString()} }
    refreshHeader()
    drawList()
    display(row,'recent')
    notice.replaceChildren(status(row.recycledTo ? '项目已移入工作台回收站' : '已转为待处理'))
    const ctx = context(false)
    void call<Listings>(ctx, 'recent',{pending:true}).then(value=>{
      if(!ctx.current())return
      guard(value)
      batches.pending.data = value
      if(value.error)notice.replaceChildren(warning(value.error,loadRecent))
      drawList()
    }).catch(e=>{ if(ctx.current())listError(e,loadRecent) })
  }
  const archive = (row: CaseRow) => {
    const recentRows = batches.recent.data?.rows ?? []
    batches.recent = {
      ...batch(), selected: identity(row), data: {
        at: row.archivedAt ?? new Date().toISOString(), account: settings.account,
        rows: [row, ...recentRows.filter(r => r.archiveId !== row.archiveId &&
          (r.info.source !== row.info.source || r.info.number !== row.info.number))],
      },
    }
    batches.bos = batch()
    batches.pending = batch()
    mode = 'recent'
    notice.replaceChildren()
    refreshHeader()
    drawList()
    display(row, 'recent')
  }
  root.addEventListener('browse-source-directory',()=>openDirectory(undefined,true))
  function openDirectory(row?:CaseRow, useReview=false) {
    openCatalog(false,row,useReview)
  }
  function openCatalog(editMap:boolean,row?:CaseRow,useReview=false) {
    if(writing||!settings||!root.isConnected||root.querySelector('.dx'))return
    const prior=document.activeElement
    const page=el('section','dx')
    const ctx=context(false)
    root.append(page)
    toolbar.hidden=main.hidden=true
    const panel={...ctx,current:()=>page.isConnected&&settings.epoch===ctx.settings.epoch,back:()=>{
      page.remove()
      toolbar.hidden=main.hidden=false
      if(prior instanceof HTMLElement&&prior.isConnected)prior.focus()
      else (editMap?map:catalog).focus()
    }}
    if(editMap)return sourceMapPane(page,panel)
    const review=directoryTargets.get(detail.querySelector('.lc')||detail)?.()
    const local=localTargets.get(detail.querySelector('.pr')||detail.querySelector('.ib-extension')||detail)
    directoryPane(page,panel,row?.info,review,useReview,local && { ...local, focus() {
      main.classList.add('view-detail')
      local.focus()
    }})
  }
  function display(row: CaseRow, kind: 'preview' | 'recent' | 'manual' | 'legacy', expose = true, link?: CaseRow) {
    const ctx = begin(expose)
    detailPane(detail, ctx, row, {
      mode: kind, candidates: batches.recent.data?.rows ?? [], link,
      edit: manual, archived: archive, lookup, directory:()=>openDirectory(row),
      refresh:()=>{ if(ctx.current())void checkLocation(row,true) },
    })
  }
  async function checkLocation(row:CaseRow,expose=false) {
    const ctx=expose?begin(true):context(false)
    if(expose)detail.append(status('正在读取项目…'))
    try {
      const state=await call<WorkspaceFields>(ctx,'workspaceStatus',{archiveId:row.archiveId,version:row.version})
      if(!ctx.current()||writing)return
      if((state.workspace==='pending')!==(mode==='pending'))return loadRecent()
      const changed=state.workspace!==row.workspace
      Object.assign(row,state,{workspace:state.workspace})
      if (changed) {
        localRows.delete(row)
        drawList()
      }
      if(changed||expose)display(row,'recent',expose||main.classList.contains('view-detail'))
    } catch {
      if(ctx.current()&&!writing)await loadRecent()
    }
  }
  function guard(value: Listings) {
    if (value.account === settings.account) return
    batches = { recent: batch(), pending: batch(), bos: batch() }
    refreshHeader()
    drawList()
    overview()
    throw new Error('账号已切换，请重新打开设置。')
  }
  function listError(error: unknown, retry: () => void) {
    const state = batches[mode]
    const message = describe(error)
    if (state.data) state.data = { ...state.data, stale: true, error:message }
    notice.replaceChildren(warning(message, retry))
    if (mode !== 'bos' && !state.data) overview()
    drawList()
  }
  async function loadRecent() {
    if (mode === 'bos') return
    const currentBatch = batches[mode]
    const ctx = begin(false)
    notice.replaceChildren(status(mode==='pending'?'正在读取待处理…':'正在读取最近处理…'))
    overview()
    try {
      const value = await call<Listings>(ctx, 'recent',mode==='pending'?{pending:true}:{})
      if (!ctx.current()) return
      guard(value)
      currentBatch.data = value
      notice.replaceChildren()
      if (value.error) notice.append(warning(value.error, loadRecent))
      drawList()
      overview()
      const current = value.rows.find(r => identity(r) === currentBatch.selected) ?? value.rows[0]
      if (current && !currentBatch.query) {
        currentBatch.selected = identity(current)
        mark()
        display(current, 'recent', false)
      }
    } catch (error) {
      if (ctx.current()) listError(error, loadRecent)
    }
  }
  function switchTo(next: Mode, force = false) {
    if (mode === next && !force) return
    if (!main.classList.contains('view-detail') || rows.clientHeight) batches[mode].scroll = rows.scrollTop
    ++serial
    main.classList.remove('view-detail')
    mode = next
    notice.replaceChildren()
    refreshHeader()
    drawList()
    overview()
    if (mode !== 'bos') void loadRecent()
    else if (!batches.bos.data || force) void search()
    else if (batches.bos.data.error) notice.append(warning(batches.bos.data.error, search))
  }
  function enabled(listOnly = false) {
    if ((listOnly && !settings.acceptor.trim()) || !settings.configured) {
      const reason = listOnly && !settings.acceptor.trim() ? '请先设置 BOS 接受人。' : '请先设置 BOS 连接凭据。'
      notice.replaceChildren(warning(reason, () => configure(reason), '设置'))
      if (!settings.configured) configure(reason)
      return false
    }
    return true
  }
  function matchFilter(filter: string) {
    // Never relabel an earlier query's rows as the cache for a different name,
    // date interval or number. The worker keys its cache by epoch and filter.
    if (batches.bos.filter !== filter) {
      batches.bos = { ...batch(), query: query.value, filter }
      drawList()
    }
  }
  async function loadMore(more: HTMLButtonElement) {
    const current = batches.bos
    const prior = current.data
    if (!prior?.next || more.disabled || mode !== 'bos') return
    const text = query.value.trim()
    if (current.filter !== JSON.stringify([text, from.value, until.value])) {
      notice.replaceChildren(hint('条件已更改，请点击查询。'))
      return
    }
    const ctx = context(false)
    const gen = lookupGeneration
    more.disabled = true
    more.textContent = '正在加载…'
    try {
      const part = await call<Listings>(ctx, 'search', {query:text, date:from.value, date2:until.value, statusFilter, next:prior.next})
      if (!ctx.current() || gen !== lookupGeneration || batches.bos !== current) return
      guard(part)
      if (part.snapshot !== prior.snapshot || part.at !== prior.at || part.total !== prior.total || !part.rows.length) throw Error('列表已更新，请重新查询。')
      current.scroll = rows.scrollTop
      current.data = {...prior, rows:[...prior.rows, ...part.rows], next:part.next}
      const added = part.rows.map(row => rowButton(row))
      active.push(...added)
      more.replaceWith(...added)
      appendMore()
      drawCount(current.data, active.length)
      added[0].focus({ preventScroll: true })
    } catch (e) {
      if (ctx.current() && gen === lookupGeneration) notice.replaceChildren(warning(describe(e), search))
    } finally {
      more.disabled = false
      more.textContent = '加载更多'
    }
  }
  function search() { return queryList() }
  async function queryList(choice?: string) {
    if (mode !== 'bos') return
    const text = query.value.trim()
    batches.bos.query = query.value
    if (/^\d+$/.test(text)) {
      await lookup(text, undefined, true)
      return
    }
    if (!enabled(true)) return
    if (!from.value || !until.value || from.value > until.value) {
      dateBox.open = true
      notice.replaceChildren(warning('请检查起止日期。'))
      return
    }
    const filter = JSON.stringify([text, from.value, until.value])
    matchFilter(filter)
    const previous = batches.bos.data
    const snapshot = choice ? previous?.snapshot : undefined
    const requested = choice ?? statusFilter
    const ctx = begin(false)
    const generation = ++lookupGeneration
    dateBox.open = false
    overview()
    notice.replaceChildren()
    if (!snapshot) notice.append(status('正在查询个人需求…'))
    try {
      const data = await call<Listings>(ctx, 'search', {
        query: text, date: from.value, date2: until.value, statusFilter: requested,
        ...(snapshot ? { snapshot } : {}),
      })
      if (!ctx.current() || lookupGeneration !== generation) return
      guard(data)
      if (snapshot && data.snapshot !== snapshot) throw Error('列表已更新，请重新查询。')
      if (snapshot && previous?.stale) {
        data.stale = true
        data.error = previous.error
      }
      statusFilter = requested
      batches.bos = { ...batch(), query: query.value, data, filter }
      notice.replaceChildren()
      if (data.error || data.stale) notice.append(warning(data.error || '查询失败，显示上次结果。', search))
      drawList()
      if (choice) filters.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({preventScroll:true})
    } catch (error) {
      if (ctx.current() && lookupGeneration === generation) listError(error, search)
    }
  }
  async function lookup(number: string, link?: CaseRow, single = false) {
    if (!enabled()) return
    if (single) matchFilter(number)
    const ctx = begin(true)
    const generation = ++lookupGeneration
    notice.replaceChildren()
    const out = el('article')
    out.append(button('返回列表', back, 'quiet', 'back'), status('正在读取 ' + number + '…'))
    detail.append(out)
    try {
      const value = await call<CaseRow>(ctx, 'detail', { number })
      if (!ctx.current() || lookupGeneration !== generation) return
      if (value.info.number !== number) throw Error('BOS 返回的单号不一致，请重新查询。')
      if (single) {
        batches.bos = { query: query.value, scroll: 0, selected: identity(value), filter: number,
          data: { rows: [value], at: new Date().toISOString(), account: settings.account } }
        drawList()
      }
      display(value, 'preview', true, link)
    } catch (error) {
      if (!ctx.current() || lookupGeneration !== generation) return
      out.replaceChildren(button('返回列表', back, 'quiet', 'back'),
        warning(describe(error), () => lookup(number, link, single)))
      if (single) listError(error, search)
    }
  }
  async function previewLegacy() {
    const ctx = context(false)
    await ctx.report(async () => {
      notice.replaceChildren(status('请选择旧档案的 requirement.json…'))
      try {
        const row = await call<CaseRow | null>(ctx, 'legacy')
        if (!ctx.current()) return
        notice.replaceChildren()
        if (row) display(row, 'legacy')
      } catch (error) {
        if (ctx.current()) notice.replaceChildren(warning(describe(error), previewLegacy))
      }
    })
  }
  function update() {
    const state = batches[mode]
    state.query = query.value
    state.scroll = 0
    clear.hidden = !query.value
    quickDate.hidden = /^\d+$/.test(query.value.trim())
    if (mode !== 'bos') {
      if (!state.data) return
      drawList()
      if (detail.querySelector('.ib-location, :scope > .status') && tabStop?.dataset.key !== state.selected) {
        // A filtered-out archive must not leave its actionable detail visible.
        begin(false)
        overview()
      }
      return
    }
    ++lookupGeneration
    if (detail.querySelector('article > .status')) {
      main.classList.remove('view-detail')
      overview()
    }
    notice.replaceChildren()
    if (state.data) notice.append(hint('点击查询以更新下方结果。'))
  }

  async function start(value?: Settings) {
    const id = ++serial
    root.replaceChildren(status('正在读取接单设置…'))
    try {
      const next = value ?? await request<Settings>('settings')
      if (serial !== id || !root.isConnected) return
      settings = next
      statusFilter = 'work'
      filters.replaceChildren()
      batches = { recent: batch(), pending: batch(), bos: batch() }
      mode = 'recent'
      active = []
      tabStop = undefined
      alias.textContent = settings.account
      notice.replaceChildren()
      detail.replaceChildren()
      rows.replaceChildren()
      count.textContent = ''
      main.classList.remove('view-detail')
      toolbar.hidden=main.hidden=false
      root.replaceChildren(toolbar, main)
      refreshHeader()
      await loadRecent()
    } catch (error) {
      if (serial === id) root.replaceChildren(warning(describe(error), () => start()))
    }
  }

  query.addEventListener('input', update)
  query.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      tabStop?.focus()
    }
    if (event.key === 'Escape' && query.value) clear.click()
  })
  onEnter(query, () => {
    if (mode === 'bos') void search()
    else if (active.length) active[0].click()
    else if (mode !== 'pending' && query.value.trim()) {
      batches.bos.query = query.value
      switchTo('bos', true)
    }
  })
  rows.addEventListener('keydown', event => {
    const at = active.indexOf(document.activeElement as HTMLButtonElement)
    if (at < 0) return
    if (event.key === 'Escape') query.focus()
    const positions: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: active.length - 1 }
    if (Object.hasOwn(positions, event.key)) {
      event.preventDefault()
      active[positions[event.key]]?.focus()
    }
  })
  detail.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && !writing) back()
  })
  rows.addEventListener('scroll', () => {
    if (rows.clientHeight) batches[mode].scroll = rows.scrollTop
  })
  // Recheck the active account on return to the panel. Keep the current
  // selection and draft unless the account epoch changed.
  const verify = async () => {
    if (!root.isConnected) {
      window.removeEventListener('focus', verify)
      document.removeEventListener('visibilitychange', verify)
      return
    }
    if (document.hidden || writing || !settings) return
    const before = settings.epoch
    try {
      const next = await request<Settings>('settings')
      if (root.isConnected && !writing && settings.epoch === before && before !== next.epoch) await start(next)
      else if(root.isConnected && !writing && settings.epoch===before && mode!=='bos' &&
              detail.querySelector('.ib-location:not(.ib-discard)')&&!root.querySelector('.dx')) {
        const row=batches[mode].data?.rows.find(r=>identity(r)===batches[mode].selected)
        const notes=detail.querySelector('.ib-notes')
        if(row?.workspaceStamp)await checkLocation(row)
        if(notes?.isConnected&&!writing&&settings.epoch===before)
          notes.dispatchEvent(new Event('refresh-notes'))
      }
    } catch {
      // A transient settings failure must not discard unsaved map cells or
      // pasted source. The Worker checks the epoch before staging any file.
      if (root.isConnected && !writing && settings.epoch === before && !root.querySelector('.sm, .pr-paste')) await start()
    }
  }
  window.addEventListener('focus', verify)
  document.addEventListener('visibilitychange', verify)
  void start()
}
