import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { deskFixture } from './desk-fixture'
import { locatorFixture } from './locator-fixture'
import { fixture as relayFixture, item as wireSource } from './gateway-fixtures'
import { createPullReader, pairedPolicy } from '../src/pull-reader'
import { setupRig } from './prepare-rig'
import { js, page, cls } from './prepare-cases'
import { attach, fakeSite, importRows } from './directory-fixture'
import type { BatchView, PreparationView, StageFile } from '../src/prepare-types'
import type { CaseHandle } from '../src/review-types'

const html = readFileSync('dist/panel.html', 'utf8')
const code = readFileSync('dist/panel.js', 'utf8')

type Fixture = Awaited<ReturnType<typeof deskFixture>>
type Params = Record<string, unknown>
async function mount(t: TestContext, f: Fixture, previewFromList = true) {
  const frame = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  t.after(() => frame.window.close())
  const { window } = frame
  const doc = window.document
  const calls: { name: string; input: Params }[] = []
  const pending = new Set<Promise<unknown>>()
  const request = t.mock.fn((name: string, input: Params = {}) => {
    const data = structuredClone(input)
    calls.push({ name, input: data })
    if (name.startsWith('preparePaste') && Buffer.byteLength(JSON.stringify({ name, data })) > 64 * 1024)
      throw Error('message too large')
    const task = Promise.resolve().then(() => f.session.actions[name](data)).then(response => structuredClone(response))
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  })
  async function idle() {
    for (let turn = 0; turn < 550; turn++) {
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
  async function expandFiles() {
    doc.querySelector<HTMLElement>('.pr-tools:not([open]) > summary')?.click()
    const files = get('.pr-batch [data-prepare-section="files"]')
    const opened = new Promise<void>(resolve => files.addEventListener('toggle', () => resolve(), { once: true }))
    get('summary', files).click()
    await opened
  }
  async function preview() {
    await click('BOS 需求')
    get('.case-row').click()
    await idle()
  }
  if (previewFromList) await preview()
  function toggle(text: string) {
    const node = [...doc.querySelectorAll('.pr label.ib-checkbox')].find(node => node.textContent === text)
    assert.ok(node, text)
    get('input', node).click()
  }
  const count = (name: string) => calls.filter(c => c.name === name).length
  const latest = (name: string) => calls.findLast(c => c.name === name)!.input
  return { doc, calls, get, field, fill, click, idle, toggle, count, latest, expandFiles }
}



function example(file: string, token: string, state: StageFile['state'] = 'ready'): StageFile {
  return { file, bytes: 132, encoding: 'UTF-8 BOM', sha256: token.repeat(64), origin: '合成目录 ' + token, state }
}
function batch(extra: Partial<BatchView>): BatchView {
  return {
    id: 'job-1', at: '2026-11-01T00:00:00Z', kind: 'hospital', state: 'opened', message: '已打开合成副本。',
    requested: ['Entry.js'], items: [example('Entry.js', 'a', 'written')], missing: [], discovered: [],
    unresolved: [], entry: 'Entry.js', canOpen: true, canRevert: true, canPoll: false, canRetry: false,
    canApply: false, ready: true, ...extra,
  }
}

// The editor, archive, review and locator are real. Simulate edge responses at the P2C boundary
// without a paired device, an Orca workspace or access to the user's files.
function simulated(f: Fixture, initial: Partial<PreparationView> = {}) {
  const state: PreparationView = { handle: f.handle, targets: [], revision: 0, local: [], conflicts: [],
    batches: [], ready: false, ...initial }
  const on = (action: string, run: (data: Params) => unknown) => {
    f.session.actions[action] = async data => run(data)
  }
  on('prepareGet', data => {
    state.handle = { ...data } as CaseHandle
    return state
  })
  const archive = async (data: Params) => {
    state.handle = await f.archive(data as CaseHandle)
    return state
  }
  return { state, on, archive }
}

async function authorised(t: TestContext) {
  const { f, get, suggest, freeze } = await locatorFixture(t)
  const analysis = await suggest(await get(), { entry: 'Entry.js' })
  const plan = (await freeze(analysis, { confirmed: true })).frozen!
  return { f, plan }
}

test('A21 确认范围和已记住设备只需一次开始，按返回的档案刷新原单，不查询设备或授权模型', async t => {
  const { f, plan } = await authorised(t)
  const { state, on, archive } = simulated(f, { targetId: 'mine', targetLabel: '合成只读设备' })
  on('prepareStart', async input => {
    state.batches = [batch({ planId: plan.id, ack: 'confirmed' })]
    state.selected = 'job-1'
    return archive(input)
  })
  const ui = await mount(t, f)
  await ui.click('源码定位')
  assert.ok(ui.calls.filter(c => c.name.startsWith('prepare')).every(c => c.name === 'prepareGet'))
  const start = ui.field('建档并取 1 个文件')
  assert.match(ui.get('.pr-remote').textContent!, /合成只读设备/)
  start.click()
  start.click()
  await ui.idle()
  assert.equal(ui.count('prepareStart'), 1)
  assert.deepEqual(Object.keys(ui.latest('prepareStart')).sort(),
    ['epoch', 'hospital', 'key', 'planId', 'reviewDigest', 'targetId'].sort())
  assert.equal(ui.latest('prepareStart').planId, plan.id)
  assert.equal(ui.latest('prepareStart').reviewDigest, plan.reviewDigest)
  assert.equal(ui.latest('prepareStart').targetId, 'mine')
  assert.equal(ui.count('prepareTargets'), 0)
  assert.equal(ui.count('file'), 0)
  assert.equal(ui.count('recent'), 2)
  assert.match(ui.get('.ib-location').textContent!, /已建档/)
  assert.equal(ui.get('.pr-summary dd').textContent, 'Entry.js')
  assert.doesNotMatch(ui.get('.pr-batch').textContent!, /已打开/)
  assert.equal(ui.latest('prepareGet').archiveId, state.handle.archiveId)
  assert.equal(ui.doc.querySelector('.pr-main'), null)
  assert.equal(ui.doc.querySelector('.case-row.active, .case-row[aria-current=true]')?.textContent?.includes(f.info.title)
    ?? ui.get('.case-row').textContent?.includes(f.info.title), true)
})

test('A22 选择设备必须显式列出并确认，编辑清单立即撤销操作入口', async t => {
  const { f } = await authorised(t)
  const { state, on } = simulated(f)
  on('prepareTargets', () => {
    state.targets = [
      { id: 'closed', label: '离线设备', environment: '合成', namespace: 'NS-A', online: false },
      { id: 'mine', label: '测试设备', environment: '合成', namespace: 'NS-B', online: true },
    ]
    return state
  })
  on('prepareBind', () => {
    state.targetId = 'mine'
    state.targetLabel = '已核实的设备'
    return state
  })
  const ui = await mount(t, f)
  await ui.click('源码定位')
  assert.equal(ui.count('prepareTargets'), 0)
  assert.equal(ui.doc.querySelector('.pr-main'), null)
  await ui.click('查看配对设备')
  assert.equal(ui.count('prepareTargets'), 1)
  assert.equal(ui.field('记住设备').disabled, true)
  ui.fill('配对设备', 'closed')
  assert.equal(ui.field('记住设备').disabled, false)
  assert.match(ui.get('.pr-remote').textContent!, /当前离线/)
  ui.fill('配对设备', 'mine')
  await ui.click('记住设备')
  assert.equal(ui.latest('prepareBind').targetId, 'mine')
  assert.equal(ui.count('prepareStart'), 0)
  const stale = ui.field('建档并取 1 个文件')
  await ui.click('查看清单')
  ui.fill('精确入口', 'Next.js')
  assert.equal(ui.doc.querySelector('.pr-main'), null)
  stale.click()
  await ui.idle()
  assert.equal(ui.count('prepareStart'), 0)
})

test('A23 重开时等待和回执未知只能核实原批，不允许新提交或自动轮询', async t => {
  const { f, plan } = await authorised(t)
  await f.archive()
  const original = batch({ planId: plan.id, state: 'waiting', message: '等待回应', ack: 'waiting',
    task: 'task-demo', canPoll: true, items: [], canRevert: false, ready: false, canOpen: false })
  const { state, on } = simulated(f, { batches: [original], targetId: 'mine' })
  on('prepareResume', () => {
    state.batches = [batch({ ...original, state: 'uncertain', ack: 'unknown', message: '未核实远端回执' })]
    return state
  })
  const ui = await mount(t, f, false)
  assert.equal(ui.count('prepareResume'), 0)
  assert.equal(ui.doc.querySelector('.pr-main'), null)
  await ui.click('只查原任务')
  assert.equal(ui.latest('prepareResume').batch, original.id)
  assert.equal(ui.count('prepareResume'), 1)
  assert.match(ui.get('.pr-batch').textContent!, /结果未知/)
  assert.equal(ui.count('prepareStart'), 0)
  assert.equal(ui.count('prepareTargets'), 0)
  assert.equal(ui.doc.querySelector('.pr-main'), null)
})

test('A23 发送后断线只可显式重读本机记录，收到等待任务前不提供重复发起', async t => {
  const { f, plan } = await authorised(t)
  await f.archive()
  const { state, on } = simulated(f, { targetId: 'mine' })
  on('prepareStart', () => {
    state.batches = [batch({ planId: plan.id, state: 'waiting', message: '正在核实', ack: 'waiting',
      canPoll: true, items: [], ready: false, canRevert: false, canOpen: false })]
    throw Error('模拟断线')
  })
  const ui = await mount(t, f, false)
  await ui.click('源码定位')
  await ui.click('取 1 个文件')
  assert.equal(ui.count('prepareStart'), 1)
  assert.equal(ui.doc.querySelector('.pr-main'), null)
  await ui.click('重新核实本单')
  assert.ok(ui.field('只查原任务'))
  assert.equal(ui.count('prepareStart'), 1)
  assert.equal(ui.count('prepareResume'), 0)
})

test('A24 摘要不列引用，展开文件与操作仍可只补本人勾选项', async t => {
  const { f, plan } = await authorised(t)
  await f.archive()
  const first = batch({ planId: plan.id, ack: 'confirmed', ready: false,
    missing: ['Missing.csp'], discovered: ['Extra.js', 'Further.js'], unresolved: ['调用参数待核实'] })
  const { state, on } = simulated(f, { targetId: 'mine', batches: [first] })
  on('prepareSupplement', () => {
    const next = batch({ id: 'job-2', parent: first.id, planId: plan.id, state: 'waiting',
      message: '等候补件', ack: 'waiting', canPoll: true, canOpen: false, canRevert: false, ready: false, items: [] })
    state.batches = [next, first]
    state.selected = next.id
    return state
  })
  const ui = await mount(t, f, false)
  await ui.click('源码定位')
  assert.doesNotMatch(ui.get('.pr-batch').textContent!, /调用参数待核实|发现新引用|待核对引用/)
  assert.equal((ui.get('.pr-tools') as HTMLDetailsElement).open, false)
  ui.get('.pr-tools > summary').click()
  ui.get('.pr-tools details > summary').click()
  assert.equal(ui.field('确认补取所选文件').disabled, true)
  assert.equal(ui.count('prepareSupplement'), 0)
  await ui.click('补取 Missing.csp')
  await ui.click('补取 Extra.js')
  await ui.click('确认补取所选文件')
  const input = ui.latest('prepareSupplement')
  assert.equal(input.confirmed, true)
  assert.equal(input.batch, 'job-1')
  assert.deepEqual(input.files, ['Missing.csp', 'Extra.js'])
  assert.match(ui.get('.pr-batches').textContent!, /等候补件.*原批次 job-1.*其他批次/s)
  assert.equal(ui.count('prepareStart'), 0)
  assert.equal(ui.doc.querySelector('.pr-main'), null)
})

test('A25 无核对也能跨目录补入，取消和收起不丢选择，先只读预览再明确建档并导入', async t => {
  const f = await deskFixture(t)
  const { state, on, archive } = simulated(f)
  const first = example('First.js', 'a')
  const second = example('Second.csp', 'b')
  const third = example('Third.css', 'c')
  let picks = 0
  on('preparePick', () => {
    if (++picks === 1) { state.local = [first]; state.revision++ }
    else if (picks === 2) { state.local = [first, second, third]; state.revision++ }
    return state
  })
  on('prepareRead', p => {
    const record = state.local.find(item => item.file === p.file)
    return { ...record, start: 1, lines: ['<img src=x onerror="alert(1)">', '中文只读预览'], total: 2 }
  })
  on('prepareImport', async data => {
    state.batches = [batch({ kind: 'local', requested: state.local.map(item => item.file),
      entry: third.file, items: state.local.map(item => ({ ...item, state: 'written' })) })]
    state.selected = 'job-1'
    state.local = []
    return archive(data)
  })
  const ui = await mount(t, f)
  assert.equal(ui.count('preparePick'), 0)
  assert.equal(ui.doc.querySelector('.pr-remote'), null)
  await ui.click('本地补入')
  await ui.click('选择本地文件')
  await ui.click('追加本地文件')
  await ui.click('追加本地文件')
  await ui.click('关闭补入')
  await ui.click('本地补入')
  assert.equal(ui.doc.querySelectorAll('.pr-file').length, 3)
  for (const file of [first, second, third]) {
    await ui.click('只读查看 ' + file.file)
    assert.equal(ui.latest('prepareRead').sha256, file.sha256)
    assert.equal('batch' in ui.latest('prepareRead'), false)
    assert.match(ui.get('.pr-reader').textContent!, /UTF-8 BOM/)
    assert.ok(ui.get('.pr-reader').textContent!.includes(file.origin))
    assert.equal(ui.doc.querySelectorAll('.pr-code .n').length, 2)
    assert.match(ui.get('.pr-reader').textContent!, /<img/)
    assert.equal(ui.doc.querySelector('.pr img'), null)
  }
  assert.equal(ui.count('prepareImport'), 0)
  assert.equal(existsSync(f.baseDir), false)
  ui.fill('导入后打开的文件', 'Third.css')
  await ui.click('建档并导入')
  assert.equal(ui.latest('prepareImport').entry, 'Third.css')
  assert.equal(ui.latest('prepareImport').revision, 2)
  assert.equal(ui.count('prepareTargets') + ui.count('prepareStart') + ui.count('reviewSave'), 0)
  assert.equal(ui.get('.pr-summary dd').textContent, 'Third.css')
  assert.doesNotMatch(ui.get('.pr-batch').textContent!, /已打开|仍需核实/)
  assert.equal(ui.latest('prepareGet').archiveId, state.handle.archiveId)
})

test('A26 编码未知或同名冲突阻止导入，逐个移除携带对应摘要和最新修订号', async t => {
  const f = await deskFixture(t)
  const unknown = { ...example('Opaque.js', 'f', 'unknown'), encoding: '未知' }
  const wanted = example('List.js', 'a')
  const other = example('List.js', 'b')
  const { state, on } = simulated(f, { revision: 7, local: [unknown, wanted, other], conflicts: ['编码未知', '同名不同内容'] })
  on('prepareRemove', input => {
    state.local = state.local.filter(file => file.sha256 !== input.sha256)
    state.conflicts = state.local.length > 1 ? ['同名不同内容'] : []
    state.revision++
    return state
  })
  on('prepareRead', () => ({ ...unknown, start: 1, total: 1, issue: '仅可核对原始字节', lines: ['ff00'] }))
  const ui = await mount(t, f)
  await ui.click('本地补入')
  assert.equal(ui.field('建档并导入').disabled, true)
  await ui.click('只读查看 Opaque.js')
  assert.match(ui.get('.pr-reader').textContent!, /仅可核对原始字节.*ff00/s)
  await ui.click('移除 Opaque.js')
  assert.equal(ui.latest('prepareRemove').revision, 7)
  assert.equal(ui.latest('prepareRemove').sha256, unknown.sha256)
  assert.equal(ui.field('建档并导入').disabled, true)
  ui.doc.querySelectorAll<HTMLElement>('[aria-label="移除 List.js"]')[1].click()
  await ui.idle()
  assert.equal(ui.latest('prepareRemove').sha256, other.sha256)
  assert.equal(ui.latest('prepareRemove').revision, 8)
  assert.equal(ui.field('建档并导入').disabled, false)
  assert.equal(ui.count('prepareImport'), 0)
})

test('旧档仅列项目主入口、主 JS 和主方法，移除引用与缺件长文，保留打开入口', async t => {
  const f = await deskFixture(t)
  f.info.group = f.info.hospital
  await f.archive()
  const current = batch({ kind:'local', ready:false, entry:page, items:[example(page,'a','written')],
    message:'本地副本已打开。仍有缺件或待确认引用，请核对清单。',
    project:{batch:'job-1',entry:page,script:js,method:'web.Queue.List'},
    missing:['Absent.js'], discovered:['web.Helper.cls'], unresolved:Array(80).fill('第 7 行引用') })
  const {state,on} = simulated(f,{batches:[current]})
  on('prepareOpen', () => {
    state.batches = [batch({kind:'local', canOpen:false, canRevert:false, state:'blocked', ready:false})]
    return state
  })
  const ui = await mount(t, f, false)
  assert.equal(ui.get('.origin').textContent!.split(f.info.hospital).length,2)
  assert.deepEqual([...ui.get('.pr-summary').children].map(n => n.textContent),
    ['项目主入口',page,'主 JS',js,'主方法','web.Queue.List'])
  assert.doesNotMatch(ui.get('.pr-batch').textContent!, /已打开|缺件|引用|web.Helper|Absent|仍需核实/)
  assert.equal(ui.doc.querySelector('.pr-batch .pr-attention, .pr-batch .pr-message'),null)
  assert.equal((ui.get('.pr-tools') as HTMLDetailsElement).open,false)
  assert.equal(ui.get('footer .primary').textContent,'打开入口')
  assert.equal(ui.get('footer .secondary').textContent,'打开需求说明')
  await ui.click('打开入口')
  assert.equal(ui.latest('prepareOpen').file,page)
  assert.equal(ui.latest('prepareOpen').batch,current.id)
  assert.equal(ui.count('prepareImport')+ui.count('prepareStart'),0)
  assert.equal(ui.doc.querySelector('footer [aria-label="打开入口"]'),null)
  assert.equal(ui.get('footer .primary').textContent,'继续处理')
})

test('A27 已导入未打开只续办本批，按原始摘要对比后经明确确认才撤回', async t => {
  const f = await deskFixture(t)
  await f.archive()
  const original = batch({ kind: 'local', state: 'imported', canRetry: true, ready: false, message: '工作区尚未打开' })
  const { state, on } = simulated(f, { batches: [original] })
  on('prepareResume', () => {
    state.batches = [batch({ kind: 'local' })]
    return state
  })
  on('prepareRead', () => ({
    ...original.items[0], start: 1, lines: [], total: 1,
    diff: [{ kind: 'remove', text: '旧版', before: 1, after: null }, { kind: 'add', text: '新版', before: null, after: 1 }],
  }))
  on('prepareRevert', () => {
    state.batches = [batch({ kind: 'local', state: 'blocked', canRevert: false, canOpen: false,
      ready: false, message: '已有后续修改，未撤回' })]
    return state
  })
  const ui = await mount(t, f, false)
  assert.equal(ui.count('prepareResume'), 0)
  await ui.click('继续打开入口')
  assert.equal(ui.latest('prepareResume').batch, original.id)
  assert.equal(ui.count('prepareImport') + ui.count('prepareStart'), 0)
  assert.equal(ui.doc.querySelector('.pr-file'), null)
  await ui.expandFiles()
  assert.equal(ui.doc.querySelectorAll('.pr-file').length, 1)
  assert.equal(ui.count('prepareRead'), 0)
  await ui.click('查看差异 Entry.js')
  assert.equal(ui.latest('prepareRead').mode, 'diff')
  assert.equal(ui.latest('prepareRead').batch, original.id)
  assert.equal(ui.latest('prepareRead').sha256, original.items[0].sha256)
  assert.equal(ui.get('.pr-code .remove code').textContent, '旧版')
  assert.equal(ui.get('.pr-code .add code').textContent, '新版')
  const viewer = ui.get('.pr-code')
  ui.get('.pr-batch [data-prepare-section="files"] > summary').click()
  await ui.expandFiles()
  assert.equal(ui.get('.pr-code'), viewer)
  assert.equal(ui.count('prepareRead'), 1)
  assert.equal(ui.field('确认撤回本批').disabled, true)
  assert.equal(ui.count('prepareRevert'), 0)
  ui.toggle('确认仅撤回本批未修改的文件，保留后续修改')
  await ui.click('确认撤回本批')
  assert.equal(ui.latest('prepareRevert').confirmed, true)
  assert.equal(ui.latest('prepareRevert').batch, original.id)
  assert.match(ui.get('.pr-batch').textContent!, /已有后续修改，未撤回/)
  assert.equal(ui.doc.querySelector('[aria-label="确认撤回本批"]'), null)
})

test('A24 离线保留档案，继续取码需当前已确认范围，改动后移除旧按钮', async t => {
  const { f, plan } = await authorised(t)
  await f.archive()
  const job = batch({ planId: plan.id, state: 'offline', items: [], canOpen: false, canRevert: false,
    canRetry: true, ready: false, message: '设备离线，已保留档案。' })
  simulated(f, { batches: [job], targetId: 'mine' })
  const ui = await mount(t, f, false)
  await ui.click('源码定位')
  assert.match(ui.get('.pr-batch').textContent!, /设备离线/)
  assert.equal(ui.count('prepareResume'), 0)
  const stale = ui.field('继续取 1 个文件')
  await ui.click('查看清单')
  ui.fill('精确入口', 'Changed.js')
  await ui.idle()
  assert.equal(ui.doc.querySelector('[aria-label="继续取 1 个文件"]'), null)
  stale.click()
  assert.equal(ui.count('prepareResume'), 0)
})

test('A25/A27 打包界面经真实 Worker 选源、建档、核对副本并撤回，模拟宿主拒绝打开不重复导入', async t => {
  const f = await deskFixture(t)
  const path = join(f.parent, 'Entry.js')
  const source = '\uFEFF// 合成样本\r\nconst probe = 42;\r\n'
  await writeFile(path, source)
  f.source.paths = [path]
  const ui = await mount(t, f)
  const current = async () => f.call<PreparationView>('prepareGet', ui.latest('prepareGet'))
  await ui.click('本地补入')
  await ui.click('选择本地文件')
  assert.equal(ui.count('prepareRead'), 0)
  await ui.click('只读查看 Entry.js')
  assert.match(ui.get('.pr-code').textContent!, /probe = 42/)
  assert.equal(existsSync(f.baseDir), false)
  await ui.click('建档并导入')
  assert.equal(ui.count('prepareImport'), 1)
  assert.equal(ui.count('prepareStart'), 0)
  assert.ok(ui.get('.ib-location'))
  const view = await current()
  const job = view.batches[0]
  assert.equal(job.state, 'imported', job.message)
  assert.equal(job.ready, false)
  assert.equal(job.items[0].encoding, 'UTF-8 BOM')
  assert.match(ui.get('.pr-batch').textContent!, /尚未打开/)
  await ui.expandFiles()
  await ui.click('查看差异 Entry.js')
  assert.match(ui.get('.pr-reader').textContent!, /字节相同/)
  assert.equal(ui.latest('prepareRead').batch, job.id)
  await ui.click('继续打开入口')
  assert.equal(ui.count('prepareResume'), 1)
  assert.equal(ui.count('prepareImport'), 1)
  assert.equal((await current()).batches[0].state, 'imported')
  ui.toggle('确认仅撤回本批未修改的文件，保留后续修改')
  await ui.click('确认撤回本批')
  assert.equal((await current()).batches[0].state, 'reverted')
  assert.match(ui.get('.pr-batch').textContent!, /已撤回/)
  assert.equal(readFileSync(path, 'utf8'), source)
})

test('A21 模拟设备经打包界面一次开始，真实 Worker 与 Python 引擎读取清单并打开对应临时副本', async t => {
  const rig = await setupRig(t)
  const permission = await rig.authorize()
  const ui = await mount(t, rig.f)
  await ui.click('源码定位')
  assert.equal(rig.state.puts.length, 0)
  assert.equal(ui.count('prepareTargets'), 0)
  const start = ui.field('建档并取 1 个文件')
  start.click()
  start.click()
  await ui.idle()
  assert.deepEqual(rig.state.puts, [[js]])
  assert.deepEqual(rig.state.opens, ['frontend/' + js])
  assert.equal(ui.count('prepareStart'), 1)
  assert.equal(ui.latest('prepareStart').planId, permission.plan.id)
  assert.deepEqual([...ui.doc.querySelectorAll('.pr-summary dd')].map(n => n.textContent), [js,js,'—'])
  assert.equal(ui.doc.querySelector('.pr-main'), null)
  assert.ok(ui.latest('prepareGet').archiveId)
  assert.equal(ui.count('prepareImport') + ui.count('prepareSupplement'), 0)
})

test('普通需求只查本组源码，勾选推荐和缺失类后带回，逐个粘贴、预览并离线导入', async t => {
  const f = await deskFixture(t)
  await attach(f)
  const folder = join(f.parent, 'example/src/frontend/one')
  await writeFile(join(folder, js), [
    'serverCall("web.Queue","List")', 'serverCall("web.Queue","Save")',
    'serverCall("web.Hidden","First")', 'serverCall("web.Hidden","Second")',
  ].join('\n'))
  await importRows(f.call, 'source')
  const ui = await mount(t, f)
  await ui.click('用本单检索源码目录')
  assert.equal(ui.field('医院与版本').value, '')
  assert.equal(ui.doc.querySelector('[aria-label="回到本单核对"]'), null)
  assert.equal(ui.get('.dx-detail h2').textContent, 'Queue.csp')
  assert.equal(ui.get('.dx-local').querySelectorAll('input:checked').length, 1)
  await ui.click('只选入口和推荐')
  assert.equal(ui.get('.dx-local').querySelectorAll('input:checked').length, 3)
  assert.equal(ui.doc.querySelectorAll('[aria-label="加入待补 web.Hidden.cls"]').length, 1)
  assert.equal(ui.field('加入待补 web.Hidden.cls').checked, false)
  await ui.click('加入待补 web.Hidden.cls')
  await ui.click('带回本单粘贴')
  assert.equal(ui.doc.querySelector('.dx'), null)
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, js, cls, 'web.Hidden.cls'])
  assert.equal(ui.field('源码文件名').value, page)
  assert.equal(ui.doc.activeElement, ui.field('源码内容'))
  assert.equal(ui.count('preparePaste'), 0)
  assert.equal(ui.count('prepareImport'), 0)
  const first = '  <title>会诊统计</title>\n<script src="Queue.js"></script>\n'
  ui.fill('源码内容', first)
  ui.fill('待补文件', js)
  const second = '// 中文\nconst total = 1;\nserverCall("web.Queue","List")\n'
  ui.fill('源码内容', second)
  ui.fill('待补文件', page)
  assert.equal(ui.field('源码内容').value, first)
  await ui.click('加入源码清单')
  assert.equal(ui.latest('preparePaste').text, first)
  assert.equal(ui.field('源码文件名').value, js)
  assert.equal(ui.field('源码内容').value, second)
  await ui.click('建档并导入')
  assert.equal(ui.count('prepareImport'), 0)
  assert.match(ui.get('.pr-alerts').textContent!, /未加入清单/)
  assert.equal(ui.field('源码内容').value, second)
  await ui.click('加入源码清单')
  assert.equal(ui.field('源码文件名').value, cls)
  const bad = 'Class web.Other\n{}'
  ui.fill('源码内容', bad)
  await ui.click('加入源码清单')
  assert.match(ui.get('.pr-alerts').textContent!, /声明不一致/)
  assert.equal(ui.field('源码内容').value, bad)
  ui.fill('源码内容', 'Class web.Queue Extends %RegisteredObject\n{\n}\n')
  await ui.click('加入源码清单')
  assert.equal(ui.field('源码文件名').value, 'web.Hidden.cls')
  await ui.click('移出待补')
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, js, cls])
  assert.equal(ui.get('.pr-files').querySelectorAll('.pr-file').length, 3)
  await ui.click('只读查看 ' + page)
  assert.match(ui.get('.pr-reader').textContent!, /手工粘贴.*会诊统计/s)
  assert.equal(ui.doc.querySelector('.pr-reader script'), null)
  assert.equal(existsSync(f.baseDir), false)
  await ui.click('建档并导入')
  assert.ok(ui.get('.ib-location'))
  const view = await f.call<PreparationView>('prepareGet', ui.latest('prepareGet'))
  assert.deepEqual(view.candidates, [])
  assert.deepEqual(view.batches[0].requested, [page, js, cls])
  assert.deepEqual(view.batches[0].project, {batch:view.batches[0].id,entry:page,script:js,method:'web.Queue.List'})
  assert.deepEqual([...ui.doc.querySelectorAll('.pr-summary dd')].map(n => n.textContent), [page,js,'web.Queue.List'])
  assert.equal(readFileSync(join(view.root!, 'frontend', page), 'utf8'), first)
  assert.equal(readFileSync(join(view.root!, 'frontend', js), 'utf8'), second)
  assert.equal(ui.count('prepareStart') + ui.count('prepareTargets') + ui.count('reviewSave') + ui.count('locateFreeze'), 0)
})

test('无目录也可直接粘贴完整类，空白和过大内容不发送，打开目录和选文件不丢草稿', async t => {
  const f = await deskFixture(t)
  const ui = await mount(t, f)
  await ui.click('粘贴代码')
  ui.fill('源码内容', '    ')
  await ui.click('加入源码清单')
  assert.match(ui.get('.pr-paste').textContent!, /先粘贴/)
  ui.fill('源码内容', '测'.repeat(Math.ceil(16 * 1024 * 1024 / 3)))
  await ui.click('加入源码清单')
  assert.match(ui.get('.pr-paste').textContent!, /过大/)
  assert.equal(ui.count('preparePaste'), 0)
  assert.equal(ui.count('preparePasteBegin'), 0)
  const code = 'Class web.Pasted Extends %RegisteredObject\n{\n}\n'
  ui.fill('源码内容', code)
  await ui.click('用本单检索源码目录')
  await ui.click('返回需求')
  await ui.click('选择本地文件')
  await ui.click('关闭补入')
  await ui.click('粘贴代码')
  assert.equal(ui.field('源码内容').value, code)
  await ui.click('加入源码清单')
  assert.equal(ui.field('源码内容').value, '')
  assert.equal(ui.count('preparePaste'), 1)
  await ui.click('只读查看 web.Pasted.cls')
  assert.match(ui.get('.pr-reader').textContent!, /Class web.Pasted/)
  assert.equal(ui.count('prepareStart') + ui.count('prepareImport'), 0)
})

test('64 KiB 消息限制下整页粘贴超过 1 MiB 的 init.csp，建档保留完整原件和工作副本', async t => {
  const f = await deskFixture(t)
  const ui = await mount(t, f)
  const source = '<html>\n' + '<div title="中文🙂">\\</div>\n'.repeat(46000) + '</html>\n'
  const bytes = Buffer.from(source)
  const sha = createHash('sha256').update(bytes).digest('hex')
  assert.ok(bytes.length > 1024 * 1024)
  await ui.click('粘贴代码')
  ui.fill('源码文件名', 'init.csp')
  ui.fill('源码内容', source)
  await ui.click('加入源码清单')
  assert.equal(ui.get('.pr-alerts').textContent, '')
  assert.equal(ui.count('preparePasteBegin'), 1)
  assert.ok(ui.count('preparePastePart') > 1)
  assert.equal(ui.count('preparePaste'), 1)
  assert.equal(ui.latest('preparePaste').text, undefined)
  assert.equal(ui.field('源码内容').value, '')
  assert.match(ui.get('.pr-files').textContent!, new RegExp(sha))
  assert.equal(existsSync(f.baseDir), false)
  await ui.click('只读查看 init.csp')
  assert.match(ui.get('.pr-reader').textContent!, /中文🙂/)
  await ui.click('建档并导入')
  const view = await f.call<PreparationView>('prepareGet', ui.latest('prepareGet'))
  const batch = view.batches[0]
  assert.equal(batch.items[0].bytes, bytes.length)
  assert.equal(batch.items[0].sha256, sha)
  for (const file of ['frontend/csp/init.csp', '.source-intake/batches/' + batch.batchId + '/originals/0001_0001.bin'])
    assert.equal(createHash('sha256').update(readFileSync(join(view.root!, file))).digest('hex'), sha)
})

test('长粘贴中途失败会清理分段、保留草稿，再次点击只加入一个文件', async t => {
  const f = await deskFixture(t)
  const part = f.session.actions.preparePastePart
  let attempts = 0
  f.session.actions.preparePastePart = async p => {
    if (++attempts === 2) throw Error('message too large')
    return part(p)
  }
  const ui = await mount(t, f)
  const source = '测'.repeat(25000)
  await ui.click('粘贴代码')
  ui.fill('源码文件名', 'init.csp')
  ui.fill('源码内容', source)
  await ui.click('加入源码清单')
  assert.match(ui.get('.pr-alerts').textContent!, /草稿已保留/)
  assert.equal(ui.field('源码内容').value, source)
  assert.equal(ui.count('preparePasteCancel'), 1)
  assert.equal(ui.count('preparePaste'), 0)
  assert.equal(ui.count('prepareImport'), 0)
  const win = ui.doc.defaultView!
  const settings = f.session.actions.settings
  f.session.actions.settings = async () => { throw Error('too many panel requests') }
  win.dispatchEvent(new win.Event('focus'))
  await ui.idle()
  f.session.actions.settings = settings
  assert.equal(ui.field('源码内容').value, source)
  await ui.click('加入源码清单')
  assert.equal(ui.count('preparePaste'), 1)
  assert.equal(ui.get('.pr-files').querySelectorAll('.pr-file').length, 1)
  assert.equal(ui.field('源码内容').value, '')
})

test('单个 16 MiB 文件可完整加入，遇到宿主限流只重试被拒的一段', async t => {
  const f = await deskFixture(t)
  const part = f.session.actions.preparePastePart
  let throttled = false
  f.session.actions.preparePastePart = async p => {
    if (!throttled && p.offset) {
      throttled = true
      throw Error('too many panel requests')
    }
    return part(p)
  }
  const ui = await mount(t, f)
  const win = ui.doc.defaultView!
  const schedule = win.setTimeout.bind(win)
  const waits: number[] = []
  t.mock.method(win, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms < 5000) return schedule(fn, ms, ...args)
    waits.push(ms)
    queueMicrotask(fn)
    return 1
  })
  const source = 'a'.repeat(16 * 1024 * 1024 - 3) + '尾'
  await ui.click('粘贴代码')
  ui.fill('源码文件名', 'init.csp')
  ui.fill('源码内容', source)
  await ui.click('加入源码清单')
  assert.equal(ui.get('.pr-alerts').textContent, '')
  assert.ok(waits.includes(10100))
  assert.ok(waits.length > 1)
  assert.equal(ui.count('preparePasteBegin'), 1)
  assert.equal(ui.count('preparePaste'), 1)
  assert.match(ui.get('.pr-files').textContent!, new RegExp(createHash('sha256').update(source).digest('hex')))
  ui.fill('源码文件名', 'extra.js')
  ui.fill('源码内容', 'x')
  await ui.click('加入源码清单')
  assert.match(ui.get('.pr-alerts').textContent!, /16 MiB/)
  assert.equal(ui.field('源码内容').value, 'x')
  assert.equal(ui.get('.pr-files').querySelectorAll('.pr-file').length, 1)
})

test('已核对首轮清单可直接粘贴，无需设备', async t => {
  const { f, plan } = await authorised(t)
  const ui = await mount(t, f)
  await ui.click('源码定位')
  await ui.click('按清单粘贴代码')
  assert.deepEqual(ui.latest('prepareCandidates').files, plan.files)
  assert.equal(ui.field('源码文件名').value, plan.files[0])
  assert.equal(ui.count('prepareTargets') + ui.count('prepareStart'), 0)
})

test('手动搜 CSP 后可跨关键词补选脚本、移除误选，带回原单时保留已有待补和草稿', async t => {
  const f = await deskFixture(t)
  await attach(f)
  const folder = join(f.parent, 'example/src/frontend/one')
  const signIn = 'csp/med/SignIn.csp'
  const script = 'csp/med/SignIn.js'
  await writeFile(join(folder, signIn), '<title>会诊签到核对</title>')
  await writeFile(join(folder, script), 'const caption = "会诊签到核对"')
  await importRows(f.call, 'source')
  const ui = await mount(t, f)
  const query = '检索菜单、页面和文件'
  async function search(term: string) {
    ui.fill(query, term)
    ui.field('查询', ui.get('.dx')).click()
    await ui.idle()
  }
  await ui.click('用本单检索源码目录')
  const original = ui.field(query).value
  assert.ok(original.includes(f.info.title))
  await ui.click('带回本单粘贴')
  const draft = '<title>原页面未提交草稿</title>'
  ui.fill('源码内容', draft)
  await ui.click('用本单检索源码目录')
  await ui.click('手动搜 CSP')
  assert.equal(ui.field('检索范围').value, 'pages')
  assert.equal(ui.field(query).value, '')
  assert.equal(ui.doc.activeElement, ui.field(query))
  await search('会诊签到核对')
  assert.equal(ui.doc.querySelectorAll('.dx-row').length, 1)
  assert.equal(ui.field(signIn).checked, false)
  await ui.click('恢复本单推荐')
  assert.equal(ui.field('检索范围').value, 'recommended')
  assert.equal(ui.field(query).value, original)
  assert.equal(ui.latest('directorySearch').term, original)
  await ui.click('手动搜 CSP')
  await search('SignIn.csp')
  await ui.click(signIn)
  await search('Queue.csp')
  assert.equal(ui.field(page).checked, false)
  await ui.click(js)
  await search(signIn)
  assert.equal(ui.field(signIn).checked, true)
  await ui.click('查看已选文件')
  await ui.click('移除 ' + js)
  await ui.click('搜全部源码')
  assert.equal(ui.field('检索范围').value, 'source')
  await search('SignIn.js')
  assert.equal(ui.field(script).checked, false)
  await ui.click(script)
  await ui.click('带回本单粘贴')
  assert.equal(ui.doc.querySelector('.dx'), null)
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, signIn, script])
  assert.equal(ui.latest('prepareCandidates').key, ui.latest('prepareGet').key)
  assert.equal(ui.doc.activeElement, ui.field('源码内容'))
  ui.fill('待补文件', page)
  assert.equal(ui.field('源码内容').value, draft)
  assert.equal(ui.count('preparePaste') + ui.count('prepareImport') + ui.count('preparePull') +
    ui.count('preparePullTargets') + ui.count('prepareTargets') + ui.count('prepareStart'), 0)
})

test('补查本地目录沿用检索词，返回原目录后可一并带回新增页面和脚本，原索引保持不变', async t => {
  const f = await deskFixture(t)
  await attach(f)
  await importRows(f.call, 'source')
  const folder = join(f.parent, 'example/src/frontend/one')
  const extra = 'csp/med/ExtraSignIn.csp'
  const script = 'csp/med/ExtraSignIn.js'
  await writeFile(join(folder, extra), '<title>临时签到页</title>\n<script src="ExtraSignIn.js"></script>')
  await writeFile(join(folder, script), 'function confirmSignIn() {}')
  const ui = await mount(t, f)
  const query = '检索菜单、页面和文件'
  const term = 'ExtraSignIn'
  await ui.click('用本单检索源码目录')
  await ui.click('只选入口')
  assert.equal(ui.field(page).checked, true)
  await ui.click('手动搜 CSP')
  ui.fill(query, term)
  ui.field('查询', ui.get('.dx')).click()
  await ui.idle()
  assert.equal(ui.doc.querySelector('.dx-row'), null)
  await ui.click('补查本地目录')
  assert.equal(ui.latest('directoryPick').kind, 'source')
  assert.equal(ui.field(query).value, term)
  assert.equal(ui.latest('directorySearch').term, term)
  assert.equal(ui.field('检索范围').value, 'pages')
  assert.equal(ui.doc.querySelectorAll('.dx-row').length, 1)
  assert.equal(ui.doc.querySelector('[aria-label="保存标注"]'), null)
  assert.equal(ui.doc.querySelector('[aria-label="回到本单核对"]'), null)
  await ui.click(extra)
  await ui.click(script)
  await ui.click('返回原目录')
  assert.equal(ui.field(query).value, term)
  assert.equal(ui.latest('directorySearch').term, term)
  assert.equal(ui.doc.querySelector('.dx-row'), null)
  assert.ok(ui.get('.dx-empty'))
  await ui.click('带回本单粘贴')
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, extra, script])
  assert.equal(ui.count('directoryApply') + ui.count('directoryNote') + ui.count('preparePull') +
    ui.count('preparePullTargets') + ui.count('prepareTargets') + ui.count('prepareStart'), 0)
})

test('缺医院时跨搜索保留输入，零命中可手填未收录文件，去重后只带回明确选择', async t => {
  const f = await deskFixture(t)
  f.info.hospital = ''
  await attach(f)
  await importRows(f.call, 'source')
  const ui = await mount(t, f)
  await ui.click('用本单检索源码目录')
  await ui.click('手动搜 CSP')
  ui.fill('本单归属医院', fakeSite.hospital)
  await ui.click(page)
  const missing = 'csp/med/UnlistedStation.csp'
  ui.fill('检索菜单、页面和文件', missing)
  ui.field('查询', ui.get('.dx')).click()
  await ui.idle()
  assert.equal(ui.doc.querySelector('.dx-row'), null)
  assert.equal(ui.field('本单归属医院').value, fakeSite.hospital)
  await ui.click('手填文件名')
  ui.fill('待补文件名', page.toUpperCase())
  await ui.click('加入已选')
  ui.fill('待补文件名', missing)
  await ui.click('加入已选')
  assert.equal(ui.count('prepareCandidates'), 0)
  await ui.click('带回本单粘贴')
  assert.equal(ui.field('归属医院').value, fakeSite.hospital)
  assert.equal(ui.latest('prepareCandidates').hospital, fakeSite.hospital)
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, missing])
  assert.equal(ui.count('file') + ui.count('preparePull') + ui.count('preparePullTargets') +
    ui.count('prepareTargets') + ui.count('prepareStart'), 0)
})

test('手动搜 CSP 在列表直接跨页勾选，只保留主动选择，手填错误和超限可原地修正', async t => {
  const f = await deskFixture(t)
  await attach(f)
  const names = Array.from({length: 41}, (_, i) => 'csp/med/Station' + String(i).padStart(2, '0') + '.csp')
  for (const name of names)
    await writeFile(join(f.parent, 'example/src/frontend/one', name), '<title>签到</title>')
  await importRows(f.call, 'source')
  const ui = await mount(t, f)
  await ui.click('用本单检索源码目录')
  await ui.click('手动搜 CSP')
  ui.fill('检索菜单、页面和文件', 'Station')
  ui.field('查询', ui.get('.dx')).click()
  await ui.idle()
  for (let i = 0; i < names.length; i++) {
    if (i && i % 20 === 0) {
      ui.field('下一页', ui.get('.dx')).click()
      await ui.idle()
    }
    const box = ui.field('选择 ' + names[i])
    assert.equal(box.checked, false)
    box.click()
    if (!(i % 20)) assert.equal(ui.field(names[i]).checked, true)
  }
  assert.equal(ui.field('带回本单粘贴').disabled, true)
  assert.match(ui.get('.dx-selection').textContent!, /最多带回 40/)
  await ui.click('手填文件名')
  await ui.click('移除 ' + names[0])
  assert.equal(ui.field('带回本单粘贴').disabled, false)
  ui.fill('待补文件名', '../unsafe.csp')
  await ui.click('加入已选')
  assert.match(ui.get('.dx-selection').textContent!, /有效的相对文件名/)
  await ui.click('带回本单粘贴')
  assert.equal(ui.count('prepareCandidates'), 0)
  ui.fill('待补文件名', '')
  await ui.click('带回本单粘贴')
  assert.deepEqual(ui.latest('prepareCandidates').files, names.slice(1))
})

test('手动检索已勾选文件后切换到别院，不能手填或带回该单', async t => {
  const f = await deskFixture(t)
  await attach(f)
  await importRows(f.call, 'source')
  await importRows(f.call, 'menu', { ...fakeSite, hospital: '另一家医院' })
  const ui = await mount(t, f)
  await ui.click('用本单检索源码目录')
  await ui.click('手动搜 CSP')
  await ui.click(page)
  ui.fill('医院与版本', '0')
  await ui.idle()
  assert.equal(ui.doc.querySelector('[aria-label="带回本单粘贴"]'), null)
  assert.equal(ui.doc.querySelector('[aria-label="手填文件名"]'), null)
  assert.equal(ui.count('prepareCandidates'), 0)
})

test('其他医院不能带回，本单重开可继续待补，已入清单不重复提示', async t => {
  const f = await deskFixture(t)
  await attach(f)
  await importRows(f.call, 'source')
  await importRows(f.call, 'menu', { ...fakeSite, hospital: '其他测试医院' })
  const ui = await mount(t, f)
  await ui.click('用本单检索源码目录')
  ui.fill('医院与版本', '0')
  await ui.idle()
  assert.equal(ui.doc.querySelector('[aria-label="带回本单粘贴"]'), null)
  ui.fill('医院与版本', '')
  await ui.idle()
  await ui.click('只选入口和推荐')
  await ui.click('带回本单粘贴')
  ui.fill('源码内容', '<title>页面</title>')
  await ui.click('加入源码清单')
  await ui.click('用本单检索源码目录')
  await ui.click('带回本单粘贴')
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, js, cls])
  const again = await mount(t, f)
  assert.match(again.get('.pr-top').textContent!, /待补 2 个.*已选 1 个/)
  await again.click('粘贴代码')
  assert.equal(again.field('源码文件名').value, js)
  const old = ui.field('加入源码清单')
  await ui.click('返回列表')
  old.click()
  await ui.idle()
  assert.equal(ui.count('preparePaste'), 1)
})

test('BOS 只有发起组时可在目录确认本单医院，保留选中的入口和脚本', async t => {
  const f = await deskFixture(t)
  f.info.hospital = ''
  await attach(f)
  await importRows(f.call, 'source')
  const ui = await mount(t, f)
  await ui.click('用本单检索源码目录')
  await ui.click('只选入口和直接引用')
  await ui.click('带回本单粘贴')
  assert.equal(ui.count('prepareCandidates'), 0)
  assert.equal(ui.doc.activeElement, ui.field('本单归属医院'))
  ui.fill('本单归属医院', '测试医院')
  await ui.click('带回本单粘贴')
  assert.equal(ui.doc.querySelector('.dx'), null)
  assert.equal(ui.field('归属医院').value, '测试医院')
  assert.deepEqual(ui.latest('prepareCandidates').files, [page, js])
  assert.equal(ui.latest('prepareCandidates').hospital, '测试医院')
  assert.equal(ui.field('源码文件名').value, page)
  assert.equal(ui.count('file') + ui.count('prepareTargets') + ui.count('prepareStart'), 0)
})

test('最近处理的已建档单据从三个待补文件拉取，原路径只读预览后才按本单导入', async t => {
  const rig = await setupRig(t)
  const relay = await relayFixture(t)
  Object.assign(relay.a.route, { standardName: rig.menu.hospital, campus: rig.menu.campus, policySha256: pairedPolicy })
  const names = [page, js, cls]
  const requested = ['imedical/web/' + page, 'imedical/web/' + js, cls]
  relay.faults.onPut = async task => {
    assert.deepEqual(task.request.patterns, requested)
    relay.seal(task.status.taskId, { files: requested.map((name,i) => wireSource(name, Buffer.from(rig.source.get(names[i])!))) })
  }
  rig.deps.pullReader = createPullReader({ configDir: relay.configDir, fetchImpl: relay.fetchImpl, waitMs: 0 })
  const h = await rig.f.archive()
  const draft = await rig.prep(h, 'prepareCandidates', { files: names, revision: 0 })
  const ui = await mount(t, rig.f, false)
  assert.equal(ui.count('preparePullTargets'), 0)
  await ui.click('粘贴代码')
  assert.equal(ui.field('源码文件名').value, page)
  await ui.click('医院拉取')
  const option = ui.get('select[aria-label="已绑定医院"] option:not([disabled]):not([value=""])') as HTMLOptionElement
  ui.fill('已绑定医院', option.value)
  ui.toggle('拉取全部待补（3 个）')
  await ui.click('拉取源码')
  assert.deepEqual(relay.events, ['PUT', 'GET result', 'ACK'])
  assert.equal(rig.state.opens.length, 0)
  assert.equal(ui.count('prepareImport'), 0)
  const path = join(draft.root!, 'frontend', page)
  assert.equal(existsSync(path), false)
  await ui.click('只读查看 ' + page)
  assert.match(ui.get('.pr-reader').textContent!, /列表显示检查提示/)
  await ui.click('导入本地文件')
  assert.deepEqual(rig.state.opens, ['frontend/' + page])
  assert.equal(readFileSync(path,'utf8'), rig.source.get(page))
  assert.deepEqual((await rig.prep(h)).candidates, [])
  assert.equal(ui.count('prepareStart') + ui.count('file'), 0)
})

test('已建档需求可以跨院拉取，保留原医院归属和项目绑定', async t => {
  const rig = await setupRig(t)
  const relay = await relayFixture(t)
  const owner = '示例甲医院', source = '示例乙医院'
  Object.assign(rig.f.info, { hospital: owner, number: '2102' })
  Object.assign(relay.b.route, { standardName: source, policySha256: pairedPolicy })
  rig.deps.pullReader = createPullReader({ configDir: relay.configDir, fetchImpl: relay.fetchImpl, waitMs: 0 })
  const handle = await rig.f.archive(await rig.f.select())
  const draft = await rig.prep(handle, 'prepareCandidates', { files: [page], revision: 0 })
  await relay.bindRow(draft.root!, relay.a.routeId)
  const before = await relay.bindings()
  relay.faults.onPut = async task => {
    assert.equal(task.pair, relay.b)
    assert.deepEqual(task.request.patterns, ['imedical/web/' + page])
    assert.ok(!JSON.stringify(task.request).includes(owner))
    relay.seal(task.status.taskId, { files: [wireSource(task.request.patterns[0], Buffer.from('<title>模拟页面</title>'))] })
  }
  const ui = await mount(t, rig.f, false)
  await ui.click('医院拉取')
  assert.equal(ui.field('已绑定医院').value, '')
  assert.equal(ui.field('拉取源码').disabled, true)
  const option = ui.get('select[aria-label="已绑定医院"] option:not([disabled]):not([value=""])') as HTMLOptionElement
  assert.ok(option.textContent!.includes(source))
  ui.fill('已绑定医院', option.value)
  assert.match(ui.get('.pr-pull').textContent!, /需求归属「示例甲医院」.*源码取自「示例乙医院/)
  assert.equal(ui.field('拉取源码').disabled, false)
  await ui.click('拉取源码')
  assert.deepEqual(relay.events, ['PUT','GET result','ACK'])
  await ui.click('只读查看 ' + page)
  assert.ok(ui.get('.pr-reader').textContent!.includes(source))
  await ui.click('导入本地文件')
  const saved = await rig.prep(handle)
  assert.equal(saved.handle.hospital, owner)
  assert.equal(saved.root, draft.root)
  assert.ok(saved.root!.includes(owner))
  assert.equal(saved.batches[0].state, 'opened')
  assert.ok(saved.batches[0].items[0].origin.includes(source))
  assert.equal(readFileSync(join(saved.root!,'frontend',page),'utf8'), '<title>模拟页面</title>')
  assert.deepEqual(await relay.bindings(), before)
  assert.equal(ui.count('prepareBind') + ui.count('prepareStart'), 0)
})

const pullDevices = [
  { id: 'another', label: '其他医院', matches: false, online: true },
  { id: 'down', label: '测试医院 · 离线设备', matches: true, online: false },
  { id: 'mine', label: '测试医院 · 测试 · NS · 设备 A', matches: true, online: true },
]

test('医院拉取按需刷新并核对目标，沿用待补文件并预览实际路径，拉取全部只进清单，保留手工草稿', async t => {
  const f = await deskFixture(t)
  const names = ['csp/Queue.csp', 'Queue.js', 'web.Queue.cls']
  const { state, on } = simulated(f, { candidates: names, revision: 7 })
  on('preparePullTargets', () => ({ ...state, pullTargets: pullDevices }))
  on('preparePull', () => {
    state.local = names.map((name, i) => example(name, String(i + 1)))
    state.revision++
    return { ...state, message: '已加入 3 个文件。' }
  })
  const ui = await mount(t, f)
  await ui.click('粘贴代码')
  ui.fill('待补文件', names[1])
  ui.fill('源码内容', 'const draft = 42')
  assert.equal(ui.count('preparePullTargets'), 0)
  await ui.click('医院拉取')
  assert.equal(ui.count('preparePullTargets'), 1)
  assert.equal(ui.field('拉取待补文件').value, names[1])
  assert.equal(ui.field('已绑定医院').value, '')
  assert.equal(ui.field('拉取源码').disabled, true)
  for (const id of ['another', 'down']) {
    assert.equal(ui.field('已绑定医院').querySelector<HTMLOptionElement>('option[value="' + id + '"]')?.disabled, id === 'down')
    ui.fill('已绑定医院', id)
    assert.equal(ui.field('拉取源码').disabled, id === 'down')
  }
  ui.fill('已绑定医院', 'mine')
  assert.equal(ui.field('拉取源码').disabled, false)
  assert.deepEqual([...ui.doc.querySelectorAll('.pr-pull-paths code')].map(n => n.textContent), ['imedical/web/scripts/dhcnewpro/dhcemc/Queue.js'])
  ui.toggle('拉取全部待补（3 个）')
  ui.fill('Web 前缀', 'other/web')
  await ui.click('刷新医院')
  assert.equal(ui.count('preparePullTargets'), 2)
  assert.equal(ui.field('已绑定医院').value, 'mine')
  assert.deepEqual([...ui.doc.querySelectorAll('.pr-pull-paths code')].map(n => n.textContent),
    ['other/web/csp/Queue.csp', 'other/web/scripts/dhcnewpro/dhcemc/Queue.js', 'web.Queue.cls'])
  const start = ui.field('拉取源码')
  start.click()
  start.click()
  await ui.idle()
  assert.equal(ui.count('preparePull'), 1)
  assert.deepEqual(ui.latest('preparePull'), { ...state.handle, targetId: 'mine', prefix: 'other/web', files: names, revision: 7 })
  assert.match(ui.get('.pr').textContent!, /已加入 3 个文件/)
  assert.equal(ui.doc.querySelectorAll('.pr-files .pr-file').length, 3)
  assert.ok(ui.field('只读查看 ' + names[0]))
  assert.equal(ui.count('prepareImport') + ui.count('prepareStart') + ui.count('prepareTargets') + ui.count('file'), 0)
  await ui.click('建档并导入')
  assert.equal(ui.count('prepareImport'), 0)
  assert.equal(ui.field('源码内容').value, 'const draft = 42')
})

test('自填名称可从粘贴带入，前缀与范围在发起前校验，断线只重查本单和原任务', async t => {
  const f = await deskFixture(t)
  const { state, on } = simulated(f)
  on('preparePullTargets', () => ({ ...state, pullTargets: pullDevices }))
  on('preparePull', () => {
    state.pullPending = { label: pullDevices[2].label, files: ['web.Example.cls'], task: 'original' }
    state.revision++
    throw Error('模拟网络断线')
  })
  on('preparePullResume', () => {
    state.local = [example('web.Example.cls', 'e')]
    delete state.pullPending
    state.revision++
    return state
  })
  const ui = await mount(t, f)
  await ui.click('粘贴代码')
  ui.fill('源码文件名', 'Custom.csp')
  await ui.click('医院拉取')
  assert.equal(ui.field('拉取文件名').value, 'Custom.csp')
  ui.fill('已绑定医院', 'mine')
  assert.equal(ui.get('.pr-pull-paths code').textContent, 'imedical/web/csp/Custom.csp')
  ui.fill('Web 前缀', '../invalid')
  assert.equal(ui.field('拉取源码').disabled, true)
  ui.fill('Web 前缀', 'imedical/web')
  ui.fill('拉取文件名', '../bad.js')
  assert.equal(ui.field('拉取源码').disabled, true)
  ui.fill('拉取文件名', 'web.Example.cls')
  assert.equal(ui.get('.pr-pull-paths code').textContent, 'web.Example.cls')
  await ui.click('拉取源码')
  assert.deepEqual(ui.latest('preparePull').files, ['web.Example.cls'])
  assert.equal(ui.doc.querySelector('[aria-label="拉取源码"]'), null)
  await ui.click('重新核实本单')
  assert.equal(ui.count('preparePull'), 1)
  assert.equal(ui.doc.querySelector('[aria-label="拉取源码"]'), null)
  assert.equal(ui.count('preparePullResume'), 0)
  assert.match(ui.get('.pr-pull').textContent!, /web.Example.cls/)
  const reopened = await mount(t, f)
  assert.equal(reopened.count('preparePullTargets') + reopened.count('preparePullResume'), 0)
  await reopened.click('继续收取')
  assert.deepEqual(reopened.latest('preparePullResume'), { ...state.handle, revision: 1, task: 'original' })
  assert.equal(reopened.count('preparePull'), 0)
  assert.ok(reopened.field('只读查看 web.Example.cls'))
  assert.equal(reopened.doc.querySelector('[aria-label="继续收取"]'), null)
})
