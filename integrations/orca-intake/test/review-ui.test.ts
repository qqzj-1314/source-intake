import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { deskFixture, readyDraft } from './desk-fixture'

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
    await click('核对需求')
  }
  return { doc, calls, get, field, fill, click, idle, preview }
}

type UI = Awaited<ReturnType<typeof mount>>
function fillDevelopment(ui: UI) {
  ui.fill('本院版本', 'V1')
  ui.fill('院区 · 按需填写', '东院区')
  for (const node of ui.doc.querySelectorAll<HTMLElement>('.rv-clause')) {
    const id = node.dataset.section!
    ui.fill(id + ' 处理方式', 'development', node)
    ui.fill('验收方法与预期', '打开合成测试列表，检查每行提示与导出内容，原有过滤范围不变。', node)
    ui.fill('本院核实依据', '练习环境已确认版本角色与开关，配置中没有检查提示字段，已复现缺失。', node)
    ui.fill('责任人', '演练甲', node)
    for (const c of node.querySelectorAll<HTMLInputElement>('.rv-flags input')) if (!c.checked) c.click()
  }
}

test('A11 预览不建档，验收项保留编号，已确认结论才提示可继续', async t => {
  const f = await deskFixture(t)
  const ui = await mount(t, f)
  await ui.preview()
  assert.equal(ui.get('.rv-result').textContent, '待确认')
  assert.match(ui.field('保留行为').value, /导出|保留/)
  fillDevelopment(ui)
  await ui.click('预览结论')
  assert.equal(ui.get('.rv-result').textContent, '需开发', ui.get('.rv').textContent!)
  assert.equal(ui.get('.rv-after').childElementCount, 0)
  assert.equal(existsSync(f.baseDir), false)
  await ui.click('保存核对')
  assert.match(ui.get('.rv-after').textContent!, /可继续/)
  assert.equal(existsSync(f.baseDir), false)
  await ui.click('新增验收项')
  assert.ok(ui.doc.querySelector('.rv-clause[data-section=AC01]'))
  assert.ok(ui.doc.querySelector('.rv-clause[data-section=AC02]'))
  assert.equal(ui.get('.rv-after').childElementCount, 0)
  await ui.click('预览结论')
  assert.equal(ui.get('.rv-result').textContent, '待确认')
  assert.ok(ui.calls.every(c => ['settings', 'search', 'recent', 'detail', 'reviewGet', 'reviewEvaluate', 'reviewSave', 'locateGet', 'prepareGet'].includes(c.name)))
})

test('A11 复用第一项核查结果不会覆盖另一项已输入的证据', async t => {
  const f = await deskFixture(t)
  const ui = await mount(t, f)
  await ui.preview()
  fillDevelopment(ui)
  await ui.click('预览结论')
  await ui.click('新增验收项')
  assert.equal(ui.get('.rv-summary').textContent, '')
  const second = ui.get('.rv-clause[data-section=AC02]')
  ui.fill('AC02 处理方式', 'development', second)
  const copy = ui.field('沿用 AC01 的本院核查结果', second)
  assert.equal(copy.hidden, false)
  ui.fill('本院核实依据', '另一个独立的现场结论', second)
  assert.equal(copy.hidden, true)
  copy.click()
  assert.equal(ui.field('本院核实依据', second).value, '另一个独立的现场结论')
  await ui.click('新增验收项')
  const third = ui.get('.rv-clause[data-section=AC03]')
  ui.fill('AC03 处理方式', 'development', third)
  ui.field('沿用 AC01 的本院核查结果', third).click()
  const firstBasis = ui.field('本院核实依据', ui.get('.rv-clause[data-section=AC01]')).value
  assert.equal(ui.field('本院核实依据', ui.get('.rv-clause[data-section=AC03]')).value, firstBasis)
})

test('A11 界面与业务校验一致，40 个验收项后不能再增加', async t => {
  const f = await deskFixture(t)
  const before = await f.get()
  const draft = readyDraft(before)
  draft.clauses = Array.from({ length: 40 }, (_, i) => ({
    ...draft.clauses[0], id: 'AC' + String(i + 1).padStart(2, '0'),
  }))
  await f.store(before, draft)
  const ui = await mount(t, f)
  await ui.preview()
  assert.equal(ui.field('新增验收项').disabled, true)
  await ui.click('新增验收项')
  assert.equal(ui.doc.querySelectorAll('.rv-clause').length, 40)
  await ui.click('移除 AC39')
  assert.equal(ui.field('新增验收项').disabled, false)
  await ui.click('新增验收项')
  assert.ok(ui.get('.rv-clause[data-section=AC41]'))
})

test('A12 已保存的五类结论能在详情读取，仅明确缺口可继续', async t => {
  for (const [expected, route] of [
    ['配置可满足', 'configuration'], ['跨产品协同', 'collaboration'], ['需开发', 'development'],
    ['待确认', 'pending'], ['部分满足', 'partial'],
  ] as const) {
    const f = await deskFixture(t)
    const initial = await f.get()
    const draft = readyDraft(initial)
    const ac = draft.clauses[0]
    ac.route = route === 'partial' ? 'configuration' : route
    if (route === 'partial') draft.clauses.push({
      ...ac, id: 'AC09', requirement: '导出同步增加提示', route: 'development',
    })
    await f.store(initial, draft)
    const ui = await mount(t, f)
    await ui.preview()
    assert.equal(ui.get('.rv-result').textContent, expected, ui.get('.rv').textContent!)
    if (route === 'configuration' || route === 'partial') assert.match(ui.get('.rv-decision').textContent!, /配置核对单/)
    if (route === 'collaboration') assert.match(ui.get('.rv-decision').textContent!, /协同清单/)
    assert.equal(ui.get('.rv-after').textContent!.includes('可继续'), route === 'partial' || route === 'development')
    if (route === 'partial') assert.doesNotMatch(ui.get('.rv-after').textContent!, /AC01/)
  }
})

test('A13 未保存的关键附件不能被核实，只读文本分页不执行文件内容也不代替人确认', async t => {
  const f = await deskFixture(t)
  f.info.attachments = [{ id: 'a', name: '需求.md', sourceNumber: f.info.number, critical: true, state: 'pending' }]
  f.source.file = Buffer.from('<img onerror=evil()>' + 'x'.repeat(12000) + '第二页正文')
  const ui = await mount(t, f)
  await ui.preview()
  const label = '已核实 ' + f.info.number + ' 需求.md'
  assert.equal(ui.field(label).disabled, true)
  await ui.click('确认建档 · 下载 1 份')
  await ui.click('核对需求')
  await ui.click('只读查看')
  assert.match(ui.get('.rv-attachment pre').textContent!, /<img onerror/)
  assert.equal(ui.doc.querySelector('.rv-attachment img'), null)
  await ui.click('下一页')
  assert.match(ui.get('.rv-attachment pre').textContent!, /第二页正文/)
  assert.equal(ui.field(label).checked, false)
  fillDevelopment(ui)
  await ui.click('预览结论')
  assert.equal(ui.get('.rv-result').textContent, '待确认')
  ui.field(label).click()
  await ui.click('预览结论')
  assert.equal(ui.get('.rv-result').textContent, '需开发', ui.get('.rv').textContent!)
  ui.fill('院区 · 按需填写', '西院区')
  assert.equal(ui.doc.querySelectorAll('.rv-flags input:checked').length, 0)
  await ui.click('预览结论')
  assert.equal(ui.get('.rv-result').textContent, '待确认')
})

test('A14 口径变化要求确认，可查看旧核对单及重验范围', async t => {
  const f = await deskFixture(t)
  const initial = await f.get()
  await f.store(initial, readyDraft(initial))
  const ui = await mount(t, f)
  await ui.preview()
  ui.fill('业务要求', '由显示检查提示改为禁止操作')
  await ui.click('预览结论')
  assert.equal(ui.get('.rv-result').textContent, '待确认')
  assert.match(ui.get('.rv-evidence').textContent!, /变更前后与影响/)
  assert.match(ui.get('.rv-evidence').textContent!, /需要重验/)
  assert.ok((ui.get('[data-section=change]') as HTMLDetailsElement).open)
  await ui.click('查看核对单 v1')
  const report = ui.field('核对单 v1')
  assert.ok(report.readOnly)
  assert.match(report.value, /显示检查提示/)
  await ui.click('选中全文')
  assert.equal(report.selectionEnd, report.value.length)
})

test('A15 本院资料的登记、废弃与旧版恢复均保留未提交规格', async t => {
  const f = await deskFixture(t)
  const ui = await mount(t, f)
  await ui.preview()
  ui.fill('本院版本', 'V1')
  ui.fill('院区 · 按需填写', '东院区')
  ui.fill('本次范围', '本次仅核对提示文案')
  await ui.click('查阅本院资料')
  ui.fill('资料维护人', '演练管理员')
  ui.fill('资料编号', 'my-config')
  ui.fill('资料标题', '列表显示开关')
  ui.fill('资料类别', 'configuration')
  ui.fill('资料出处', '演练环境配置列表第 3 条')
  ui.fill('资料内容', '检查提示可以按角色显示')
  ui.fill('核实日期', '2025-02-05')
  ui.fill('有效期至', '2099-01-01')
  await ui.click('登记资料')
  assert.match(ui.get('.rv-knowledge').textContent!, /列表显示开关 · v1/)
  assert.equal(ui.field('本次范围').value, '本次仅核对提示文案')
  await ui.click('基于此版更新')
  ui.fill('资料维护人', '演练管理员')
  ui.get('[data-section="entry-form"] input[type=checkbox]').click()
  await ui.click('登记资料')
  assert.match(ui.get('.rv-knowledge').textContent!, /v2 · 已废弃/)
  ui.fill('资料维护人', '演练管理员')
  ui.fill('选择资料历史版本', '0')
  await ui.click('确认恢复旧版')
  assert.match(ui.get('.rv-knowledge').textContent!, /v3/)
  assert.equal(ui.field('本次范围').value, '本次仅核对提示文案')
  assert.equal(ui.calls.find(c => c.name === 'knowledgeRestore')?.input.revision, 1)
  assert.equal(ui.calls.filter(c => c.name === 'reviewSave').length, 0)
})
