import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

// Exercise exactly what the sidebar panel loads. The only fake is Orca's bridge.
// Run the build first. Never auto-fetch the document's script or any other URL.
const html = readFileSync('dist/panel.html', 'utf8')
const script = readFileSync('dist/panel.js', 'utf8')
const items = [
  { id: 'consult', number: 'DEMO-01', title: '会诊人筛选', hospital: '示例医院', summary: '查询和导出一致。', filename: 'Consult.js' },
  { id: 'print', number: 'DEMO-02', title: '打印份数', hospital: '示例医院', summary: '<img onerror="openSample()" src=x>', filename: 'Print.js' },
  { id: 'queue', number: 'DEMO-03', title: '等候时间', hospital: '练习门诊', summary: '保留叫号顺序。', filename: 'Queue.js' },
]
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
type Selection = { id?: string; query?: string; scroll?: number }
type Replies = Record<string, (input: Selection) => unknown>

async function frame(t: TestContext, saved: Selection = {}, overrides: Replies = {}) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => dom.window.close())
  const { window } = dom
  const doc = window.document
  doc.getElementById('app')!.dataset.mode='practice'
  const calls: { name: string; input: Selection }[] = []
  const handlers: Replies = {
    desk: () => ({ items, selection: { ...saved } }),
    remember: input => { Object.assign(saved, input); return { ok: true } },
    ...overrides,
  }
  const request = t.mock.fn(async (name: string, data: Selection = {}) => {
    const input = structuredClone(data)
    calls.push({ name, input })
    return handlers[name](input)
  })
  Object.assign(window, { orca: { plugin: { request } } })
  function node(selector: string) {
    const target = doc.querySelector<HTMLElement>(selector)
    assert.ok(target, '页面应包含 ' + selector)
    return target
  }
  assert.ok(node('script[src="./panel.js"]'))
  window.eval(script)
  await tick()
  return {
    doc, node, calls, handlers,
    click: async (s: string) => { node(s).click(); await tick() },
    key: (target: Element, key: string) => target.dispatchEvent(new window.KeyboardEvent('keydown',
      { key, bubbles: true, cancelable: true })),
    type: async (text: string) => {
      const input = node('input') as HTMLInputElement
      input.value = text
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
      await tick()
    },
  }
}

test('A01 本地练习在面板内打开，搜索和键盘切换不触发工作区操作', async t => {
  const { doc, node, calls, click, key, type } = await frame(t)
  assert.deepEqual(calls.map(c => c.name), ['desk'])
  assert.match(node('header').textContent!, /本地练习/)
  assert.equal(doc.querySelectorAll('.case-row').length, 3)
  await type('示例医院')
  assert.equal(doc.querySelectorAll('.case-row').length, 2)
  await type('demo-02')
  assert.equal(node('.case-row').dataset.key, 'print')
  await type('等候')
  assert.equal(node('.case-row').dataset.key, 'queue')
  await type('没有匹配项')
  assert.equal(doc.querySelectorAll('.case-row').length, 0)
  await click('.empty button')
  key(node('input'), 'ArrowDown')
  key(doc.activeElement!, 'End')
  assert.equal(doc.activeElement, node('[data-key=queue]'))
  key(doc.activeElement!, 'Home')
  key(doc.activeElement!, 'ArrowDown')
  assert.equal(doc.activeElement, node('[data-key=print]'))
  await click('[data-key=print]')
  assert.equal(doc.activeElement, node('h2'))
  assert.ok(node('.desk').classList.contains('view-detail'))
  assert.match(node('.summary').textContent!, /<img/)
  assert.equal(doc.querySelector('img'), null)
  key(node('h2'), 'Escape')
  assert.equal(doc.activeElement, node('[data-key=print]'))
  assert.equal(node('.desk').classList.contains('view-detail'), false)
  assert.ok(calls.every(c => ['desk', 'remember'].includes(c.name)))
})

test('DEMO-01 默认直接开发且只交办练习单，超时只核对原 Worker，切换练习无残留', async t => {
  const { doc, node, calls, click } = await frame(t, {}, {
    botSend: () => { throw Error('timed out') },
    botOpen: () => ({ status: 'unknown', opened: true }),
    pick: () => ({ names: ['私有文件.txt'], cancelled: false }),
  })
  assert.match(node('.ib-bot-hint').textContent!, /一个 Codex Worker.*Spec 协作.*不发送所选文件/)
  assert.equal(node('.ib-bot-send').textContent, '发送给开发 Worker')
  await click('.picker button')
  await click('.ib-bot-send')
  assert.match(node('footer .failure').textContent!, /核对/)
  assert.equal(node('.ib-bot-send').textContent, '查看开发 Worker')
  await click('.ib-bot-send')
  const input = { archiveId: 'DEMO-01', mode: 'direct' }
  assert.deepEqual(calls.filter(c => c.name.startsWith('bot')), [
    { name: 'botSend', input }, { name: 'botOpen', input },
  ])
  assert.match(node('footer .failure').textContent!, /待核实.*查看开发 Worker/)
  await click('[data-key=print]')
  assert.equal(doc.querySelector('.ib-bot'), null)
})

test('DEMO-01 仍可选择研发主管，仅在点击发送后交办 Spec 协作', async t => {
  const { calls, click } = await frame(t, {}, {
    botList: () => ({ bots: [{ id: 'lead', name: '研发主管', paused: false }] }),
    botSend: () => ({ status: 'accepted', opened: true }),
  })
  await click('.ib-bot-choose')
  await click('[aria-label="研发主管（Spec 协作）"]')
  assert.deepEqual(calls.filter(c => c.name.startsWith('bot')), [{ name: 'botList', input: {} }])
  await click('.ib-bot-send')
  assert.deepEqual(calls.at(-1), { name: 'botSend', input: { archiveId: 'DEMO-01', botId: 'lead', botName: '研发主管' } })
})

test('A01 隐藏列表后仍记住搜索、选中行、滚动位置，重新打开恢复状态', async t => {
  const saved: Selection = {}
  const first = await frame(t, saved)
  await first.type('示例')
  first.node('.rows').scrollTop = 46
  await first.click('[data-key=print]')
  first.node('.rows').scrollTop = 0 // a compact frame hides the list
  first.handlers.openSample = () => ({ path: 'local/Print.js' })
  await first.click('.primary')
  assert.deepEqual(saved, { id: 'print', query: '示例', scroll: 46 })
  const next = await frame(t, saved)
  assert.equal((next.node('input') as HTMLInputElement).value, '示例')
  assert.equal(next.node('h2').textContent, '打印份数')
  await next.click('.meta button')
  assert.equal(next.node('.rows').scrollTop, 46)
})

test('A02 加载、保存、打开失败可重试，双击只发送一笔明确目标', async t => {
  const fail = () => { throw Error('模拟错误') }
  const { node, click, handlers, calls, type } = await frame(t, {}, { desk: fail, remember: fail, openSample: fail })
  handlers.desk = () => ({ items })
  await click('#app > .failure button')
  await type('打印')
  handlers.remember = () => ({ ok: true })
  await click('.save-error button')
  node('.primary').click()
  await click('.primary')
  const attempts = () => calls.filter(c => c.name === 'openSample')
  assert.deepEqual(attempts(), [{ name: 'openSample', input: { id: 'print' } }])
  handlers.openSample = () => ({ path: 'local/Print.js' })
  await click('.feedback .failure button')
  assert.equal(attempts().length, 2)
  assert.match(node('.feedback').textContent!, /Print.js/)
})

test('A03 自检仅由点击触发，失败可重试，返回保留原需求', async t => {
  const { node, click, handlers, calls } = await frame(t, {}, { diagnostics: () => { throw Error() } })
  await click('[data-key=queue]')
  assert.ok(!calls.some(c => c.name === 'diagnostics'))
  await click('header button')
  handlers.diagnostics = () => ({ checks: [
    { name: '引擎', ok: true, detail: '可用' }, { name: '凭据', ok: false, detail: '存储不可用' },
  ] })
  await click('.checks .failure button')
  assert.match(node('.passed').textContent!, /通过/)
  assert.match(node('.attention').textContent!, /存储不可用/)
  await click('.checks > button')
  assert.equal(node('h2').textContent, '等候时间')
})

test('A04 差异拒绝不匹配的文件，源码和文件名仅按文本显示', async t => {
  const { click, node, handlers, doc } = await frame(t, {}, { diff: () => ({ filename: 'Other.js', lines: [] }) })
  await click('.file button')
  handlers.diff = () => ({ filename: 'Consult.js', lines: [
    { kind: 'remove', before: 1, after: null, text: '<img src=x onerror=alert(1)>' },
    { kind: 'add', before: null, after: 1, text: 'after' },
    { kind: 'same', before: 2, after: 2, text: 'unchanged' },
    { kind: 'limit', text: '截断' },
  ] })
  await click('.preview .failure button')
  assert.equal(doc.querySelectorAll('.line').length, 4)
  assert.equal(node('.add .prefix').textContent, '+')
  assert.match(node('.remove').textContent!, /<img/)
  assert.equal(doc.querySelector('img'), null)
  await click('.file button')
  assert.equal(node('.preview').hidden, true)
})

test('A04 多选、取消、再次选择和失败恢复互不覆盖其他单', async t => {
  const { click, node, handlers, doc } = await frame(t, {}, { pick: () => { throw Error() } })
  await click('.picker button')
  handlers.pick = () => ({ names: ['A.js', '<b>B.js</b>'], cancelled: false })
  await click('.failure button')
  assert.equal(doc.querySelectorAll('.names li').length, 2)
  assert.equal(doc.querySelector('.names b'), null)
  handlers.pick = () => ({ names: [], cancelled: true })
  await click('.picker button')
  assert.equal(doc.querySelectorAll('.names li').length, 2)
  await click('[data-key=print]')
  assert.equal(doc.querySelectorAll('.names li').length, 0)
  await click('[data-key=consult]')
  assert.equal(doc.querySelectorAll('.names li').length, 2)
  handlers.pick = () => ({ names: ['new.js'], cancelled: false })
  await click('.picker button')
  assert.equal(node('.names').textContent, 'new.js')
})
