import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { byStatus } from '../src/inbox-status'
import type { CaseRow, Listings, Settings } from '../src/case-types'

const html = readFileSync('dist/panel.html', 'utf8')
const panel = readFileSync('dist/panel.js', 'utf8')
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const now = '2026-10-10T08:00:00Z'
const firstRound = { number: 1, name: '第一次修改', version: 1, createdAt: now }
const secondRound = { number: 2, name: '第二次修改', version: 1, createdAt: now }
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
    projectNotes: () => ({ notes: '', stamp: 'first-hash', attachments: 0, total: 0,
      rounds: [firstRound], saveAs: firstRound.name }),
    openCase: () => ({ path: 'D:\\Cases' }),
    ...overrides,
  }
  const request = t.mock.fn(async (name: string, data: Params = {}) => {
    const params = structuredClone(data)
    calls.push({ name, data: params })
    return structuredClone(await handlers[name](params))
  })
  Object.assign(window, { orca: { plugin: { request } } })
  window.eval(panel)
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

test('右侧面板直接显示最近处理，自动预览不抢焦点，切回和返回列表保留草稿', async t => {
  const {window, document, get, field, type, click, calls} = await mount(t)
  assert.equal(document.activeElement, document.body)
  assert.ok(get('.inbox .case-row'))
  assert.ok(!document.querySelector('.view-detail'))
  get('.case-row').click()
  await tick()
  assert.equal(document.activeElement, get('.view-detail h2'))
  const notes = field('补充说明')
  type(notes, '待与代码核对')
  window.dispatchEvent(new window.Event('blur'))
  window.dispatchEvent(new window.Event('focus'))
  await tick()
  assert.equal(field('补充说明'), notes)
  assert.equal(notes.value, '待与代码核对')
  await click('返回列表')
  assert.equal(document.activeElement, get('.case-row'))
  get('.case-row').click()
  await tick()
  assert.equal(field('补充说明').value, '待与代码核对')
  assert.ok(calls.every(c => ['settings', 'recent', 'projectNotes', 'prepareGet'].includes(c.name)))
})

test('内置地图可按参考编号搜索，切换表结构保留提示，索引后刷新切回项目',async t=>{
  const row={id:'s-ref',file:'csp/dhcem.bloodline.csp',path:'src/frontend/emnur/csp/dhcem.bloodline.csp',
    type:'CSP',state:'reference',area:'门急诊护士与留观',caption:'采血排队',ids:[60335],terms:[],variants:[],
    description:'',tags:[],canEditIds:true}
  const {get,field,click,type,handlers}=await mount(t,{
    sourceMapList:()=>({rows:[row],reference:true,origin:'内置参考地图',total:1,stamp:'ref'})
  })
  await click('源码地图')
  assert.match(get('.sm-note').textContent!,/不含源码，不能用于取码/)
  type(field('搜索源码地图'),'60335')
  assert.equal(field('名称 · '+row.file).value,'采血排队')
  await click('表结构')
  await click('返回数据')
  assert.match(get('.sm-note').textContent!,/内置地图/)
  handlers.sourceMapList=()=>({rows:[{...row,state:'ready'}],origin:'本地索引',total:1,stamp:'real'})
  get('.sm .dx-head button[aria-label="刷新"]').click()
  await tick()
  assert.match(get('.sm .dx-head').textContent!,/本地索引/)
  assert.doesNotMatch(get('.sm-note').textContent!,/内置地图/)
})

test('源码地图从工具栏打开，整表可查，跨页草稿、结构说明、保存失败重试和离开提醒',async t=>{
  const rows=Array.from({length:51},(_,i)=>({
    id:'s-'+i,path:'src/frontend/unit/csp/p'+i+'.csp',file:'csp/p'+i+'.csp',type:'CSP',
    area:'业务',caption:'页面'+i,ids:[i+1],terms:['别名'+i],variants:[],description:'原文',tags:[],
    title:'<img src=x onerror=alert(1)>',hash:'',flags:[],state:'ready',references:0,custom:false,canEditIds:true,builtin:true,
  }))
  let stamp='one',blocked=true
  const {get,button,field,click,type,logs,document,window,handlers}=await mount(t,{
    sourceMapList:p=>({rows:p.offset?rows.slice(50):rows.slice(0,50),stamp,origin:'159源码-Git',total:51}),
    sourceMapSave:p=>{
      if(blocked)throw Error('编号冲突')
      const edits=p.edits as typeof rows
      for(const item of edits)Object.assign(rows.find(r=>r.id===item.id)!,item)
      stamp='two'
      return {changed:edits.length,stamp}
    }
  })
  const catalog=button('源码目录'),create=button('手工建档')
  assert.equal(button('源码地图').nextElementSibling,create)
  await click('源码地图')
  assert.equal(get('.ib-top').hidden,true)
  assert.deepEqual(logs('sourceMapList'),[{epoch:'first'},{epoch:'first',offset:50,stamp:'one'}])
  assert.equal(document.querySelectorAll('.sm-data tbody tr').length,50)
  assert.equal(document.querySelector('.sm img'),null)
  await click('表结构')
  assert.match(get('.sm-structure').textContent!,/参考参数variants/)
  assert.match(get('.sm-structure').textContent!,/源码路径path文本只读/)
  await click('返回数据')
  type(field('名称 · csp/p0.csp'),'修改入口')
  await click('下一页')
  const tail=get('.sm-data tbody textarea[aria-label^="个人标签"]')
  type(tail,'补充，待核')
  type(field('搜索源码地图'),'别名50')
  assert.equal(document.querySelectorAll('.sm-data tbody tr').length,1)
  assert.equal(field('名称 · csp/p50.csp').value,'页面50')
  await click('返回需求')
  assert.match(get('.sm-confirm').textContent!,/2 行/)
  await click('继续编辑')
  handlers.settings=()=>{throw Error('暂时不可用')}
  window.dispatchEvent(new window.Event('focus'))
  await tick()
  await click('保存修改')
  assert.match(get('.sm-message').textContent!,/编号冲突/)
  await click('清空筛选')
  assert.equal(field('名称 · csp/p0.csp').value,'修改入口')
  blocked=false
  handlers.settings=()=>credentials
  await click('保存修改')
  assert.equal(rows[0].caption,'修改入口')
  assert.equal(logs('sourceMapSave')[1].stamp,'one')
  assert.equal(rows.filter(r=>r.tags.length===2).length,1)
  assert.match(get('.sm-message').textContent!,/已保存 2 行/)
  assert.equal((button('保存修改') as HTMLButtonElement).disabled,true)
  const size=field('每页行数')
  size.value='全部行'
  size.dispatchEvent(new window.Event('change'))
  assert.equal(document.querySelectorAll('.sm-data tbody tr').length,51)
  await click('返回需求')
  assert.equal(get('.ib-top').hidden,false)
  assert.equal(catalog.isConnected,true)
  assert.equal(document.querySelector('.sm'),null)
})

test('源码地图恢复映射时保留标注，允许撤销和放弃草稿，非页面文件不能改参考编号',async t=>{
  const row={id:'s-code',file:'scripts/a.js',path:'src/scripts/a.js',type:'JS',state:'ready',area:'自定义',
    title:'',caption:'入口脚本',terms:[],ids:[],tags:['组内'],description:'标注',variants:[],custom:true,
    defaults:{area:'',caption:'',terms:[],ids:[],variants:[]},canEditIds:false}
  const {field,click,get,document,type,logs}=await mount(t,{
    sourceMapList:()=>({rows:[row],origin:'159源码-Git',total:1,stamp:'v'})
  })
  await click('源码地图')
  assert.equal(document.querySelector('.sm-ids textarea'),null)
  type(field('实际描述 · scripts/a.js'),'更新说明')
  await click('恢复默认')
  assert.equal(field('模块 · scripts/a.js').value,'')
  assert.equal(field('实际描述 · scripts/a.js').value,'更新说明')
  await click('撤销')
  assert.equal(field('模块 · scripts/a.js').value,'自定义')
  assert.equal(field('实际描述 · scripts/a.js').value,'标注')
  await click('恢复默认')
  get('.sm .dx-head button[aria-label="刷新"]').click()
  await click('放弃修改')
  assert.equal(field('模块 · scripts/a.js').value,'自定义')
  assert.equal(logs('sourceMapSave').length,0)
})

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
  assert.deepEqual(calls.filter(c => !['prepareGet','projectNotes'].includes(c.name)).map(c => c.name), ['settings', 'recent'])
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
  assert.ok(calls.every(c => ['settings', 'recent', 'search', 'detail', 'projectNotes', 'prepareGet'].includes(c.name)))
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

test('本地筛选淘汰正在核对的项目，迟到的目录结果不会恢复其操作入口', async t => {
  let finish!: (state: object) => void
  const pending = new Promise<object>(resolve => { finish = resolve })
  const { get, document, field, type, logs } = await mount(t, {
    recent: () => listing(archived(draft), { ...archived(page), workspaceStamp: 'before' }),
    workspaceStatus: () => pending,
  })
  get('.ib-task:nth-child(2) .case-row').click()
  type(field('搜索单号、标题或医院'), draft.info.title)
  finish({ workspaceStamp: 'after' })
  await tick()
  assert.equal(logs('workspaceStatus').length, 1)
  assert.equal(document.querySelector('.ib-location'), null)
  assert.equal(get('.case-row').tabIndex, 0)
})

test('本地筛选复用同一批需求行，切换焦点和刷新后同号更新仍然生效', async t => {
  const local = archived(draft)
  const other = archived(page)
  const { get, document, click, field, type, key, handlers } = await mount(t, { recent: () => listing(local, other) })
  const query = field('搜索单号、标题或医院')
  const first = get('.case-row')
  const second = get('.ib-task:nth-child(2) .case-row')
  type(query, other.info.title)
  assert.equal(get('.case-row'), second)
  assert.equal(first.isConnected, false)
  assert.equal(second.tabIndex, 0)
  assert.equal(second.getAttribute('aria-current'), 'false')
  type(query, '')
  assert.equal(get('.case-row'), first)
  assert.equal(second.tabIndex, -1)
  second.click()
  key(query, 'ArrowDown')
  assert.equal(document.activeElement, second)
  assert.equal(first.tabIndex, -1)
  assert.equal(get('.case-row[aria-current=true]'), second)
  handlers.recent = () => listing({ ...other, info: { ...other.info, title: '已刷新标题' }, workspace: 'blocked' })
  await click('刷新')
  assert.equal(get('.case-row strong').textContent, '已刷新标题')
  assert.equal(document.querySelector('.ib-delete'), null)
})

test('A07 列表加载失败不把未查询或旧的空快照写成 0 条，加载更多拼接原列',async t=>{
  const {handlers,click,get,document}=await mount(t,{search:()=>({...listing(),stale:true,error:'超时'})})
  await click('BOS 需求')
  assert.doesNotMatch(document.body.textContent!,/0 条|没有符合条件的 BOS 需求/)
  handlers.search=p=>p.next?{...listing(draft),total:2}:{...listing(page),total:2,next:'next'}
  await click('重试')
  assert.match(get('.result-label').textContent!,/1 \/ 2 条/)
  const first = get('.case-row')
  await click('加载更多')
  assert.equal(document.querySelectorAll('.case-row').length,2)
  assert.equal(get('.case-row'), first)
  assert.equal(document.activeElement, document.querySelectorAll('.case-row')[1])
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
  assert.equal(document.querySelector('[aria-label="归属医院"]'), null)
  assert.match(get('.origin').textContent!, /练习医院/)
  await click('确认建档 · 下载 1 份')
  assert.deepEqual(logs('file'), [{ epoch: 'first', key: page.key, hospital: '练习医院', remember: false, selected: ['linked'] }])
  assert.match(get('.ib-attachments').textContent!, /下载失败.*已存未读/)
  assert.doesNotMatch(get('.ib-attachments').textContent!, /已核实/)
  assert.equal(document.querySelectorAll('.ib-attachment input').length, 0)
})

test('BOS 缺少医院时可补填并单独记住发起组归属，已建档医院冲突时阻止提交', async t => {
  const unknown = structuredClone(page)
  unknown.info.hospital = ''
  const { click, get, logs, field, type, handlers } = await mount(t, { detail: () => unknown })
  await click('BOS 需求')
  get('.case-row').click()
  await tick()
  await click('确认建档 · 下载 2 份')
  assert.equal(logs('file').length, 0)
  type(field('归属医院'), '练习医院')
  get('.ib-checkbox input').click()
  await click('确认建档 · 下载 2 份')
  assert.deepEqual(logs('file'), [{ epoch: 'first', key: page.key, hospital: '练习医院', remember: true, selected: ['main','linked'] }])
  handlers.detail = () => ({...archived(page), suggested:'冲突医院'})
  await click('重新查看 BOS 原文与附件')
  assert.match(get('.ib-body').textContent!, /医院与来源冲突/)
  await click('更新档案 · 下载 2 份')
  assert.equal(logs('file').length, 1)
})

test('默认直接开发，校验草稿和轮次，连续点击只派一次，切换失败后只查看原 Worker', async t => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const { field, type, click, logs, get } = await mount(t, {
    botSend: async () => { await pending; return { status: 'accepted', opened: false } },
    botOpen: () => ({ status: 'accepted', opened: true, message: '已切换到工作区。' }),
    saveProjectNotes: p => ({ notes: p.notes, stamp: 'next-hash', attachments: 0, total: 0,
      rounds: [firstRound, secondRound], saveAs: '第三次修改' }),
  })
  type(field('补充说明'), '请继续保留原版导出。')
  assert.match(field('发送给开发 Worker').title, /一个 Codex Worker.*需求说明.*补充说明.*自测/)
  assert.doesNotMatch(field('发送给开发 Worker').title, /打开会话/)
  await click('发送给开发 Worker')
  assert.match(get('footer .failure').textContent!, /先保存/)
  assert.deepEqual(logs('botList'), [])
  assert.deepEqual(logs('botSend'), [])
  await click('保存说明')
  await click('发送给开发 Worker')
  await click('发送给开发 Worker')
  const target = { archiveId: archived(draft).archiveId, epoch: 'first', version: 1,
    round: 2, stamp: 'next-hash', mode: 'direct' }
  assert.deepEqual(logs('botSend'), [target])
  finish()
  await tick()
  assert.match(get('footer .failure').textContent!, /已接收.*查看开发 Worker/)
  assert.match(field('查看开发 Worker').title, /已交办.*工作区或终端.*不会重复发送/)
  await click('查看开发 Worker')
  assert.equal(get('footer .status').textContent, '已切换到工作区。')
  assert.deepEqual(logs('botOpen'), [target])
  assert.deepEqual(logs('botList'), [])
  assert.equal(logs('botSend').length, 1)
})

test('可显式选择 Spec 协作，第二次修改保存后不会沿用上轮的打开动作', async t => {
  const { field, type, click, logs } = await mount(t, {
    botList: () => ({ bots: [{ id: 'lead', name: '研发主管', paused: false }] }),
    botSend: () => ({ status: 'accepted', opened: true }),
    saveProjectNotes: p => ({ notes: p.notes, stamp: 'next-hash', attachments: 0, total: 0,
      rounds: [firstRound, secondRound], saveAs: '第三次修改' }),
  })
  await click('选择交办方式')
  assert.equal(field('直接开发（单 Worker）').getAttribute('aria-pressed'), 'true')
  await click('研发主管（Spec 协作）')
  assert.deepEqual(logs('botSend'), [])
  await click('发送给研发主管')
  assert.deepEqual(logs('botSend'), [{ archiveId: archived(draft).archiveId, epoch: 'first',
    version: 1, round: 1, stamp: 'first-hash', botId: 'lead', botName: '研发主管' }])
  assert.ok(field('打开研发主管会话'))
  type(field('补充说明'), '第二轮补充')
  await click('保存说明')
  await click('发送给研发主管')
  assert.deepEqual(logs('botSend').map(p => [p.round, p.stamp]), [[1, 'first-hash'], [2, 'next-hash']])
  assert.equal(logs('botOpen').length, 0)
})

test('选第一次可以继续保存和交办，接收后重读计数，查旧回执不触发发送', async t => {
  let sent=false
  let notes='第一次的文件'
  const {field,click,type,window,get,logs}=await mount(t,{
    projectNotes:p=>({notes:p.editRound===1?notes:'旧版自动建的第二份',stamp:p.editRound===1?'first':'second',
      rounds:[{...firstRound,delivery:sent?'accepted':undefined,locked:sent},secondRound],
      attachments:0,total:0,saveAs:p.editRound===1?firstRound.name:secondRound.name,sentCount:sent?1:0,legacy:!sent}),
    saveProjectNotes:p=>({notes:notes=String(p.notes),stamp:'first',rounds:[firstRound,secondRound],
      attachments:0,total:0,saveAs:firstRound.name,sentCount:0,legacy:true}),
    botReceipts:()=>({matched:0}),
    botSend:()=>{sent=true;return {status:'accepted',opened:true}},
    botOpen:()=>({status:'accepted',opened:true}),
  })
  await click('核对旧交办')
  assert.equal(logs('botReceipts').length,1)
  assert.equal(logs('botSend').length,0)
  assert.equal(logs('botList').length,0)
  const picker=field('说明目录')
  picker.value='1'
  picker.dispatchEvent(new window.Event('change'))
  await tick()
  assert.equal(field('补充说明').value,notes)
  type(field('补充说明'),'第一份继续写')
  await click('保存说明')
  assert.equal(logs('saveProjectNotes')[0].editRound,1)
  assert.match(get('.ib-note-head').textContent!,/交办 0 次/)
  await click('发送给开发 Worker')
  assert.equal(logs('botSend')[0].round,1)
  assert.match(get('.ib-note-head').textContent!,/已交办 1 次/)
  assert.equal(field('补充说明').readOnly,true)
  await click('查看开发 Worker')
  assert.equal(logs('botOpen').length,1)
  assert.equal(logs('botSend').length,1)
})

test('下拉菜单只选择交办方式，暂停项不可用，同名主管按 ID 明确选择', async t => {
  const { get, field, click, logs, handlers } = await mount(t, {
    botList: () => ({ bots: [
      { id: 'qa', name: '质量验收工程师', paused: false },
      { id: 'paused', name: '研发主管', paused: true },
      { id: 'malformed', name: '<img src=x>', paused: false },
    ] }),
    botSend: () => ({ status: 'queued', opened: true }),
  })
  await click('选择交办方式')
  assert.equal(field('研发主管（Spec 协作）（已暂停）').disabled, true)
  assert.equal(get('.ib-bot-menu').querySelector('img'), null)
  await click('质量验收工程师')
  assert.equal(logs('botSend').length, 0)
  await click('发送给质量验收工程师')
  assert.deepEqual(logs('botSend'), [{ archiveId: archived(draft).archiveId, epoch: 'first',
    version: 1, round: 1, stamp: 'first-hash', botId: 'qa', botName: '质量验收工程师' }])
  assert.match(get('footer .status').textContent!, /排队/)
  handlers.botList = () => ({ bots: [{ id: 'a', name: '研发主管', paused: false }, { id: 'b', name: '研发主管', paused: false }] })
  await click('刷新')
  await click('选择交办方式')
  assert.equal(field('研发主管（Spec 协作） · a').getAttribute('aria-pressed'), 'false')
  await click('研发主管（Spec 协作） · b')
  assert.equal(logs('botSend').length, 1)
  await click('发送给研发主管')
  assert.equal(logs('botSend')[1].botId, 'b')
})

test('直接开发后可交独立验收，Bot 不可用时仍能切回原 Worker，回执互不混淆', async t => {
  const { click, logs, handlers, get } = await mount(t, {
    botList: () => ({ bots: [{ id: 'direct', name: '质量验收工程师', paused: false }] }),
    botSend: () => ({ status: 'accepted', opened: true }),
    botOpen: () => ({ status: 'accepted', opened: true }),
  })
  await click('发送给开发 Worker')
  await click('选择交办方式')
  await click('质量验收工程师')
  await click('发送给质量验收工程师')
  handlers.botList = () => { throw Error('读取 Bot 失败') }
  await click('选择交办方式')
  assert.match(get('.ib-bot-menu .failure').textContent!, /读取 Bot 失败/)
  await click('直接开发（单 Worker）')
  await click('查看开发 Worker')
  assert.equal(logs('botSend').length, 2)
  assert.equal(logs('botSend')[1].botId, 'direct')
  assert.deepEqual(logs('botOpen'), [logs('botSend')[0]])
})

test('Bot 列表未返回时可立即切回直接开发，迟到的空列表不影响交办', async t => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const { click, logs, handlers, field, get } = await mount(t, {
    botList: () => ({ bots: [{ id: 'lead', name: '研发主管', paused: false }] }),
    botSend: () => ({ status: 'accepted', opened: true }),
  })
  await click('选择交办方式')
  await click('研发主管（Spec 协作）')
  handlers.botList = async () => { await pending; return { bots: [] } }
  await click('选择交办方式')
  await click('直接开发（单 Worker）')
  finish()
  await tick()
  assert.equal(get('.ib-bot-menu').hidden, true)
  await click('选择交办方式')
  assert.match(get('.ib-bot-menu').textContent!, /仍可直接开发/)
  await click('直接开发（单 Worker）')
  assert.deepEqual(logs('botSend'), [])
  await click('发送给开发 Worker')
  assert.equal(logs('botSend')[0].mode, 'direct')
  assert.ok(field('查看开发 Worker'))
  assert.doesNotMatch(get('footer .status').textContent!, /会话/)
})

test('补充说明保留换行和首尾空格，保存后可重开，切换需求时未保存的草稿各自独立', async t => {
  const other = archived(page)
  const manual = archived(draft)
  const view = { notes: '文件内容', stamp: 'first-hash', attachments: 1, total: 2,
    rounds: [firstRound], saveAs: secondRound.name }
  const { get, logs, click, field, type, document } = await mount(t, {
    recent: () => listing(other, manual),
    projectNotes: p => p.archiveId === other.archiveId ? view : { ...view, notes: '另一个项目' },
    saveProjectNotes: p => Object.assign(view, { notes: p.notes, stamp: 'new-hash',
      rounds: [firstRound, secondRound], saveAs: '第三次修改' }),
  })
  const editor = () => field('补充说明')
  const files = get('.ib-notes .ib-line').textContent!
  assert.match(files, /需求说明\.md、补充说明\.md.*附件\/ 已存 1 \/ 2 份/)
  assert.equal(editor().value, '文件内容')
  assert.equal(field('保存说明').disabled, true)
  const note = '  临时说明\n引用 <img src=x>  \n'
  type(editor(), note)
  get('.case-row[data-key="' + manual.archiveId + '"]').click()
  await tick()
  assert.equal(editor().value, '另一个项目')
  get('.case-row[data-key="' + other.archiveId + '"]').click()
  await tick()
  assert.equal(editor().value, note)
  assert.equal(logs('saveProjectNotes').length, 0)
  await click('保存说明')
  assert.deepEqual(logs('saveProjectNotes'), [{epoch:'first', archiveId:other.archiveId, version:1, notes:note, stamp:'first-hash'}])
  assert.match(get('.ib-notes').textContent!, /已保存到项目/)
  await click('刷新')
  assert.equal(editor().value, note)
  assert.equal(document.querySelector('img'), null)
  type(editor(), '')
  await click('保存说明')
  assert.equal(logs('saveProjectNotes')[1].stamp, 'new-hash')
  assert.equal(view.notes, '')
})

test('按倒序查看修改记录，打开旧文档只提交轮次并保留当前草稿', async t => {
  const row = { ...archived(page), version: 2 }
  const { get, click, field, type, logs } = await mount(t, {
    recent: () => listing(row),
    projectNotes: () => ({ notes: '上次保存', stamp: 'latest', attachments: 0, total: 0,
      rounds: [firstRound, { ...secondRound, version: 2 }], saveAs: '第三次修改' }),
    openProjectRound: () => ({ path: 'requirements/第一次修改/README.md' }),
  })
  assert.match(get('.ib-save-to').textContent!, /第三次修改.*保留/)
  type(field('补充说明'), '尚未保存的文字')
  get('.ib-notes summary').click()
  assert.match(get('.ib-rounds').textContent!, /打开第二次修改.*材料 v2.*打开第一次修改.*材料 v1/)
  await click('打开第一次修改')
  assert.deepEqual(logs('openProjectRound'), [{epoch:'first', archiveId:row.archiveId, version:2, round:1}])
  assert.match(get('.ib-notes details .status').textContent!, /已打开.*第一次修改.*README\.md/)
  assert.equal(logs('saveProjectNotes').length, 0)
  assert.equal(field('补充说明').value, '尚未保存的文字')
  assert.equal(field('保存说明').disabled, false)
})

test('说明读取失败可重试，保存冲突不会覆盖文件或丢失草稿，超长不截断', async t => {
  const view = { notes: '原文', stamp: 'old', attachments: 0, total: 0,
    rounds: [firstRound], saveAs: secondRound.name }
  const { get, click, field, type, handlers, logs } = await mount(t, {
    projectNotes: () => { throw Error('材料暂不可读') },
    saveProjectNotes: () => { throw Error('文件已更改') },
  })
  assert.equal(field('补充说明').readOnly, true)
  assert.match(get('.ib-notes').textContent!, /材料暂不可读/)
  handlers.projectNotes = () => view
  await click('重新读取')
  type(field('补充说明'), 'x'.repeat(60001))
  assert.equal(field('保存说明').disabled, true)
  assert.equal(field('补充说明').value.length, 60001)
  type(field('补充说明'), '草稿')
  await click('保存说明')
  assert.equal(field('补充说明').value, '草稿')
  assert.match(get('.ib-notes').textContent!, /文件已更改/)
  Object.assign(view, { notes:'外部更新', stamp:'changed' })
  await click('重新读取')
  assert.equal(field('保存说明').disabled, true)
  assert.equal(field('补充说明').value, '草稿')
  assert.equal(get('.ib-notes pre').textContent, '外部更新')
  await click('继续编辑草稿')
  type(field('补充说明'), '外部更新与草稿')
  handlers.saveProjectNotes = p => ({ ...view, notes:p.notes, stamp:'latest' })
  await click('保存说明')
  assert.equal(logs('saveProjectNotes')[1].stamp, 'changed')
  assert.equal(field('补充说明').value, '外部更新与草稿')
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
