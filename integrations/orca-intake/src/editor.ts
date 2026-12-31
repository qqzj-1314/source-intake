import { request } from './bridge'
import { mountPreparation } from './prepare-ui'
import { mountInbox } from './inbox'
import { botButton } from './inbox-bot'

type Item = {
  id: string; number: string; title: string; hospital: string; summary: string; filename: string
}
type Selection = { id: string; query: string; scroll: number }
type Desk = { items: Item[]; selection?: Selection }
type Check = { name: string; ok: boolean; detail: string }
type Line = { kind: 'same' | 'add' | 'remove' | 'limit'; before?: number | null; after?: number | null; text: string }

const app = document.querySelector<HTMLElement>('#app')!
const icons = {
  back: 'M20 12H4m7-7-7 7 7 7',
  chevron: 'm9 5 7 7-7 7',
  right: 'M5 19 19 5M6 5h13v13',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21',
  close: 'm6 6 12 12M18 6 6 18',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  check: 'm4 12 5 5L20 6',
  alert: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5m0 4h.01',
  clip: 'm20 11-8.5 8.5a6 6 0 0 1-8.4-8.4l9-9a4 4 0 0 1 5.6 5.6l-9 9a2 2 0 0 1-2.8-2.8l8.5-8.5',
  flask: 'M9 3h6m-5 0v7l-6 9q-1 2 2 2h12q3 0 2-2l-6-9V3M7 15h10',
  file: 'M13 3H5v18h14V9l-6-6Zm0 0v6h6M9 13h6m-6 4h4',
  diff: 'M2.5 7h7M6 3.5v7m7.5 6.5h7M17 3 6 21',
} as const

// All filenames, request text, check messages and diff lines are plain text.
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', label?: string) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (label !== undefined) node.textContent = label
  return node
}
function icon(name: keyof typeof icons) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  node.setAttribute('viewBox', '0 0 24 24')
  node.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(node.namespaceURI, 'path')
  path.setAttribute('d', icons[name])
  node.append(path)
  return node
}
function button(label: string, action: () => void, cls = 'quiet', glyph?: keyof typeof icons) {
  const node = el('button', cls)
  node.type = 'button'
  if (glyph) node.append(icon(glyph))
  if (label) node.append(el('span', '', label))
  node.addEventListener('click', action)
  return node
}
function failure(error: unknown, retry: () => void) {
  const box = el('div', 'failure')
  box.setAttribute('role', 'alert')
  box.append(icon('alert'), el('span', '', error instanceof Error ? error.message : '操作未完成'), button('重试', retry, 'link'))
  return box
}
function status(label: string) {
  const node = el('div', 'status', label)
  node.setAttribute('role', 'status')
  return node
}

async function init() {
  app.replaceChildren(status('正在读取本地练习…'))
  try {
    const data = await request<Desk>('desk')
    render(data)
  } catch (error) {
    app.replaceChildren(failure(error, init))
  }
}

function render({ items, selection }: Desk) {
  let selected = items.find(item => item.id === selection?.id)
  let showingDetail = !!selected
  let activeRows: HTMLButtonElement[] = []
  const files = new Map<string, string[]>()
  let timer: ReturnType<typeof setTimeout>
  let saving = Promise.resolve()
  let revision = 0
  let launchPending = false
  let listScroll = Math.max(0, selection?.scroll ?? 0)

  const header = el('header')
  const badge = el('span', 'badge')
  badge.append(icon('flask'), '本地练习')
  const controls = button('运行自检', showChecks, 'quiet', 'pulse')
  const quit = button('退出练习', startInbox, 'quiet', 'back')
  quit.style.marginLeft = '0'
  quit.style.marginRight = '0'
  controls.style.marginRight = '0'
  header.append(el('h1', '', '我的需求'), badge, controls, quit)
  const saveError = el('div', 'save-error')
  const content = el('div', 'desk')
  const list = el('section', 'list')
  list.setAttribute('aria-label', '需求列表')
  const filter = el('div', 'filter')
  const search = el('input')
  search.type = 'text'
  search.autocomplete = 'off'
  search.spellcheck = false
  search.maxLength = 100
  search.value = selection?.query ?? ''
  search.placeholder = '搜索单号、标题或医院'
  search.setAttribute('aria-label', search.placeholder)
  const clear = button('', reset, 'quiet clear', 'close')
  clear.setAttribute('aria-label', '清空搜索')
  filter.append(icon('search'), search, clear)
  const resultLabel = el('div', 'result-label')
  resultLabel.setAttribute('aria-live', 'polite')
  const rows = el('div', 'rows')
  const detail = el('section', 'detail')
  detail.setAttribute('aria-label', '需求详情')
  const checks = el('section', 'checks')
  checks.hidden = true
  list.append(filter, resultLabel, rows)
  content.append(list, detail)
  app.replaceChildren(header, saveError, content, checks)

  // Serialize snapshots so a slow response can never replace the latest selection.
  function persist() {
    clearTimeout(timer)
    const state = { id: selected?.id ?? '', query: search.value, scroll: listScroll }
    const rev = ++revision
    saving = saving.then(async () => {
      if (rev !== revision) return
      try {
        await request('remember', state)
        if (rev === revision) saveError.replaceChildren()
      } catch (error) {
        if (rev === revision) saveError.replaceChildren(failure(error, persist))
      }
    })
    return saving
  }

  function setMode() {
    content.classList.toggle('view-detail', showingDetail && !!selected)
  }
  function back() {
    showingDetail = false
    setMode()
    rows.scrollTop = listScroll
    const target = activeRows.find(row => row.getAttribute('aria-current') === 'true') ?? search
    target.focus({ preventScroll: true })
  }
  function select(item: Item) {
    // Hidden lists report scrollTop=0 in compact mode. Capture before switching.
    listScroll = Math.round(rows.scrollTop)
    selected = item
    showingDetail = true
    markRows()
    drawDetail()
    setMode()
    void persist()
    detail.querySelector('h2')?.focus({ preventScroll: true })
  }
  function reset() {
    search.value = ''
    search.focus()
    update()
  }
  function update() {
    showingDetail = false
    listScroll = rows.scrollTop = 0
    drawList()
    void persist()
  }
  function markRows() {
    for (const row of activeRows) {
      const active = row.dataset.key === selected?.id
      row.setAttribute('aria-current', String(active))
      row.tabIndex = active ? 0 : -1
    }
  }
  function drawList() {
    const q = search.value.trim().toLowerCase()
    const matches = items.filter(item => [item.title, item.number, item.hospital].some(v => v.toLowerCase().includes(q)))
    if (!selected || !matches.includes(selected)) selected = matches[0]
    clear.hidden = !search.value
    resultLabel.textContent = (q ? '搜索结果' : '全部需求') + ' · ' + matches.length
    activeRows = matches.map(item => {
      const row = button('', () => select(item), 'case-row')
      row.dataset.key = item.id
      const info = el('div', 'row-info')
      info.append(el('span', 'number', item.number), el('span', 'hospital', item.hospital))
      row.append(el('strong', '', item.title), info, icon('chevron'))
      return row
    })
    rows.replaceChildren(...activeRows)
    if (!matches.length) {
      const empty = el('div', 'empty')
      empty.append(el('p', '', q ? '没找到匹配的需求' : '暂无练习单'))
      if (q) empty.append(button('清空搜索', reset, 'link'))
      rows.append(empty)
    }
    markRows()
    drawDetail()
    setMode()
  }
  function drawDetail() {
    detail.replaceChildren()
    if (!selected) {
      detail.append(el('p', 'empty', '选择一条需求，查看内容和入口文件'))
      return
    }
    const item = selected
    const body = el('article')
    const meta = el('div', 'meta')
    meta.append(button('返回列表', back, 'quiet', 'back'), el('span', 'number', item.number))
    const title = el('h2', '', item.title)
    title.tabIndex = -1
    body.append(meta, title, el('p', 'origin', item.hospital + ' · 合成数据'), el('p', 'summary', item.summary))

    const file = el('div', 'file')
    const preview = el('div', 'preview')
    preview.hidden = true
    const show = button('查看差异', showDiff, 'link', 'diff')
    show.setAttribute('aria-expanded', 'false')
    file.append(icon('file'), el('code', '', item.filename), show)
    body.append(el('h3', '', '入口文件'), file, preview)

    const picker = el('div', 'picker')
    const pick = button('选择文件', choose, 'secondary', 'clip')
    picker.append(pick, el('span', '', '支持多选，仅显示文件名'))
    const names = el('ul', 'names')
    const pickState = el('div')
    function displayNames() {
      names.replaceChildren(...(files.get(item.id) ?? []).map(name => el('li', '', name)))
    }
    displayNames()
    body.append(picker, names, pickState)
    const footer = el('footer')
    const feedback = el('div', 'feedback')
    const open = button('打开工作区', launch, 'primary')
    open.append(icon('right'))
    open.disabled = launchPending
    footer.append(feedback, open)
    if (item.number === 'DEMO-01') {
      body.append(el('p', 'ib-bot-hint', '默认由一个 Codex Worker 直接修改并自测。可从下拉菜单选择研发主管进行 Spec 协作。仅使用练习副本，不发送所选文件。'))
      footer.append(botButton({ archiveId: item.number, feedback }).group)
    }
    detail.append(body, footer)

    async function launch() {
      if (launchPending) return
      launchPending = true
      open.disabled = true
      feedback.replaceChildren(status('正在打开工作区…'))
      try {
        await persist()
        const result = await request<{ path: string }>('openSample', { id: item.id })
        feedback.replaceChildren(status('已打开 ' + result.path))
      } catch (error) {
        feedback.replaceChildren(failure(error, launch))
      } finally {
        launchPending = false
        const current = detail.querySelector<HTMLButtonElement>('button.primary')
        if (current) current.disabled = false
      }
    }

    async function choose() {
      if (pick.disabled) return
      pick.disabled = true
      pickState.replaceChildren(status('正在选择文件…'))
      try {
        const result = await request<{ names: string[]; cancelled: boolean }>('pick')
        if (!result.cancelled) {
          files.set(item.id, result.names)
          displayNames()
        }
        pickState.replaceChildren(status(result.cancelled ? '已取消，保留原选择' : '已选 ' + result.names.length + ' 个文件'))
      } catch (error) {
        pickState.replaceChildren(failure(error, choose))
      } finally {
        pick.disabled = false
      }
    }

    async function showDiff() {
      if (show.disabled) return
      preview.hidden = !preview.hidden
      show.setAttribute('aria-expanded', String(!preview.hidden))
      show.querySelector('span')!.textContent = preview.hidden ? '查看差异' : '收起差异'
      if (preview.hidden) return
      show.disabled = true
      preview.replaceChildren(status('正在比对样例…'))
      try {
        const result = await request<{ filename: string; lines: Line[] }>('diff', { id: item.id })
        if (result.filename !== item.filename) throw new Error('入口文件已变化，请重新选择练习单。')
        const diff = el('div', 'diff')
        diff.tabIndex = 0
        diff.setAttribute('aria-label', result.filename + ' 原版与工作副本差异')
        const lines = el('div', 'lines')
        for (const line of result.lines) {
          const row = el('div', 'line ' + line.kind)
          const prefix = { add: '+', remove: '−', same: '', limit: '…' }[line.kind]
          row.append(el('span', 'n', String(line.before ?? '')), el('span', 'n', String(line.after ?? '')),
            el('span', 'prefix', prefix), el('span', '', line.text))
          lines.append(row)
        }
        diff.append(lines)
        const changed = result.lines.some(l => l.kind !== 'same')
        preview.replaceChildren(el('div', 'legend', changed ? '原版 → 工作副本' : '与原版相同'), diff)
      } catch (error) {
        preview.replaceChildren(failure(error, () => {
          preview.hidden = true
          void showDiff()
        }))
      } finally {
        show.disabled = false
      }
    }
  }

  async function showChecks() {
    if (controls.disabled) return
    controls.disabled = true
    controls.hidden = true
    content.hidden = true
    checks.hidden = false
    const leave = button('返回', () => {
      controls.hidden = false
      content.hidden = false
      checks.hidden = true
      controls.focus()
    }, 'quiet', 'back')
    const heading = el('h2', '', '运行自检')
    const results = el('div', 'results')
    results.append(status('正在检查本机环境…'))
    checks.replaceChildren(leave, heading, results)
    leave.focus()
    try {
      const { checks: data } = await request<{ checks: Check[] }>('diagnostics')
      results.replaceChildren(...data.map(check => {
        const row = el('div', 'check ' + (check.ok ? 'passed' : 'attention'))
        row.append(icon(check.ok ? 'check' : 'alert'), el('strong', '', check.name),
          el('span', '', check.ok ? '通过' : '待处理'), el('p', '', check.detail))
        return row
      }), button('重新检查', showChecks, 'secondary', 'pulse'))
    } catch (error) {
      results.replaceChildren(failure(error, showChecks))
    } finally {
      controls.disabled = false
    }
  }

  search.addEventListener('input', update)
  search.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key === 'Escape' && search.value) reset()
    if (event.key === 'ArrowDown' || event.key === 'Enter') {
      event.preventDefault()
      const target = activeRows.find(r => r.tabIndex === 0)
      if (event.key === 'Enter') target?.click()
      else target?.focus()
    }
  })
  rows.addEventListener('keydown', event => {
    const from = activeRows.indexOf(document.activeElement as HTMLButtonElement)
    if (from < 0) return
    const targets: Record<string, number> = { ArrowDown: from + 1, ArrowUp: from - 1, Home: 0, End: activeRows.length - 1 }
    if (event.key === 'Escape') search.focus()
    if (!Object.hasOwn(targets, event.key)) return
    event.preventDefault()
    activeRows[targets[event.key]]?.focus()
  })
  detail.addEventListener('keydown', event => {
    if (event.key === 'Escape') back()
  })
  checks.addEventListener('keydown', event => {
    if (event.key === 'Escape') checks.querySelector('button')?.click()
  })
  rows.addEventListener('scroll', () => {
    if (!rows.clientHeight) return
    listScroll = Math.round(rows.scrollTop)
    clearTimeout(timer)
    timer = setTimeout(persist, 160)
  })
  drawList()
  rows.scrollTop = listScroll
}

function startInbox() { app.replaceChildren(); mountInbox(app, ()=>void init(), mountPreparation) }
if(app.dataset.mode==='practice') void init()
else startInbox()
