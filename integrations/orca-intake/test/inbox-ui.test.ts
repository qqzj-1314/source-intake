import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { byStatus } from '../src/inbox-status'
import type { CaseRow, Listings, Settings } from '../src/case-types'

const html = readFileSync('dist/editor.html', 'utf8')
const editor = readFileSync('dist/editor.js', 'utf8')
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const now = '2026-10-10T08:00:00Z'
const credentials: Settings = { account: '账号甲', acceptor: '甲', baseDir: 'D:\\Cases', configured: true,
  protected: true, hasToken: true, hasGateway: true, epoch: 'first', fromEnvironment: false }
const page: CaseRow = {
  key: 'preview-id',
  info: {
    source: 'BOS', number: '100001', title: '会诊单查询', hospital: '练习医院', acceptor: '甲',
    group: '示例组', summary: '原文 <img src=x onerror=alert(1)>', linked: [{
      source: 'BOS', number: '100002', title: '导出条件', hospital: '练习医院', summary: '导出结果一致',
      linked: [], attachments: [{ id: 'linked', sourceNumber: '100002', name: '说明.pdf', state: 'pending', critical: true }],
    }], attachments: [{ id: 'main', sourceNumber: '100001', name: '说明.pdf', state: 'pending', critical: false }],
  },
}
const draft: CaseRow = {
  key: 'preview-manual', info: { source: 'manual', number: 'LOCAL-1', title: '手工记录',
    hospital: '练习医院', summary: '原有查询不变', linked: [], attachments: [] },
}
function archived(row: CaseRow): CaseRow {
  return { ...structuredClone(row), archiveId: 'saved-' + row.info.number, key: 'archive-' + row.info.number,
    version: 1, root: 'D:\\Cases\\' + row.info.number, archivedAt: now }
}
function listing(...rows: CaseRow[]): Listings {
  return { rows, at: now, account: credentials.account }
}

type Params = Record<string, unknown>
type Handlers = Record<string, (data: Params) => unknown>
async function mount(t: TestContext, overrides: Handlers = {}) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => dom.window.close())
  const { window } = dom
  const document = window.document
  const calls: { name: string; data: Params }[] = []
  const handlers: Handlers = {
    settings: () => credentials, recent: () => listing(archived(draft)),
    search: () => listing(page), detail: () => page,
    legacy: () => null, manual: () => draft, file: () => archived(page),
    openCase: () => ({ path: 'D:\\Cases' }),
    ...overrides,
  }
  const request = t.mock.fn(async (name: string, data: Params = {}) => {
    const params = structuredClone(data)
    calls.push({ name, data: params })
    return structuredClone(await handlers[name](params))
  })
  Object.assign(window, { orca: { plugin: { request },
    document: { get: async () => ({ text: '{"name":"file","data":"malicious"}' }) } } })
  window.eval(editor)
  await tick()
  function get(selector: string) {
    const item = document.querySelector<HTMLElement>(selector)
    assert.ok(item, '页面缺少 ' + selector)
    return item
  }
  function button(label: string) { return get('button[aria-label="' + label + '"]') }
  function field(label: string) { return get('[aria-label="' + label + '"]') as HTMLInputElement }
  async function click(label: string) { button(label).click(); await tick() }
  function type(node: HTMLElement, value: string) {
    ;(node as HTMLInputElement).value = value
    node.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  function key(node: Element, key: string) {
    node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  }
  function logs(name: string) { return calls.filter(c => c.name === name).map(c => c.data) }
  return { window, document, calls, handlers, get, button, field, click, type, key, logs }
}

function bosRows(...names: string[]) {
  return names.map((name, i) => ({
    key: 'case-' + i, ...(i ? {} : {archiveId:'existing'}),
    info: { ...page.info, bosStatus: name, number: String(100001 + i), title: '测试需求 ' + i },
  }))
}
function filtered(rows: CaseRow[], input: Params): Listings {
  const { matches, statuses } = byStatus(rows, String(input.statusFilter))
  return { ...listing(...matches), statuses, snapshot: 'snapshot-1', total: matches.length }
}

test('BOS 默认分配和活动，按状态切换、刷新及按号直查均区分建档标记', async t => {
  const rows = bosRows('分配', '测试', '活动', '更新完成', '')
  const {click, field, get, document, type, logs, button} = await mount(t, {
    search: p => filtered(rows, p), detail: p => rows.find(row => row.info.number === p.number),
  })
  const badges = () => [...document.querySelectorAll('.case-row .ib-bos-status')].map(el => el.textContent)
  await click('BOS 需求')
  assert.equal(logs('search')[0].statusFilter, 'work')
  assert.equal(button('分配 + 活动 2 条').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(badges(), ['分配', '活动'])
  assert.equal(get('.case-row .ib-kind').textContent, '已建档')
  get('.case-row').click()
  await tick()
  assert.equal(get('.origin .ib-bos-status').textContent, '分配')
  await click('测试 1 条')
  assert.equal(document.querySelector('.ib-body'), null)
  assert.deepEqual(badges(), ['测试'])
  assert.equal(logs('search').at(-1)?.snapshot, 'snapshot-1')
  await click('全部 5 条')
  assert.deepEqual(badges(), ['分配', '测试', '活动', '更新完成', '未知'])
  await click('活动 1 条')
  await click('刷新')
  assert.equal(logs('search').at(-1)?.snapshot, undefined)
  assert.equal(logs('search').at(-1)?.statusFilter, 'is:活动')
  type(field('输入单号或标题'), '100004')
  await click('查询')
  assert.deepEqual(badges(), ['更新完成'])
  assert.equal(document.querySelector('.ib-status-option'), null)
  assert.equal(get('.origin .ib-bos-status').textContent, '更新完成')
  await click('最近处理')
  assert.equal(document.querySelector('.ib-status-option'), null)
})

test('BOS 快速切换近 30 / 90 天会刷新并保留所选状态，按号时收起日期快捷入口', async t => {
  const {click, logs, field, type, button} = await mount(t, {search: p => filtered(bosRows('活动', '分配'), p)})
  await click('BOS 需求')
  await click('分配 1 条')
  for (const days of [90, 30]) {
    await click(days === 90 ? '扩至 90 天' : '恢复 30 天')
    const last = logs('search').at(-1)!
    assert.equal((Date.parse(String(last.date2)) - Date.parse(String(last.date))) / 86400000 + 1, days)
    assert.equal(last.snapshot, undefined)
    assert.equal(last.statusFilter, 'is:分配')
  }
  type(field('输入单号或标题'), '100002')
  assert.equal(button('扩至 90 天').hidden, true)
})

test('BOS 无待办可一键切到全部，切换保留上次结果标记，改条件不复用旧快照', async t => {
  const rows = bosRows('更新完成', '测试完成', '取消')
  const {click, get, logs, type, field, handlers} = await mount(t, { search: p => filtered(rows, p) })
  await click('BOS 需求')
  assert.match(get('.empty').textContent!, /当前状态下没有需求/)
  await click('查看全部 3 条')
  assert.equal(get('.ib-bos-status').textContent, '更新完成')
  handlers.search = p => p.snapshot ? filtered(rows,p) : {...filtered(rows,p), stale:true, error:'查询超时'}
  await click('刷新')
  await click('取消 1 条')
  assert.match(get('.ib-notice').textContent!, /查询超时/)
  assert.match(get('.result-label').textContent!, /上次/)
  type(field('输入单号或标题'), '新关键词')
  await click('测试完成 1 条')
  assert.equal(logs('search').at(-1)?.snapshot, undefined)
  assert.equal(logs('search').at(-1)?.query, '新关键词')
})

test('BOS 筛选变化淘汰迟到的详情和状态请求，最近处理只标注建档时状态', async t => {
  const rows = bosRows('分配', '活动', '取消')
  let finish!: (value: CaseRow) => void
  let complete!: (value: Listings) => void
  const {click, get, document} = await mount(t, {
    recent: () => listing(archived(rows[0])),
    search: p => p.statusFilter === 'all' ? new Promise(resolve => { complete = resolve }) : filtered(rows, p),
    detail: () => new Promise(resolve => { finish = resolve }),
  })
  assert.equal(get('.origin .ib-bos-status').textContent, '建档时 · 分配')
  await click('BOS 需求')
  get('.case-row').click()
  await tick()
  await click('全部 3 条')
  await click('活动 1 条')
  finish(rows[0])
  complete(filtered(rows,{statusFilter:'all'}))
  await tick()
  assert.equal(document.querySelector('.ib-body'), null)
  assert.equal(document.querySelectorAll('.case-row').length, 1)
  assert.equal(get('.case-row .ib-bos-status').textContent, '活动')
})

test('A06 启动只查本地，个人列表按日期和词检索，按单号直查且浏览不产生外部动作', async t => {
  const { calls, logs, document, click, type, field, get, key } = await mount(t)
  assert.deepEqual(calls.filter(c => c.name !== 'reviewGet' && c.name !== 'prepareGet').map(c => c.name), ['settings', 'recent'])
  await click('BOS 需求')
  assert.equal(logs('search').length, 1)
  type(field('输入单号或标题'), '会诊')
  type(field('开始日期'), '2026-10-01')
  type(field('结束日期'), '2026-10-12')
  await click('查询')
  assert.deepEqual(logs('search')[1], { epoch: 'first', query: '会诊', date: '2026-10-01', date2: '2026-10-12', statusFilter: 'work' })
  const box = field('输入单号或标题')
  type(box, '100001')
  key(box, 'Enter')
  await tick()
  assert.equal(logs('search').length, 2)
  assert.deepEqual(logs('detail'), [{ epoch: 'first', number: '100001' }])
  assert.match(get('.detail').textContent!, /接(受|收)人 甲/)
  assert.match(get('.detail').textContent!, /导出条件/)
  assert.match(get('.detail').textContent!, /<img /)
  assert.equal(document.querySelector('img'), null)
  assert.ok(calls.every(c => ['settings', 'recent', 'search', 'detail', 'reviewGet', 'prepareGet'].includes(c.name)))
})

test('A06 无接受人拒绝查全员，密钥成对更新，换账号不沿用旧档案', async t => {
  const other = { ...credentials, account: '账号乙', acceptor: '乙', epoch: 'second' }
  const { field, click, handlers, get, logs, type, document } = await mount(t, {
    settings: () => ({ ...credentials, acceptor: '' }),
    saveSettings: () => other,
  })
  await click('BOS 需求')
  assert.equal(logs('search').length, 0)
  assert.match(get('.ib-notice').textContent!, /接受人/)
  await click('设置')
  type(field('账号别名'), '账号乙')
  type(field('BOS 接受人'), '乙')
  type(field('BOS 令牌'), 'only-a-fixture')
  await click('保存设置')
  assert.equal(logs('saveSettings').length, 0)
  type(field('网关密钥'), 'dummy-test-key')
  handlers.recent = () => ({ ...listing(), account: '账号乙' })
  await click('保存设置')
  assert.deepEqual(logs('saveSettings'), [{ epoch: 'first', account: '账号乙', acceptor: '乙', baseDir: 'D:\\Cases',
    token: 'only-a-fixture', gateway: 'dummy-test-key', useUserEnv: false }])
  assert.deepEqual(logs('recent').at(-1), { epoch: 'second' })
  assert.doesNotMatch(document.body.textContent!, /手工记录|only-a-fixture|dummy-test-key/)
})

test('A06 读取 Windows 用户环境变量需主动勾选，不能同时提交明文输入，不隐式清除旧凭据', async t => {
  const { field, click, get, logs, type } = await mount(t, { saveSettings: () => ({ ...credentials, useUserEnv: true }) })
  await click('设置')
  type(field('网关密钥'), 'dummy-test-key')
  const toggle = get('.ib-fields .ib-checkbox input') as HTMLInputElement
  assert.equal(toggle.checked, false)
  toggle.click()
  assert.equal(field('网关密钥').value, '')
  assert.equal(field('BOS 令牌').disabled, true)
  await click('保存设置')
  assert.deepEqual(logs('saveSettings'), [{ epoch: 'first', account: credentials.account, acceptor: credentials.acceptor,
    baseDir: credentials.baseDir, useUserEnv: true }])
})

test('A06 另一窗口切换账号，迟到的旧搜索结果与错误账号的响应均不显示', async t => {
  let finish!: (value: Listings) => void
  const pending = new Promise<Listings>(resolve => { finish = resolve })
  const { document, handlers, click, window } = await mount(t, { search: () => pending })
  await click('BOS 需求')
  handlers.settings = () => ({ ...credentials, account: '新账号', epoch: 'next' })
  window.dispatchEvent(new window.Event('focus'))
  await tick()
  finish(listing(page))
  await tick()
  assert.match(document.body.textContent!, /账号已切换/)
  assert.doesNotMatch(document.body.textContent!, /会诊单查询|手工记录/)
})

test('A07 读取档案时不显示空状态，失败可重试，成功后显示真实的最近一单',async t=>{
  let deny!:(err:Error)=>void
  const pending=new Promise<never>((_,reject)=>{deny=reject})
  const {handlers,document,get,click}=await mount(t,{recent:()=>pending})
  assert.match(get('.detail').textContent!,/正在读取本地档案/)
  assert.doesNotMatch(document.body.textContent!,/0 条|从一条需求开始/)
  deny(Error('档案读取失败'))
  await tick()
  assert.match(get('.detail').textContent!,/最近处理暂不可用/)
  assert.doesNotMatch(document.body.textContent!,/0 条|从一条需求开始/)
  handlers.recent=()=>listing(archived(draft))
  await click('重试')
  assert.equal(get('.case-row strong').textContent,draft.info.title)
})

test('A07 暂时失败显示上次结果与时间，重试成功后空结果区别于失败', async t => {
  const { handlers, click, get, document } = await mount(t, {
    search: () => ({ ...listing(page), stale: true, error: 'BOS 初始化超时' }),
  })
  await click('BOS 需求')
  assert.match(get('.ib-notice').textContent!, /初始化超时/)
  assert.match(get('.result-label').textContent!, /上次.*2026/)
  assert.equal(get('.case-row strong').textContent, page.info.title)
  handlers.search = () => listing()
  await click('重试')
  assert.equal(document.querySelector('.ib-notice .failure'), null)
  assert.match(get('.empty').textContent!, /没有符合条件/)
  assert.match(get('.result-label').textContent!, /^0 条/)
})

test('A07 新的筛选条件失败不复用其他查询结果，本地搜索不保留已被筛掉的可操作档案', async t => {
  const { handlers, click, field, type, document } = await mount(t)
  type(field('搜索单号、标题或医院'), '没有这个单')
  assert.equal(document.querySelector('.ib-location'), null)
  await click('BOS 需求')
  assert.ok(document.querySelector('.case-row'))
  handlers.search = () => { throw Error('query failed') }
  type(field('输入单号或标题'), '不同标题')
  await click('查询')
  assert.ok(document.querySelector('.ib-notice .failure'))
  assert.equal(document.querySelector('.case-row'), null)
  assert.doesNotMatch(document.body.textContent!,/0 条|没有符合条件的 BOS 需求/)
})

test('A07 列表加载失败不把未查询或旧的空快照写成 0 条，加载更多拼接原列',async t=>{
  const {handlers,click,get,document}=await mount(t,{search:()=>({...listing(),stale:true,error:'超时'})})
  await click('BOS 需求')
  assert.doesNotMatch(document.body.textContent!,/0 条|没有符合条件的 BOS 需求/)
  handlers.search=p=>p.next?{...listing(draft),total:2}:{...listing(page),total:2,next:'next'}
  await click('重试')
  assert.match(get('.result-label').textContent!,/1 \/ 2 条/)
  await click('加载更多')
  assert.equal(document.querySelectorAll('.case-row').length,2)
  assert.equal(document.querySelector('button[aria-label="加载更多"]'),null)
  assert.match(get('.result-label').textContent!,/^2 条/)
})

test('A08 手工预览不建档，双击只发送一次，建档后需显式打开', async t => {
  const { get, field, button, type, click, logs } = await mount(t, { recent: () => listing(), file: () => archived(draft) })
  await click('手工建档')
  type(field('需求标题'), draft.info.title)
  type(field('医院'), draft.info.hospital)
  type(field('需求说明'), draft.info.summary)
  await click('预览档案')
  assert.equal(logs('manual')[0].number, '')
  assert.equal(logs('file').length, 0)
  assert.match(get('.detail').textContent!, /LOCAL-1/)
  const submit = button('确认建档')
  submit.click()
  submit.click()
  await tick()
  assert.deepEqual(logs('file'), [{ epoch: 'first', key: draft.key, selected: [], remember: false, hospital: '练习医院' }])
  assert.equal(logs('openCase').length, 0)
  await click('继续处理')
  assert.deepEqual(logs('openCase'), [{ epoch: 'first', archiveId: 'saved-LOCAL-1' }])
})

test('A09 同名附件显示不同来源，按 ID 选取，下载失败和已存未读分别提示', async t => {
  const result = archived(page)
  result.info.attachments[0].state = 'failed'
  result.info.linked[0].attachments[0].state = 'stored'
  const { logs, click, get, document } = await mount(t, { file: () => result })
  await click('BOS 需求')
  get('.case-row').click()
  await tick()
  const boxes = document.querySelectorAll<HTMLInputElement>('.ib-attachment input')
  assert.equal(boxes.length, 2)
  assert.match(get('.ib-attachments').textContent!, /主单 100001.*关联单 100002/)
  boxes[0].click()
  get('.ib-checkbox input').click()
  await click('确认建档 · 下载 1 份')
  assert.deepEqual(logs('file'), [{ epoch: 'first', key: page.key, hospital: '练习医院', remember: true, selected: ['linked'] }])
  assert.match(get('.ib-attachments').textContent!, /下载失败.*已存未读/)
  assert.doesNotMatch(get('.ib-attachments').textContent!, /已核实/)
  assert.equal(document.querySelectorAll('.ib-attachment input').length, 0)
})

test('A10 手工单关联 BOS，先比对两单、再确认，异院不允许关联', async t => {
  const { logs, click, type, field, get } = await mount(t)
  type(field('要关联的 BOS 单号'), '100001')
  await click('对比两单')
  assert.match(get('.ib-comparison').textContent!, /LOCAL-1.*100001.*手工记录.*会诊单查询/)
  await click('确认关联 · 下载 2 份')
  assert.equal(logs('file').length, 0)
  get('.ib-comparison + .ib-checkbox input').click()
  await click('确认关联 · 下载 2 份')
  assert.equal(logs('file')[0].linkId, 'saved-LOCAL-1')

  const mismatch = archived(draft)
  mismatch.info.hospital = '外院'
  const alt = await mount(t, { recent: () => listing(mismatch) })
  alt.type(alt.field('要关联的 BOS 单号'), '100001')
  await alt.click('对比两单')
  alt.get('.ib-comparison + .ib-checkbox input').click()
  await alt.click('确认关联 · 下载 2 份')
  assert.match(alt.get('.ib-comparison').textContent!, /不能合并/)
  assert.equal(alt.logs('file').length, 0)
})

test('A10 手工关联遇到已登记的 BOS 单必须展示冲突，禁止重新归属', async t => {
  const { click, logs, field, type, get } = await mount(t, { detail: () => archived(page) })
  type(field('要关联的 BOS 单号'), '100001')
  await click('对比两单')
  assert.match(get('.ib-body').textContent!, /此 BOS 单号已建档/)
  await click('确认关联 · 下载 2 份')
  assert.equal(logs('file').length, 0)
})

test('A10 旧档选择取消保留原操作，预览取消不写入', async t => {
  const { click, get, logs, handlers } = await mount(t)
  await click('预览旧档案')
  await click('继续处理')
  assert.equal(logs('openCase').length, 1)
  handlers.legacy = () => draft
  await click('预览旧档案')
  assert.match(get('.detail').textContent!, /旧档只读预览/)
  await click('取消')
  assert.equal(logs('file').length, 0)
  assert.equal(logs('legacy').length, 2)
})
