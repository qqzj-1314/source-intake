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
  }
  return { doc, calls, get, field, fill, click, idle, preview }
}


test('接单页只呈现来源、材料、项目与源码工具，不展示或读取业务核对表单', async t => {
  const f=await deskFixture(t)
  f.info.summary='按会诊完成时间统计，字段包括会诊人姓名、总例次、同意例次和不同意例次占比。'
  const ui=await mount(t,f)
  await ui.preview()
  for(const label of ['源码定位','本地补入','粘贴代码','医院拉取'])assert.ok(ui.field(label))
  assert.doesNotMatch(ui.get('article').textContent!,/核对需求|本院版本|保留行为|处理方式|确认业务变更|查阅本院资料|预览结论|保存核对/)
  assert.equal(ui.doc.querySelector('.rv, .lc'),null)
  assert.ok(!ui.calls.some(c=>/^(review|locate|knowledge)/.test(c.name)))
  assert.equal(existsSync(f.baseDir),false)
  await ui.click('源码定位')
  assert.equal(ui.field('业务入口名称').value,f.info.title)
  assert.equal(ui.field('源码版本').value,'')
  ui.fill('精确入口','csp/med/Report.csp')
  await ui.click('重新分析')
  const confirmation = [...ui.doc.querySelectorAll('.lc label.ib-checkbox')].find(el=>el.textContent==='只确认本轮精确入口，依赖需继续核实')
  assert.ok(confirmation)
  ui.get('input',confirmation).click()
  assert.equal(ui.field('确认首轮入口').disabled,false)
  await ui.click('确认首轮入口')
  assert.ok(ui.doc.querySelector('.lc-after'),ui.get('.lc').textContent!)
  assert.ok(!ui.calls.some(c=>/^(review|knowledge|prepareStart|prepareTargets|file)/.test(c.name)))
  assert.equal((await f.get()).revision,0)
  assert.equal(existsSync(f.baseDir),false)
})

test('五种历史结论不阻止定位、不产生新结论；旧清单只沿用有效的历史授权', async t => {
  for (const route of [
    'configuration', 'collaboration', 'development',
    'pending', 'partial',
  ] as const) {
    const f = await deskFixture(t)
    const initial = await f.get()
    const draft = readyDraft(initial)
    const handling = draft.handling!
    handling.next = '本院管理员确认接口配置并开启提示'
    handling.rollback = '恢复原值'
    if (route === 'partial') {
      // Only old reviews have multiple individual decisions. Preserve their approved subset.
      delete draft.handling
      const old = { ...handling, owner: '核对人', acceptance: '打开列表后显示提示，导出保持原样。' }
      draft.clauses = [
        { ...old, id: 'AC01', route: 'configuration', requirement: '启用列表提示配置' },
        { ...old, id: 'AC09', route: 'development', requirement: '新增提示内容' },
      ]
    } else handling.route = route
    const stored = await f.store(initial, draft)
    const ui = await mount(t, f)
    await ui.preview()
    assert.equal(ui.doc.querySelector('.rv'),null)
    await ui.click('源码定位')
    assert.ok(ui.get('.lc'))
    const token=ui.calls.find(c=>c.name==='locateGet')!.input.reviewDigest
    if (route==='development'||route==='partial') assert.equal(token, stored.digest)
    else assert.notEqual(token, stored.digest)
    if (route==='partial') assert.equal(ui.field('业务入口名称').value,'新增提示内容')
    assert.ok(!ui.calls.some(c=>/^(review|knowledge|prepareStart|prepareTargets|file)/.test(c.name)))
    assert.equal((await f.get()).digest,stored.digest)
  }
})
