import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { JSDOM } from 'jsdom'

const html = readFileSync('dist/panel.html', 'utf8')
const panel = readFileSync('dist/panel.js', 'utf8')
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const names = ['研发主管', '需求分析师', '质量验收工程师']
function setup(states: string[], stamp = 'checked') {
  return { stamp, codex: true, roles: states.map((state, i) => ({ name: names[i], state, detail: '<img src=x>' })) }
}

async function mount(t: TestContext, shortcut: boolean, ...replies: unknown[]) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => window.close())
  const calls: unknown[] = []
  async function request(name: string, data: unknown) {
    if (name === 'settings') return { account: '测试', epoch: 'test', acceptor: '', baseDir: '', protected: true }
    if (name === 'recent') return { account: '测试', rows: [] }
    calls.push([name, structuredClone(data)])
    const next = replies.shift()
    if (next instanceof Error) throw next
    return next
  }
  Object.assign(window, { orca: { plugin: { request } } })
  window.eval(panel)
  await tick()
  const { document } = window
  const button = (name: string) => document.querySelector<HTMLButtonElement>('button[aria-label="' + name + '"]')
  assert.deepEqual(calls, [])
  button(shortcut ? '配置三 Bot 协作' : '设置')!.click()
  await tick()
  const group = document.querySelector<HTMLDetailsElement>('article .ib-fold')!
  const summary = group.querySelector('summary')!
  assert.equal(summary.textContent, '三 Bot 协作')
  assert.equal(group.open, shortcut)
  if (!shortcut) {
    assert.deepEqual(calls, [])
    const toggled = new Promise(resolve => group.addEventListener('toggle', resolve, { once: true }))
    summary.click()
    await toggled
  } else if (!calls.length) {
    await new Promise(resolve => group.addEventListener('toggle', resolve, { once: true }))
  }
  await tick()
  assert.deepEqual(calls, [['botSetupCheck', {}]])
  return { window, group, button, calls }
}

test('设置展开才读取角色，缺失时只提供缺少的角色提示，复制受限时全选，不派工', async t => {
  const { window, group, button, calls } = await mount(t, true, setup(['ready', 'missing', 'missing']))
  assert.equal(button('备份并应用配置'), null)
  assert.equal(group.querySelectorAll('.check').length, 3)
  assert.equal(group.querySelector('img'), null)
  assert.match(group.textContent!, /<img src=x>/)
  assert.match(group.textContent!, /Bots.*本机 Codex/)
  const prompt = group.querySelector('textarea')!
  assert.ok(prompt.readOnly)
  assert.match(prompt.value, /orca bot create --offer.*需求分析师、质量验收工程师.*本人批准/)
  assert.doesNotMatch(prompt.value, /研发主管/)
  button('复制创建提示')!.click()
  await tick()
  assert.equal(prompt.selectionStart, 0)
  assert.equal(prompt.selectionEnd, prompt.value.length)
  const copied: string[] = []
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: (s: string) => copied.push(s) } })
  button('复制创建提示')!.click()
  await tick()
  assert.deepEqual(copied, [prompt.value])
  assert.deepEqual(calls, [['botSetupCheck', {}]])
})

test('不向受阻或不完整清单应用配置，重新检查后仅凭新回执应用一次，独立显示备份和 Codex 状态', async t => {
  const ready = setup(['ready', 'ready', 'ready'])
  const { group, button, calls } = await mount(t, false, setup(['change', 'blocked', 'ready']),
    setup(['change', 'ready']), setup(['change', 'ready', 'change'], 'fresh'),
    { ...ready, backup: 'D:/backup', codex: false }, ready)
  for (let i = 0; i < 2; ++i) {
    assert.equal(button('备份并应用配置'), null)
    button('重新检查')!.click()
    await tick()
  }
  assert.match(group.textContent!, /替换.*SOUL\.md.*SKILL\.md/)
  const apply = button('备份并应用配置')!
  apply.click()
  apply.click()
  button('重新检查')!.click()
  await tick()
  assert.deepEqual(calls, [['botSetupCheck', {}], ['botSetupCheck', {}], ['botSetupCheck', {}],
    ['botSetupApply', { stamp: 'fresh' }]])
  assert.equal(button('备份并应用配置'), null)
  assert.match(group.textContent!, /未检测到 Codex CLI/)
  assert.match(group.textContent!, /三个角色已就绪.*DEMO-01.*研发主管/)
  assert.ok(group.textContent!.includes('D:/backup'))
  button('重新检查')!.click()
  await tick()
  assert.match(group.textContent!, /已检测到 Codex CLI/)
  assert.equal(button('备份并应用配置'), null)
})

test('检查或应用出错后仅允许重新检查，旧按钮不能重发', async t => {
  const { group, button, calls } = await mount(t, false, new Error('检查失败'), setup(['change', 'ready', 'ready']),
    new Error('配置已变更'), setup(['ready', 'ready', 'ready']))
  assert.match(group.textContent!, /检查失败/)
  button('重新检查')!.click()
  await tick()
  const stale = button('备份并应用配置')!
  stale.click()
  await tick()
  assert.match(group.textContent!, /配置已变更/)
  assert.equal(button('备份并应用配置'), null)
  stale.click()
  button('重新检查')!.click()
  await tick()
  assert.deepEqual(calls, [['botSetupCheck', {}], ['botSetupCheck', {}],
    ['botSetupApply', { stamp: 'checked' }], ['botSetupCheck', {}]])
  assert.match(group.textContent!, /三个角色已就绪/)
})
