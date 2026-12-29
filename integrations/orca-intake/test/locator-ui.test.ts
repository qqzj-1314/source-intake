import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { deskFixture } from './desk-fixture'
import { locatorFixture } from './locator-fixture'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import type { LocateQuery, Menu } from '../src/locator-types'

const html = readFileSync('dist/editor.html', 'utf8')
const code = readFileSync('dist/editor.js', 'utf8')

type Fixture = Awaited<ReturnType<typeof deskFixture>>
type Params = Record<string, unknown>
async function mount(t: TestContext, f: Fixture) {
  const frame = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => frame.window.close())
  const { window } = frame
  const doc = window.document
  const calls: { name: string; input: Params }[] = []
  const pending = new Set<Promise<unknown>>()
  const request = t.mock.fn((name: string, input: Params = {}) => {
    const data = structuredClone(input)
    calls.push({ name, input: data })
    const task = Promise.resolve().then(() => f.session.actions[name](data)).then(response => structuredClone(response))
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  })
  async function idle() {
    for (let turn = 0; turn < 30; turn++) {
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!pending.size) return
      await Promise.allSettled([...pending])
    }
    assert.fail('请求未结束')
  }
  Object.assign(window, { orca: { plugin: { request } } })
  window.eval(code)
  await idle()
  function get(selector: string, root: ParentNode = doc) {
    const node = root.querySelector<HTMLElement>(selector)
    assert.ok(node, selector + ' 缺失。' + doc.querySelector('.failure')?.textContent)
    return node
  }
  function field(label: string, root: ParentNode = doc) {
    return get('[aria-label="' + label + '"]', root) as HTMLInputElement
  }
  function fill(label: string, value: string, root: ParentNode = doc) {
    const node = field(label, root)
    node.value = value
    node.dispatchEvent(new window.Event('input', { bubbles: true }))
    node.dispatchEvent(new window.Event('change', { bubbles: true }))
  }
  async function click(label: string) {
    field(label).click()
    await idle()
  }
  async function preview() {
    await click('BOS 需求')
    get('.case-row').click()
    await idle()
  }
  await preview()
  function toggle(text: string) {
    const node = [...doc.querySelectorAll('.lc label.ib-checkbox')].find(node => node.textContent === text)
    assert.ok(node, text)
    get('input', node).click()
  }
  function show(scope: string) {
    const panel = get('[data-locator-section="' + scope + '"]') as HTMLDetailsElement
    panel.open = true
    return panel
  }
  const count = (name: string) => calls.filter(c => c.name === name).length
  const latest = (name: string) => calls.findLast(c => c.name === name)!.input
  return { doc, calls, get, field, fill, click, idle, toggle, show, count, latest }
}


test('A16 页面只读取已保存且有开发范围的需求，不自动选源、确认或建档', async t => {
  const initial = await deskFixture(t)
  const pending = await mount(t, initial)
  assert.equal(pending.doc.querySelector('.lc'), null)
  assert.equal(pending.count('locateGet'), 0)
  const { f, h } = await locatorFixture(t)
  const ui = await mount(t, f)
  assert.deepEqual(ui.calls.filter(c => c.name.startsWith('locate')).map(c => c.name), ['locateGet'])
  assert.equal(ui.latest('locateGet').reviewDigest, h.reviewDigest)
  assert.equal(ui.get('.lc-state').textContent, '待定位')
  assert.equal(ui.doc.querySelector('.lc-after,.lc-actions'), null)
  assert.equal(existsSync(f.baseDir), false)
})

test('A17 批量导入核对医院和原始参数，权限正确后按同 CSP 菜单 ID 选择', async t => {
  const { f, menu } = await locatorFixture(t)
  const ui = await mount(t, f)
  ui.show('samples')
  ui.show('menus')
  const common = { file: menu.file, permission: menu.permission, name: f.info.title, enabled: true }
  ui.toggle('批量粘贴 JSON')
  for (const bad of [
    { ...common, id: 'alien', hospital: '异院' },
    { ...common, id: 'clash', file: 'List.csp?Model=1', params: 'Model=2' },
    { ...common, id: 'typo', permisson: '权限' },
  ]) {
    ui.fill('菜单 JSON', JSON.stringify([bad]))
    await ui.click('保存菜单')
    assert.ok(ui.get('.lc [role=alert]').textContent)
    assert.equal(ui.count('locateMenus'), 0)
  }
  const raw = 'Model=2&ID=x%7Cy&ID=z'
  const menus = [{ ...common, id: 'a', params: 'Model=1' },
    { ...common, id: 'b', file: 'List.csp?' + raw }, { ...common, id: 'c' },
    { ...common, id: 'd', enabled: false }]
  ui.fill('菜单 JSON', JSON.stringify(menus))
  await ui.click('保存菜单')
  const recorded = ui.latest('locateMenus').menus as Menu[]
  assert.equal(recorded[1].file, 'List.csp')
  assert.equal(recorded[1].params, raw)
  assert.equal(recorded[1].campus, '东院区')
  assert.equal(recorded[1].hospital, f.hospital)
  assert.equal(recorded[1].version, 'V1')
  assert.equal(ui.doc.querySelector('.lc-entry'), null)
  ui.fill('业务入口名称', f.info.title)
  ui.fill('已核实的权限组', menu.permission)
  await ui.click('重新分析')
  assert.match(ui.get('.lc-issues').textContent!, /多个菜单/)
  assert.equal(ui.doc.querySelectorAll('.lc-candidate').length, 3)
  assert.equal(ui.doc.querySelector('[aria-label="选择入口 d"]'), null)
  assert.equal(ui.doc.querySelector('.lc-actions'), null)
  await ui.click('选择入口 b')
  const query = ui.latest('locateAnalyze').query as LocateQuery
  assert.equal(query.menuId, 'b')
  assert.equal(query.params, raw)
  assert.equal(query.permission, menu.permission)
  assert.equal(ui.get('.lc-entry').textContent, 'List.csp')
  assert.equal(ui.count('locateFreeze'), 0)
})

test('A17 单条登记明确拆分参数，无法确认冲突时保留输入', async t => {
  const { f } = await locatorFixture(t)
  const ui = await mount(t, f)
  ui.show('samples')
  ui.show('menus')
  ui.fill('菜单 ID', 'demo')
  ui.fill('菜单名称', '门诊统计')
  ui.fill('菜单入口文件', 'pages/Visit.csp?Model=2')
  ui.fill('菜单参数', 'Model=1')
  await ui.click('保存菜单')
  assert.equal(ui.count('locateMenus'), 0)
  assert.match(ui.get('.lc [role=alert]').textContent!, /核对/)
  assert.equal(ui.field('菜单入口文件').value, 'pages/Visit.csp?Model=2')
  ui.fill('菜单参数', '')
  await ui.click('保存菜单')
  const [record] = ui.latest('locateMenus').menus as Menu[]
  assert.equal(record.file, 'pages/Visit.csp')
  assert.equal(record.params, 'Model=2')
  ui.fill('精确入口', 'pages/Visit.csp?Model=1')
  ui.fill('入口参数', 'Model=2')
  const before = ui.count('locateAnalyze')
  await ui.click('重新分析')
  assert.equal(ui.count('locateAnalyze'), before)
  assert.match(ui.get('.lc [role=alert]').textContent!, /核对/)
  ui.fill('精确入口', 'pages/Visit.csp?Model=2')
  await ui.click('重新分析')
  const query = ui.latest('locateAnalyze').query as LocateQuery
  assert.equal(query.entry, 'pages/Visit.csp')
  assert.equal(query.params, 'Model=2')
})

test('A18 引用、反向调用和精确搜索携带相同索引摘要跳转，源码只读，非本单页面不进清单', async t => {
  const { f, get } = await locatorFixture(t)
  const ui = await mount(t, f)
  const files = {
    'List.csp': '<title>列表显示检查提示</title>\n<script src="List.js"></script>',
    'List.js': '// <img src=x onerror=alert(1)>\nfunction checkUser() { return 1 }',
    'Detail.csp': '<title>明细查询</title>\n\n<script src="List.js"></script>',
  }
  for (const [name, text] of Object.entries(files)) {
    const path = join(f.parent, name)
    await writeFile(path, text)
    f.source.paths.push(path)
  }
  ui.show('samples')
  await ui.click('选择本地样本')
  assert.equal(ui.count('locatePick'), 1)
  ui.fill('精确入口', 'List.csp')
  await ui.click('重新分析')
  assert.equal(ui.get('.lc-entry').textContent, 'List.csp')
  assert.equal(ui.doc.querySelectorAll('.lc-fetch').length, 2)
  assert.equal(ui.doc.querySelectorAll('.lc-reference').length, 1)
  assert.equal(ui.count('locateRead'), 0)
  const links = ui.show('links')
  ui.field('查看 List.csp 第 2 行', links).click()
  await ui.idle()
  assert.match(ui.get('.lc-current').textContent!, /List\.js/)
  assert.equal(ui.latest('locateRead').line, 2)
  await ui.click('返回依据')
  const usage = ui.show('regression')
  ui.field('查看 Detail.csp 第 3 行', usage).click()
  await ui.idle()
  assert.equal(ui.latest('locateRead').file, 'Detail.csp')
  assert.equal(ui.latest('locateRead').line, 3)
  ui.fill('精确搜索源码', 'checkUser')
  await ui.click('搜索源码')
  assert.equal(ui.doc.querySelectorAll('.lc-hit').length, 1)
  ui.field('查看 List.js 第 2 行', ui.get('.lc-hit')).click()
  await ui.idle()
  assert.match(ui.get('.lc-current code').textContent!, /function checkUser/)
  assert.match(ui.get('.lc-code').textContent!, /<img/)
  assert.equal(ui.doc.querySelector('.lc img'), null)
  assert.equal(ui.latest('locateRead').catalogDigest, ui.latest('locateSearch').catalogDigest)
  assert.match(String(ui.latest('locateRead').sha256), /^[a-f0-9]{64}$/)
  await ui.click('确认清单 · 2 个文件')
  const saved = await get()
  assert.deepEqual(saved.frozen?.files, ['List.csp', 'List.js'])
  assert.ok(ui.get('.lc-after'))
  assert.equal(ui.latest('locateFreeze').confirmed, false)
  assert.equal(ui.latest('locateFreeze').reason, '')
})

test('A19 报表外壳和动态引用单独提示，按未齐范围确认，禁止宣称齐备', async t => {
  const { f, get, pick } = await locatorFixture(t)
  await pick(await get(), { 'Report.js': 'window.open("report.raq")\nwindow.open(dynamicUrl)' })
  const ui = await mount(t, f)
  ui.fill('精确入口', 'Report.js')
  await ui.click('重新分析')
  assert.match(ui.get('.lc-issues').textContent!, /报表|资源/)
  assert.match(ui.get('.lc-issues').textContent!, /动态/)
  assert.equal(ui.field('确认已有范围').disabled, true)
  await ui.click('确认已有范围')
  assert.equal(ui.count('locateFreeze'), 0)
  ui.toggle('已核对已知文件与待补项，本次仅确认已列范围')
  await ui.click('确认已有范围')
  assert.equal(ui.latest('locateFreeze').confirmed, true)
  assert.match(ui.get('.lc-state').textContent!, /待补/)
  assert.match(ui.get('.lc-next').textContent!, /待核实/)
  assert.deepEqual((await get()).frozen?.files, ['Report.js'])
})

test('A20 冷启动只冻结首轮明确入口，取消选源保留输入，改范围或规格立即撤下后续入口', async t => {
  const { f, get } = await locatorFixture(t)
  const ui = await mount(t, f)
  ui.fill('精确入口', 'List.js')
  ui.show('samples')
  await ui.click('选择本地样本')
  assert.equal(ui.field('精确入口').value, 'List.js')
  assert.equal(ui.count('locateFreeze'), 0)
  await ui.click('重新分析')
  assert.equal(ui.field('确认首轮入口').disabled, true)
  assert.equal(ui.doc.querySelector('.lc-after'), null)
  ui.toggle('只确认本轮精确入口，依赖需继续核实')
  await ui.click('确认首轮入口')
  assert.ok(ui.get('.lc-after'))
  assert.match(ui.get('.lc-state').textContent!, /首轮.*待核实/)
  assert.equal(ui.get('.lc-editor').hidden, true)
  assert.deepEqual((await get()).frozen?.files, ['List.js'])
  await ui.click('查看清单')
  ui.fill('精确入口', 'New.js')
  assert.equal(ui.doc.querySelector('.lc-after'), null)
  assert.equal(ui.get('.lc-result').hidden, true)
  await ui.click('重新分析')
  assert.equal((await get()).frozen, undefined)
  assert.match(ui.get('.lc-delta').textContent!, /新增 New\.js.*移出 List\.js/)
  assert.equal(ui.field('确认首轮入口').disabled, true)
  ui.toggle('只确认本轮精确入口，依赖需继续核实')
  await ui.click('确认首轮入口')
  assert.match(ui.get('.lc-summary').textContent!, /v2/)
  await ui.click('核对需求')
  ui.fill('本院版本', 'V2')
  assert.equal(ui.doc.querySelector('.lc'), null)
  assert.equal(existsSync(f.baseDir), false)
})

test('A20 排除必要依赖和手工补入需重新分析、核对缺项并说明依据', async t => {
  const { f, get, pick } = await locatorFixture(t)
  await pick(await get(), {
    'List.csp': '<title>业务查询</title>\n<script src="Query.js"></script>',
    'Query.js': 'const probe = 1', 'Extra.js': 'const supplement = 1',
  })
  const ui = await mount(t, f)
  ui.fill('精确入口', 'List.csp')
  await ui.click('重新分析')
  await ui.click('排除 Query.js')
  assert.equal(ui.field('排除文件').value, 'Query.js')
  ui.fill('手工补入', 'Extra.js')
  await ui.click('重新分析')
  assert.equal(ui.doc.querySelectorAll('.lc-excluded').length, 1)
  assert.equal(ui.doc.querySelectorAll('.lc-fetch').length, 2)
  ui.toggle('已核对已知文件与待补项，本次仅确认已列范围')
  assert.equal(ui.field('确认已有范围').disabled, true)
  ui.fill('范围调整依据', '本次仅核对列表和共用输入提示，查询由其他组负责。')
  await ui.click('确认已有范围')
  const frozen = (await get()).frozen
  assert.deepEqual(frozen?.files, ['List.csp', 'Extra.js'])
  assert.match(frozen?.reason ?? '', /其他组负责/)
  await ui.click('查看清单')
  ui.show('samples')
  ui.show('menus')
  ui.fill('菜单 ID', 'unsaved')
  assert.equal(ui.doc.querySelector('.lc-after'), null)
  assert.equal(ui.field('重新分析').disabled, true)
  ui.fill('精确入口', 'Extra.js')
  assert.equal(ui.field('选择本地样本').disabled, true)
  assert.equal(ui.field('菜单 ID').value, 'unsaved')
  await ui.click('放弃未提交的索引调整')
  assert.equal(ui.field('精确入口').value, 'Extra.js')
  assert.equal(ui.field('重新分析').disabled, false)
  assert.equal(ui.doc.querySelector('.lc-after'), null)
})

test('A20 打开选择器期间另一窗口撤销计划，取消选择不能复用原计划', async t => {
  const { f, get, suggest, freeze } = await locatorFixture(t)
  const one = await suggest(await get(), { entry: 'List.js' })
  const saved = await freeze(one, { confirmed: true })
  const ui = await mount(t, f)
  assert.ok(ui.get('.lc-after'))
  await ui.click('查看清单')
  ui.show('samples')
  await suggest(saved, { entry: 'New.js' })
  await ui.click('选择本地样本')
  assert.match(ui.get('.lc-message').textContent!, /其他窗口/)
  assert.equal(ui.doc.querySelector('.lc-after'), null)
  assert.equal(ui.get('.lc-result').hidden, true)
  assert.equal(ui.count('locateFreeze'), 0)
  assert.equal(ui.field('精确入口').value, 'List.js')
  await ui.click('重新分析')
  assert.equal(ui.field('确认首轮入口').disabled, true)
  assert.equal(ui.doc.querySelector('.lc-after'), null)
})
