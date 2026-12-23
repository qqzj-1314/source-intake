import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { normalizeBosRequirement } from '../bos-client.mjs';
import { createNative, fixture, waitFor, waitForPanelReady } from './helpers.mjs';

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.childNodes = this.children;
    this.attributes = {};
    this.listeners = new Map();
    this.style = {};
    this.value = '';
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this._text = '';
    const classes = new Set();
    this.classList = {
      add: (...names) => { names.forEach(name => classes.add(name)); this.className = [...classes].join(' '); },
      remove: (...names) => { names.forEach(name => classes.delete(name)); this.className = [...classes].join(' '); },
      toggle: (name, force) => {
        const enabled = force ?? !classes.has(name);
        if (enabled) classes.add(name); else classes.delete(name);
        this.className = [...classes].join(' ');
        return enabled;
      },
      contains: name => classes.has(name),
    };
  }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; this.childNodes = this.children; }
  appendChild(child) { this._text = ''; this.children.push(child); return child; }
  append(...children) { for (const child of children) this.appendChild(child); }
  removeChild(child) { this.children = this.children.filter(item => item !== child); this.childNodes = this.children; return child; }
  addEventListener(name, callback) {
    const callbacks = this.listeners.get(name) || [];
    callbacks.push(callback);
    this.listeners.set(name, callbacks);
  }
  async emit(name) {
    const results = (this.listeners.get(name) || []).map(callback => callback({ target: this, currentTarget: this }));
    return Promise.all(results);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; void this.emit('close'); }
}

function syntheticRecord(id = 1001) {
  return {
    '需求号': id,
    '标题': `合成标题 ${id} <script>globalThis.__bosExecuted=true</script>`,
    '描述': `合成描述 ${id} <img src=x onerror="globalThis.__bosExecuted=true">`,
    '操作时间': '2026-01-02 03:04:05',
    '创建时间': '2026-01-01 01:02:03',
    '状态': '合成状态',
    '类型': '合成类型',
    '来源': '合成来源',
    '发起组': '合成发起组',
    '发起人': '合成发起人',
    '接受组': '合成接受组',
    '接受人': '合成接受人',
    '当前组': '合成当前组',
    '当前人': '合成当前人',
    '产品': '合成产品',
    '产品名': '合成产品名',
    '模块': '合成模块',
    '附件': [],
  };
}

async function createPanel(t, bos, serverOptions = {}, panelOptions = {}) {
  let current;
  const pendingCalls = new Set();
  const native = createNative({
    chooseFiles(initial, purpose) {
      return { ok: true, canceled: false, paths: [join(current.root, purpose === 'attachment' ? 'synthetic.txt' : 'synthetic.js')] };
    },
  });
  current = await fixture(t, {
    native,
    server: { bos, ...serverOptions },
    async beforeCleanup() {
      // Imports save preferences in the background. Finish those writes before
      // fixture teardown closes the MCP connection and removes its directory.
      while (pendingCalls.size) await Promise.allSettled([...pendingCalls]);
    },
  });
  await writeFile(join(current.root, 'synthetic.js'), 'const synthetic = true;\n');
  await writeFile(join(current.root, 'synthetic.txt'), 'synthetic attachment\n');
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  const created = [];
  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    const id = match[1];
    elements.set(id, new FakeElement('div', id));
  }
  elements.get('conflict').value = 'skip';
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) {
      const element = new FakeElement(tagName);
      created.push(element);
      return element;
    },
  };
  const calls = [];
  const closeCallbacks = [];
  const window = {
    sourceIntakeHost: {
      call(name, args = {}) {
        const entry = { name, args: JSON.parse(JSON.stringify(args)), response: null };
        calls.push(entry);
        const invoke = async () => {
          const request = current.call(name, args);
          pendingCalls.add(request);
          try {
            const response = await request;
            if (response.isError) throw new Error(response.content?.[0]?.text || '合成工具错误');
            entry.response = response.structuredContent;
            return response.structuredContent;
          } finally {
            pendingCalls.delete(request);
          }
        };
        const wrapped = Promise.resolve().then(() => panelOptions.intercept
          ? panelOptions.intercept({ name, args: entry.args, invoke, entry })
          : invoke());
        pendingCalls.add(wrapped);
        return wrapped.finally(() => pendingCalls.delete(wrapped));
      },
      onClose(callback) { closeCallbacks.push(callback); },
    },
  };
  vm.runInNewContext(`${normalizeBosRequirement.toString()}\n${source}`, {
    window, document, Intl, Date, Math, JSON, console, setTimeout, clearTimeout,
  });
  await waitForPanelReady(elements);
  return {
    fixture: current,
    elements,
    calls,
    created,
    waitFor,
    async input(id, value) { const element = elements.get(id); element.value = value; await element.emit('input'); },
    async click(id) { await elements.get(id).emit('click'); },
  };
}

const bosResult = items => ({ items, count: items.length, total: items.length, truncated: false });
const idleBos = query => ({ status: () => ({ configured: true, connected: false }), query, close: async () => {} });

test('panel waits on slow initialization and fails unmet conditions within a time bound', async t => {
  const delayed = new Set();
  const panel = await createPanel(t, idleBos(async () => []), {}, {
    intercept({ name, invoke }) {
      if (name === 'panel_state' || name === 'panel_bos_status') {
        delayed.add(name);
        return new Promise(resolve => setTimeout(resolve, 85)).then(invoke);
      }
      return invoke();
    },
  });
  assert.deepEqual([...delayed].sort(), ['panel_bos_status', 'panel_state']);
  assert.equal(panel.elements.get('connection-label').textContent, '已连接');
  assert.ok(panel.calls.some(c => c.name === 'panel_bos_status' && c.response?.configured === true));
  assert.equal(panel.elements.get('bos-connection').textContent, 'BOS 已配置，尚未连接；首次查询才连接。');

  const start = Date.now();
  await assert.rejects(
    panel.waitFor(() => false, 'unmet diagnostic condition', { timeoutMs: 60 }),
    /Timed out waiting for unmet diagnostic condition after \d+ms \(limit 60ms\)/,
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 50 && elapsed < 3000, `unmet condition timeout took ${elapsed}ms`);
});

test('BOS query, selection and explicit apply preserve materials and persist system/updated_at', async t => {
  const queries = [];
  const panel = await createPanel(t, idleBos(async args => {
    queries.push(args);
    return bosResult(args.id === '1001' ? [syntheticRecord()] : []);
  }));
  const { elements, fixture } = panel;
  const prompt = '保留合成提示 <b>不执行</b>\n第二行保持原文';
  await panel.input('root', join(fixture.root, 'project'));
  await panel.input('requirement-id', 'MANUAL-1');
  await panel.input('requirement-title', '手工标题');
  await panel.input('requirement-description', '手工描述');
  await panel.input('requirement-url', 'https://example.invalid/manual');
  await panel.input('requirement-prompt', prompt);
  await panel.click('choose-files');
  await panel.click('choose-attachments');
  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('attachment-list').children.length, 1);

  await panel.click('preview');
  assert.equal(elements.get('import').disabled, false);
  assert.equal(panel.calls.filter(call => call.name === 'panel_preview').at(-1).args.requirement.system, 'manual');
  await panel.input('bos-id', '1001');
  await panel.click('bos-query');
  assert.equal(elements.get('requirement-id').value, 'MANUAL-1');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('import').disabled, false, 'query alone does not invalidate the preview');
  assert.match(elements.get('bos-results').textContent, /1001/);
  assert.match(elements.get('bos-results').textContent, /<script>/);

  const radio = elements.get('bos-results').children[0].children[0].children[0];
  await radio.emit('change');
  assert.equal(elements.get('requirement-id').value, 'MANUAL-1');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('import').disabled, false, 'selection alone does not invalidate the preview');
  assert.equal(elements.get('bos-apply').disabled, false);
  await panel.click('bos-apply');
  assert.equal(elements.get('requirement-id').value, '1001');
  assert.match(elements.get('requirement-title').value, /<script>/);
  assert.match(elements.get('requirement-description').value, /<img/);
  assert.equal(elements.get('requirement-url').value, '');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('requirement-source').textContent, 'BOS · 1001');
  assert.equal(elements.get('import').disabled, true, 'explicit apply invalidates the old preview');
  assert.match(elements.get('preview-summary').textContent, /原预览已失效/);
  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('attachment-list').children.length, 2);
  assert.match(elements.get('attachment-list').textContent, /BOS原始记录-1001\.json/);
  assert.equal(panel.created.filter(element => element.tagName === 'SCRIPT').length, 0);

  await panel.click('preview');
  const request = panel.calls.filter(call => call.name === 'panel_preview').at(-1).args;
  assert.equal(request.requirement.system, 'BOS');
  assert.equal(request.requirement.updated_at, '2026-01-02 03:04:05');
  assert.equal(request.requirement.prompt, prompt);
  assert.equal(request.sources.length, 3);
  assert.ok(request.sources.some(source => source.role === 'attachment' && source.filename === 'BOS原始记录-1001.json'));
  await panel.click('import');
  const imported = panel.calls.filter(call => call.name === 'panel_import').at(-1).response;
  assert.ok(imported, elements.get('status').textContent);
  assert.equal(imported.ok, true);
  const requirement = JSON.parse(await readFile(join(imported.batch_dir, 'requirement.json'), 'utf8'));
  assert.equal(requirement.system, 'BOS');
  assert.equal(requirement.id, '1001');
  assert.equal(requirement.updated_at, '2026-01-02 03:04:05');
  assert.equal(requirement.prompt, prompt);
  assert.equal(await readFile(join(imported.work_package.dir, '修改说明.md'), 'utf8'), prompt);

  await panel.click('switch-manual');
  assert.equal(elements.get('requirement-source').textContent, '手工填写');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  await panel.click('bos-apply');
  assert.equal(elements.get('requirement-source').textContent, 'BOS · 1001');
  await panel.input('requirement-id', 'MANUAL-CHANGED');
  assert.equal(elements.get('requirement-source').textContent, '手工填写');
  await panel.click('preview');
  const changed = panel.calls.filter(call => call.name === 'panel_preview').at(-1).args.requirement;
  assert.equal(changed.system, 'manual');
  assert.equal(changed.updated_at, '');
  assert.equal(changed.prompt, prompt);
  assert.equal(queries.length, 1);
});

test('BOS advanced filters require a person/group and send explicit historical dates', async t => {
  const queries = [];
  const panel = await createPanel(t, idleBos(async args => { queries.push(args); return bosResult([]); }));
  await panel.input('bos-title', '合成历史标题');
  await panel.click('bos-query');
  assert.match(panel.elements.get('bos-query-status').textContent, /至少填写接受人或接受组/);
  assert.equal(queries.length, 0);
  await panel.input('bos-tuser', '合成接受人');
  await panel.input('bos-tgroup', '合成接受组');
  await panel.input('bos-date', '2025-02-01');
  await panel.input('bos-date2', '2025-01-01');
  await panel.click('bos-query');
  assert.match(panel.elements.get('bos-query-status').textContent, /开始日期不晚于截止日期/);
  assert.equal(queries.length, 0);
  await panel.input('bos-title', '合成历史标题');
  await panel.input('bos-date', '2025-01-01');
  await panel.input('bos-date2', '2025-01-03');
  await panel.click('bos-query');
  assert.equal(queries.length, 1);
  assert.equal(queries[0].tuser, '合成接受人');
  assert.equal(queries[0].tgroup, '合成接受组');
  assert.equal(queries[0].title, '合成历史标题');
  assert.equal(queries[0].date, '2025-01-01');
  assert.equal(queries[0].date2, '2025-01-03');
  assert.equal(queries[0].datetype, '创建时间');
  assert.equal(queries[0].explain, '源码导入插件查询需求');
});

test('BOS empty, error, missing fields, cancellation and late responses never overwrite newer state', async t => {
  const deferred = new Map();
  const panel = await createPanel(t, idleBos(args => {
    if (args.id === '400') throw new Error('合成查询失败');
    if (args.id === '200') return Promise.resolve(bosResult([]));
    if (args.id === '300') return Promise.resolve(bosResult([{ '需求号': 300, '标题': '合成缺字段', '状态': '合成状态' }]));
    if (args.id === '600') return Promise.resolve({ ...bosResult([syntheticRecord(600)]), total: 25, truncated: true });
    return new Promise(resolve => deferred.set(args.id, resolve));
  }));
  const { elements } = panel;
  await panel.input('requirement-id', 'MANUAL-KEEP');
  await panel.input('requirement-prompt', '合成提示保持');

  await panel.input('bos-id', '400');
  await panel.click('bos-query');
  assert.match(elements.get('bos-query-status').textContent, /合成查询失败/);
  assert.equal(elements.get('requirement-id').value, 'MANUAL-KEEP');
  await panel.input('bos-id', '200');
  await panel.click('bos-query');
  assert.match(elements.get('bos-query-status').textContent, /0 条/);
  assert.match(elements.get('bos-results').textContent, /没有匹配记录/);
  await panel.input('bos-id', '300');
  await panel.click('bos-query');
  assert.match(elements.get('bos-results').textContent, /核心字段无效：描述/);
  assert.equal(elements.get('bos-apply').disabled, true);
  assert.equal(elements.get('requirement-id').value, 'MANUAL-KEEP');
  await panel.input('bos-id', '600');
  await panel.click('bos-query');
  assert.match(elements.get('bos-query-status').textContent, /结果已截断/);

  await panel.input('bos-id', '500');
  const first = panel.click('bos-query');
  await waitFor(() => deferred.has('500'), 'first delayed query');
  assert.match(elements.get('bos-query-status').textContent, /正在查询 BOS/);
  await panel.input('bos-id', '501');
  const second = panel.click('bos-query');
  await waitFor(() => deferred.has('501'), 'second delayed query');
  deferred.get('501')(bosResult([syntheticRecord(501)]));
  await second;
  deferred.get('500')(bosResult([syntheticRecord(500)]));
  await first;
  assert.match(elements.get('bos-results').textContent, /501/);
  assert.doesNotMatch(elements.get('bos-results').textContent, /500/);
  assert.equal(elements.get('bos-id').value, '501');

  await panel.input('bos-id', '502');
  const cancelled = panel.click('bos-query');
  await waitFor(() => deferred.has('502'), 'cancelled query');
  await panel.click('bos-cancel');
  deferred.get('502')(bosResult([syntheticRecord(502)]));
  await cancelled;
  assert.match(elements.get('bos-query-status').textContent, /未中断服务端或上游查询/);
  assert.equal(elements.get('bos-results').children.length, 0);
  assert.equal(elements.get('requirement-id').value, 'MANUAL-KEEP');
  assert.equal(elements.get('requirement-prompt').value, '合成提示保持');
});

const TRUSTED = 'https://xt.imedway.com/ylxt/FtpFile/';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6s8AAAAASUVORK5CYII=', 'base64');
const DOCX = Buffer.from('PK\x03\x04synthetic-docx-bytes\x00\xff', 'latin1');

function allDescendants(node) {
  const out = [];
  const walk = current => {
    for (const child of current.children || []) {
      out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

function formInputs(panel, type) {
  return allDescendants(panel.elements.get('bos-results')).filter(element => element.tagName === 'INPUT' && element.type === type);
}

function linkedRemoveButton(panel, requirementId) {
  return allDescendants(panel.elements.get('bos-linked-list'))
    .find(element => element.tagName === 'BUTTON' && element.attributes['data-requirement-id'] === requirementId);
}

function linkedRecord(id, title, { image = true, doc = false, updated = '2026-01-02 03:04:05' } = {}) {
  const record = syntheticRecord(id);
  record['标题'] = title;
  record['操作时间'] = updated;
  record['描述'] = `合成描述 ${id}` + (image ? ` <img src="${TRUSTED}${id}/image.png">` : '');
  record['附件'] = doc ? [{
    '附件': '需求说明.docx',
    '链接': `${TRUSTED}${id}/需求说明.docx`,
    '大小': '1024 字节',
    '上传人': '合成上传人',
    '上传时间': updated,
  }] : [];
  return record;
}

function trustedFetch() {
  const fetched = [];
  const fetchImpl = async url => {
    fetched.push(url);
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch { /* keep raw */ }
    if (!decoded.startsWith(TRUSTED)) return new Response('untrusted', { status: 404 });
    if (decoded.endsWith('/image.png')) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    if (decoded.endsWith('/需求说明.docx')) return new Response(DOCX, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    return new Response('missing', { status: 404 });
  };
  return { fetched, fetchImpl };
}

function readyPreview(args) {
  const sources = Array.isArray(args.sources) ? args.sources : [];
  return {
    preview_id: '00000000-0000-4000-8000-000000000000',
    plan: {
      items: sources.map((_, index) => ({ index, kind: 'attachment', status: 'ready', destination: `attachments/${index}` })),
      summary: { total: sources.length, ready: sources.length },
      work_package: { enabled: true, relative_dir: 'requirements/linked' },
    },
  };
}

test('multi-number query parses separators, dedupes, reports failures, links once and attributes prefixed materials', async t => {
  const queries = [];
  const records = new Map([
    [101, linkedRecord(101, '合成标题 101', { updated: '2026-01-02 03:04:05' })],
    [102, linkedRecord(102, '合成标题 102', { updated: '2026-01-03 03:04:05' })],
    [103, linkedRecord(103, '合成标题 103', { doc: true, updated: '2026-01-04 03:04:05' })],
    [105, linkedRecord(105, '合成标题 105', { doc: true, updated: '2026-01-05 03:04:05' })],
    [107, linkedRecord(107, '合成标题 107', { updated: '2026-01-07 03:04:05' })],
  ]);
  const bos = idleBos(async args => {
    queries.push(args.id);
    if (args.id === '104') throw new Error('合成查询失败');
    if (args.id === '106') return bosResult([]);
    const record = records.get(Number(args.id));
    return record ? bosResult([record]) : bosResult([]);
  });
  const { fetched, fetchImpl } = trustedFetch();
  const previewRequests = [];
  const panel = await createPanel(t, bos, { bosMaterials: { fetchImpl } }, {
    intercept({ name, args, invoke }) {
      if (name === 'panel_preview') {
        previewRequests.push(args);
        return Promise.resolve(readyPreview(args));
      }
      return invoke();
    },
  });
  const { elements, fixture } = panel;
  const prompt = '公共补充提示词\n保留 <b>原文</b>';
  await panel.input('root', join(fixture.root, '多号项目'));
  await panel.input('requirement-prompt', prompt);
  await panel.click('choose-files');
  await panel.click('choose-attachments');
  await panel.input('bos-id', '101，102, 101、103；104 105,106');
  await panel.click('bos-query');
  assert.deepEqual(queries, ['101', '102', '103', '104', '105', '106']);
  assert.deepEqual(panel.calls.filter(call => call.name === 'panel_bos_query').map(call => call.args), [
    { id: '101', limit: 20 }, { id: '102', limit: 20 }, { id: '103', limit: 20 },
    { id: '104', limit: 20 }, { id: '105', limit: 20 }, { id: '106', limit: 20 },
  ]);
  assert.match(elements.get('bos-query-status').className, /error/);
  assert.match(elements.get('bos-query-status').textContent, /成功 4 条/);
  assert.match(elements.get('bos-query-status').textContent, /失败 2 项/);
  assert.match(elements.get('bos-query-status').textContent, /104.*合成查询失败/);
  assert.match(elements.get('bos-query-status').textContent, /106.*未找到/);
  assert.match(elements.get('bos-results').textContent, /104 · 查询失败/);
  assert.match(elements.get('bos-results').textContent, /106 · 未找到记录/);
  const boxes = formInputs(panel, 'checkbox');
  assert.equal(boxes.length, 4);
  assert.ok(boxes.every(box => box.checked), 'successful results are checked by default');
  assert.equal(elements.get('bos-apply').disabled, false);
  assert.equal(elements.get('bos-apply').textContent, '关联所选需求');
  assert.equal(elements.get('bos-append').hidden, true);
  boxes[1].checked = false;
  await boxes[1].emit('change');
  assert.equal(elements.get('bos-apply').disabled, false);
  for (const box of boxes) { box.checked = false; await box.emit('change'); }
  assert.equal(elements.get('bos-apply').disabled, true);
  for (const box of boxes) { box.checked = true; await box.emit('change'); }
  assert.equal(elements.get('bos-apply').disabled, false);
  assert.equal(elements.get('import').disabled, true);

  await panel.click('bos-apply');
  const collectCalls = panel.calls.filter(call => call.name === 'panel_bos_collect');
  assert.equal(collectCalls.length, 4);
  assert.deepEqual(collectCalls.map(call => call.args.record['需求号']), [101, 102, 103, 105]);
  const sessionPrefixes = new Set(collectCalls.map(call => call.args.session_id.split(':')[0]));
  assert.equal(sessionPrefixes.size, 1, 'same panel session prefix');
  for (const id of ['101', '102', '103', '105']) {
    const call = collectCalls.find(item => item.args.record['需求号'] === Number(id));
    assert.equal(call.args.session_id, `${[...sessionPrefixes][0]}:${id}`);
  }
  assert.equal(new Set(collectCalls.map(call => call.args.session_id)).size, 4);
  assert.equal(fetched.length, 6, 'four images plus two docs downloaded once');

  assert.equal(elements.get('bos-linked').hidden, false);
  assert.equal(elements.get('bos-linked-count').textContent, '4 条并列');
  assert.equal(elements.get('bos-linked-list').children.length, 4);
  const linkedText = elements.get('bos-linked-list').textContent;
  for (const expected of ['101 · 合成标题 101', '102 · 合成标题 102', '103 · 合成标题 103', '105 · 合成标题 105', '操作时间：2026-01-05 03:04:05']) {
    assert.ok(linkedText.includes(expected), expected);
  }
  assert.equal(elements.get('requirement-source').textContent, 'BOS · 并列 4 条');
  assert.equal(elements.get('requirement-id').value, '101,102,103,105');
  assert.equal(elements.get('requirement-title').value, '101 · 合成标题 101；102 · 合成标题 102；103 · 合成标题 103；105 · 合成标题 105');
  assert.match(elements.get('requirement-description').value, /并列关联 4 条 BOS 需求/);
  assert.match(elements.get('requirement-description').value, /101 · 合成标题 101（操作时间：2026-01-02 03:04:05）/);
  assert.equal(elements.get('requirement-url').value, '');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  for (const id of ['requirement-id', 'requirement-title', 'requirement-description', 'requirement-url']) {
    assert.equal(elements.get(id).disabled, true, id);
  }
  assert.equal(elements.get('requirement-prompt').disabled, false);
  assert.equal(elements.get('bos-append').hidden, true);
  assert.equal(elements.get('bos-apply').textContent, '关联所选需求');
  assert.equal(elements.get('bos-apply').disabled, true, 'query results cleared after linking');

  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('attachment-list').children.length, 11, '1 manual + 4 snapshots + 4 images + 2 docs');
  const attachmentText = elements.get('attachment-list').textContent;
  for (const expected of [
    'BOS 原始记录（需求 101） · BOS原始记录-101.json',
    'BOS 原始记录（需求 105） · BOS原始记录-105.json',
    'BOS 附件（需求 101） · 101-image.png',
    'BOS 附件（需求 102） · 102-image.png',
    'BOS 附件（需求 103） · 103-image.png',
    'BOS 附件（需求 103） · 103-需求说明.docx',
    'BOS 附件（需求 105） · 105-image.png',
    'BOS 附件（需求 105） · 105-需求说明.docx',
    'synthetic.js',
  ]) {
    assert.ok(attachmentText.includes(expected), expected);
  }
  assert.doesNotMatch(attachmentText, /· image\.png/);
  assert.doesNotMatch(attachmentText, /· 需求说明\.docx/);
  assert.doesNotMatch(attachmentText, /101-BOS原始记录/);
  assert.doesNotMatch(elements.get('bos-material-status').className, /error/);
  assert.match(elements.get('bos-material-status').textContent, /已关联 4 条 BOS 需求/);
  assert.match(elements.get('bos-material-status').textContent, /新增 10 项 BOS 材料/);
  assert.match(elements.get('bos-material-status').textContent, /公共提示词、源码和手工材料保持不变/);

  await panel.click('preview');
  assert.equal(previewRequests.length, 1);
  const request = previewRequests[0];
  assert.equal(request.requirement.system, 'BOS');
  assert.equal(request.requirement.id, '101,102,103,105');
  assert.equal(request.requirement.prompt, prompt);
  assert.equal(request.requirement.url, '');
  assert.equal(request.requirement.updated_at, '2026-01-05 03:04:05');
  assert.equal(request.requirement.title, '101 · 合成标题 101；102 · 合成标题 102；103 · 合成标题 103；105 · 合成标题 105');
  assert.match(request.requirement.description, /并列关联 4 条 BOS 需求/);
  assert.deepEqual(request.requirement.linked_requirements, [101, 102, 103, 105].map(id => {
    const record = records.get(id);
    return {
      system: 'BOS', id: String(id), title: record['标题'], description: record['描述'],
      updated_at: record['操作时间'], url: '',
    };
  }));
  for (const item of request.requirement.linked_requirements) {
    assert.deepEqual(Object.keys(item).sort(), ['description', 'id', 'system', 'title', 'updated_at', 'url']);
  }
  const manualSource = request.sources.find(source => source.role === 'source');
  const manualAttachment = request.sources.find(source => source.role === 'attachment' && String(source.path || '').endsWith('synthetic.js'));
  assert.ok(manualSource);
  assert.ok(manualAttachment);
  assert.equal(Object.hasOwn(manualSource, 'requirement_id'), false);
  assert.equal(Object.hasOwn(manualAttachment, 'requirement_id'), false);
  const autoSources = request.sources.filter(source => source.role === 'attachment' && Object.hasOwn(source, 'requirement_id'));
  assert.equal(autoSources.length, 10);
  for (const source of autoSources) {
    assert.equal(typeof source.requirement_id, 'string');
    if (source.filename.startsWith('BOS原始记录-')) {
      assert.equal(source.filename, `BOS原始记录-${source.requirement_id}.json`);
    } else {
      assert.ok(source.filename.startsWith(`${source.requirement_id}-`), source.filename);
    }
  }
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);

  const remove102 = linkedRemoveButton(panel, '102');
  assert.ok(remove102, 'linked item unlink button');
  await remove102.emit('click');
  assert.equal(elements.get('bos-linked-list').children.length, 3);
  assert.doesNotMatch(elements.get('bos-linked-list').textContent, /102 · 合成标题 102/);
  assert.equal(elements.get('requirement-id').value, '101,103,105');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  const afterRemoveText = elements.get('attachment-list').textContent;
  assert.doesNotMatch(afterRemoveText, /BOS原始记录-102\.json/);
  assert.doesNotMatch(afterRemoveText, /102-image\.png/);
  assert.doesNotMatch(afterRemoveText, /BOS 附件（需求 102）/);
  assert.match(afterRemoveText, /101-image\.png/);
  assert.match(afterRemoveText, /103-需求说明\.docx/);
  assert.match(afterRemoveText, /105-image\.png/);
  assert.match(afterRemoveText, /synthetic\.js/);
  assert.equal(elements.get('attachment-list').children.length, 9, '1 manual + 3 snapshots + 3 images + 2 docs');
  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('import').disabled, true);
  assert.match(elements.get('preview-summary').textContent, /原预览已失效/);
  assert.match(elements.get('status').textContent, /已解除 BOS 需求 102/);
  assert.match(elements.get('status').textContent, /移除 2 项自动材料/);

  await panel.click('preview');
  assert.equal(previewRequests.length, 2);
  const afterRemoveRequest = previewRequests[1];
  assert.equal(afterRemoveRequest.requirement.id, '101,103,105');
  assert.deepEqual(afterRemoveRequest.requirement.linked_requirements.map(item => item.id), ['101', '103', '105']);
  assert.equal(afterRemoveRequest.sources.some(source => source.requirement_id === '102'), false);
  assert.equal(afterRemoveRequest.sources.filter(source => source.requirement_id).length, 8);

  await panel.input('bos-id', '101, 107');
  await panel.click('bos-query');
  const appendBoxes = formInputs(panel, 'checkbox');
  assert.equal(appendBoxes.length, 2);
  assert.ok(appendBoxes.every(box => box.checked));
  assert.match(elements.get('bos-results').textContent, /101 · 合成标题 101/);
  assert.match(elements.get('bos-results').textContent, /已关联/);
  assert.equal(elements.get('bos-apply').textContent, '关联所选需求');
  await panel.click('bos-apply');
  const allCollectCalls = panel.calls.filter(call => call.name === 'panel_bos_collect');
  assert.equal(allCollectCalls.length, 5, 'already linked 101 is not collected again');
  assert.equal(allCollectCalls.at(-1).args.record['需求号'], 107);
  assert.equal(elements.get('bos-linked-list').children.length, 4);
  assert.equal(elements.get('requirement-id').value, '101,103,105,107');
  assert.match(elements.get('attachment-list').textContent, /107-image\.png/);
  assert.match(elements.get('attachment-list').textContent, /BOS原始记录-107\.json/);
  assert.match(elements.get('attachment-list').textContent, /101-image\.png/);
  assert.equal(elements.get('requirement-prompt').value, prompt);

  await panel.click('clear-panel');
  assert.equal(elements.get('bos-linked').hidden, true);
  assert.equal(elements.get('bos-linked-list').children.length, 0);
  assert.equal(elements.get('bos-linked-count').textContent, '');
  assert.equal(elements.get('requirement-id').value, '');
  assert.equal(elements.get('requirement-title').value, '');
  assert.equal(elements.get('requirement-description').value, '');
  assert.equal(elements.get('requirement-prompt').value, '');
  assert.equal(elements.get('requirement-source').textContent, '手工填写');
  for (const id of ['requirement-id', 'requirement-title', 'requirement-description', 'requirement-url']) {
    assert.equal(elements.get(id).disabled, false, id);
  }
  assert.equal(elements.get('attachment-list').children.length, 0);
  assert.equal(elements.get('source-list').children.length, 0);
  assert.equal(elements.get('bos-results').children.length, 0);
  assert.equal(elements.get('bos-id').value, '');
  assert.match(elements.get('status').textContent, /已清屏/);
});

test('multi-link appends from a legacy single requirement, keeps legacy replace available and unlinks to manual', async t => {
  const records = new Map([
    [501, linkedRecord(501, '单条既有', { updated: '2026-01-02 03:04:05' })],
    [502, linkedRecord(502, '追加需求', { updated: '2026-01-03 03:04:05' })],
  ]);
  const bos = idleBos(async args => {
    const record = records.get(Number(args.id));
    return record ? bosResult([record]) : bosResult([]);
  });
  const { fetchImpl } = trustedFetch();
  const previewRequests = [];
  const panel = await createPanel(t, bos, { bosMaterials: { fetchImpl } }, {
    intercept({ name, args, invoke }) {
      if (name === 'panel_preview') {
        previewRequests.push(args);
        return Promise.resolve(readyPreview(args));
      }
      return invoke();
    },
  });
  const { elements, fixture } = panel;
  const prompt = '公共提示词保留\n第二行';
  await panel.input('root', join(fixture.root, '追加项目'));
  await panel.input('requirement-prompt', prompt);
  await panel.click('choose-attachments');
  await panel.input('bos-id', '501');
  await panel.click('bos-query');
  const radio501 = formInputs(panel, 'radio')[0];
  assert.ok(radio501);
  await radio501.emit('change');
  await panel.click('bos-apply');
  assert.equal(elements.get('requirement-id').value, '501');
  assert.equal(elements.get('requirement-source').textContent, 'BOS · 501');
  assert.equal(elements.get('bos-linked').hidden, true);
  let attachmentText = elements.get('attachment-list').textContent;
  assert.match(attachmentText, /· image\.png/);
  assert.doesNotMatch(attachmentText, /501-image\.png/);

  await panel.input('bos-id', '502');
  await panel.click('bos-query');
  const radio502 = formInputs(panel, 'radio')[0];
  assert.ok(radio502, 'single query before linking keeps legacy radio mode');
  await radio502.emit('change');
  assert.equal(elements.get('bos-append').hidden, false);
  assert.equal(elements.get('bos-apply').textContent, '带入需求');
  await panel.click('bos-append');
  assert.equal(elements.get('bos-linked').hidden, false);
  assert.equal(elements.get('bos-linked-list').children.length, 2);
  assert.match(elements.get('bos-linked-list').textContent, /501 · 单条既有/);
  assert.match(elements.get('bos-linked-list').textContent, /502 · 追加需求/);
  assert.equal(elements.get('requirement-id').value, '501,502');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('requirement-id').disabled, true);
  assert.equal(elements.get('requirement-prompt').disabled, false);
  attachmentText = elements.get('attachment-list').textContent;
  for (const expected of ['501-image.png', 'BOS原始记录-501.json', '502-image.png', 'BOS原始记录-502.json', 'synthetic.js']) {
    assert.ok(attachmentText.includes(expected), expected);
  }
  assert.doesNotMatch(attachmentText, /501-BOS原始记录/);
  assert.doesNotMatch(attachmentText, /· image\.png/);
  const collectCalls = panel.calls.filter(call => call.name === 'panel_bos_collect');
  assert.equal(collectCalls.length, 2);
  assert.deepEqual(collectCalls.map(call => call.args.session_id.split(':').at(-1)), ['501', '502']);
  assert.notEqual(collectCalls[0].args.session_id, collectCalls[1].args.session_id);

  await panel.click('preview');
  assert.equal(previewRequests.length, 1);
  const request = previewRequests[0];
  assert.equal(request.requirement.system, 'BOS');
  assert.equal(request.requirement.id, '501,502');
  assert.equal(request.requirement.prompt, prompt);
  assert.deepEqual(request.requirement.linked_requirements.map(item => [item.id, item.title]), [
    ['501', '单条既有'], ['502', '追加需求'],
  ]);
  const autoSources = request.sources.filter(source => source.role === 'attachment' && source.requirement_id);
  assert.equal(autoSources.length, 4);
  const manual = request.sources.find(source => source.role === 'attachment' && String(source.path || '').endsWith('synthetic.js'));
  assert.ok(manual);
  assert.equal(Object.hasOwn(manual, 'requirement_id'), false);

  const remove501 = linkedRemoveButton(panel, '501');
  await remove501.emit('click');
  assert.equal(elements.get('bos-linked-list').children.length, 1);
  assert.match(elements.get('attachment-list').textContent, /502-image\.png/);
  assert.doesNotMatch(elements.get('attachment-list').textContent, /501-image\.png/);
  assert.match(elements.get('attachment-list').textContent, /synthetic\.js/);
  const remove502 = linkedRemoveButton(panel, '502');
  await remove502.emit('click');
  assert.equal(elements.get('bos-linked').hidden, true);
  assert.equal(elements.get('requirement-id').value, '');
  assert.equal(elements.get('requirement-title').value, '');
  assert.equal(elements.get('requirement-source').textContent, '手工填写');
  assert.equal(elements.get('requirement-id').disabled, false);
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('attachment-list').children.length, 1);
  assert.match(elements.get('attachment-list').textContent, /synthetic\.js/);
  await panel.click('preview');
  const manualRequest = previewRequests.at(-1);
  assert.equal(manualRequest.requirement.system, 'manual');
  assert.equal(manualRequest.requirement.id, '');
  assert.equal(manualRequest.requirement.prompt, prompt);
  assert.equal(manualRequest.sources.some(source => source.requirement_id), false);
});

test('multi-link reports partial collect failures and still allows preview', async t => {
  const records = new Map([
    [601, linkedRecord(601, '正常需求')],
    [602, linkedRecord(602, '缺图需求', { image: false })],
  ]);
  records.get(602)['描述'] = `<img src="${TRUSTED}602/missing.png">`;
  const bos = idleBos(async args => {
    const record = records.get(Number(args.id));
    return record ? bosResult([record]) : bosResult([]);
  });
  const fetchImpl = async url => {
    if (url.includes('/601/image.png')) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    return new Response('missing', { status: 404 });
  };
  const previewRequests = [];
  const panel = await createPanel(t, bos, { bosMaterials: { fetchImpl } }, {
    intercept({ name, args, invoke }) {
      if (name === 'panel_preview') {
        previewRequests.push(args);
        return Promise.resolve(readyPreview(args));
      }
      return invoke();
    },
  });
  const { elements, fixture } = panel;
  await panel.input('root', join(fixture.root, '部分失败项目'));
  await panel.input('requirement-prompt', '保留手工提示');
  await panel.click('choose-attachments');
  await panel.input('bos-id', '601、602');
  await panel.click('bos-query');
  await panel.click('bos-apply');
  const materialStatus = elements.get('bos-material-status');
  assert.match(materialStatus.className, /error/);
  assert.match(materialStatus.textContent, /已关联 2 条 BOS 需求/);
  assert.match(materialStatus.textContent, /部分失败/);
  assert.match(materialStatus.textContent, /602/);
  assert.match(materialStatus.textContent, /未收集/);
  assert.match(materialStatus.textContent, /HTTP 404/);
  assert.match(materialStatus.textContent, /可继续使用已有材料预览导入/);
  assert.equal(elements.get('bos-linked-list').children.length, 2);
  assert.match(elements.get('bos-linked-list').textContent, /部分材料未收集/);
  assert.equal(elements.get('attachment-list').children.length, 4, 'manual + 2 snapshots + 1 image');
  const attachmentText = elements.get('attachment-list').textContent;
  assert.match(attachmentText, /601-image\.png/);
  assert.doesNotMatch(attachmentText, /602-image\.png/);
  assert.match(attachmentText, /BOS原始记录-602\.json/);
  assert.equal(elements.get('requirement-prompt').value, '保留手工提示');

  await panel.click('preview');
  assert.equal(previewRequests.length, 1);
  assert.deepEqual(previewRequests[0].requirement.linked_requirements.map(item => item.id), ['601', '602']);
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);
});

async function collectFiles(dir, base = '') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await collectFiles(join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

test('four linked BOS requirements preview and import once into one package searchable by every id and title', async t => {
  const records = new Map([101, 102, 103, 104].map((id, index) => [
    id,
    linkedRecord(id, `组合唯一标题${id}`, { updated: `2026-01-0${index + 2} 03:04:05` }),
  ]));
  const bos = idleBos(async args => {
    const record = records.get(Number(args.id));
    return record ? bosResult([record]) : bosResult([]);
  });
  const { fetchImpl } = trustedFetch();
  const panel = await createPanel(t, bos, { bosMaterials: { fetchImpl } });
  const { elements, fixture } = panel;
  const project = join(fixture.root, '组合项目');
  const prompt = '四条一起调整\n公共提示词原文';
  await panel.input('root', project);
  await panel.input('requirement-prompt', prompt);
  await panel.click('choose-files');
  await panel.input('bos-id', '101,102,103,104');
  await panel.click('bos-query');
  await panel.click('bos-apply');
  assert.equal(elements.get('bos-linked-list').children.length, 4);
  await panel.click('preview');
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);
  await panel.click('import');
  const imported = panel.calls.filter(call => call.name === 'panel_import').at(-1).response;
  assert.ok(imported, elements.get('status').textContent);
  assert.equal(imported.ok, true, elements.get('status').textContent);
  const packageDir = imported.work_package.dir;
  const packageRoot = join(project, 'requirements');
  assert.equal((await readdir(packageRoot)).length, 1, 'one package for the linked group');
  assert.equal((await readdir(join(project, '.source-intake', 'batches'))).length, 1, 'one batch for the linked group');
  assert.deepEqual((await readdir(join(packageDir, 'attachments'))).sort(), [
    '101-image.png', '102-image.png', '103-image.png', '104-image.png',
    'BOS原始记录-101.json', 'BOS原始记录-102.json', 'BOS原始记录-103.json', 'BOS原始记录-104.json',
  ].sort());
  const requirement = JSON.parse(await readFile(join(packageDir, 'requirement.json'), 'utf8'));
  assert.equal(requirement.sources.length, 1, 'one shared source entry');
  assert.equal(await readFile(join(project, requirement.sources[0].destination), 'utf8'), 'const synthetic = true;\n');
  const projectSources = (await collectFiles(project)).filter(file => !file.startsWith('.source-intake/') && !file.startsWith('requirements/'));
  assert.equal(projectSources.filter(file => file.endsWith('synthetic.js')).length, 1, 'shared source written once');
  assert.equal(requirement.requirement.id, '101,102,103,104');
  assert.equal(requirement.requirement.system, 'BOS');
  assert.equal(requirement.requirement.prompt, prompt);
  assert.deepEqual(requirement.requirement.linked_requirements.map(item => item.id), ['101', '102', '103', '104']);
  for (const id of ['101', '102', '103', '104']) {
    for (const query of [id, `组合唯一标题${id}`]) {
      const response = await fixture.call('panel_list_requirements', { root: project, query });
      assert.equal(response.isError, undefined, response.content?.[0]?.text);
      const body = response.structuredContent;
      assert.equal(body.matches, 1, `${query} -> ${JSON.stringify(body)}`);
      assert.equal(body.items[0].directory, packageDir, query);
      assert.equal(body.items[0].linked_requirements?.length, 4);
    }
  }
});

test('multi-number query rejects invalid tokens and more than 20 unique ids without calling BOS', async t => {
  const panel = await createPanel(t, idleBos(async () => bosResult([])));
  const { elements } = panel;
  const tooMany = Array.from({ length: 21 }, (_, index) => String(index + 1)).join(',');
  await panel.input('bos-id', tooMany);
  await panel.click('bos-query');
  assert.match(elements.get('bos-query-status').textContent, /一次最多查询 20 个 BOS 需求序号/);
  assert.equal(panel.calls.filter(call => call.name === 'panel_bos_query').length, 0);
  await panel.input('bos-id', '101 abc');
  await panel.click('bos-query');
  assert.match(elements.get('bos-query-status').textContent, /BOS 需求序号必须为整数/);
  assert.equal(panel.calls.filter(call => call.name === 'panel_bos_query').length, 0);
  assert.equal(elements.get('requirement-id').value, '');
});

test('multi-number query cancel and clear discard late responses and late collect never backfills', async t => {
  const deferred = new Map();
  const panel = await createPanel(t, idleBos(args => new Promise(resolve => deferred.set(args.id, resolve))));
  const { elements } = panel;
  await panel.input('bos-id', '301,302');
  const query = panel.click('bos-query');
  await waitFor(() => deferred.has('301'), 'multi first query');
  await panel.click('bos-cancel');
  deferred.get('301')(bosResult([syntheticRecord(301)]));
  await query;
  assert.match(elements.get('bos-query-status').textContent, /未中断服务端或上游查询/);
  assert.equal(elements.get('bos-results').children.length, 0);
  assert.equal(deferred.has('302'), false);
  assert.equal(elements.get('requirement-id').value, '');

  await panel.input('bos-id', '201,202');
  const cleared = panel.click('bos-query');
  await waitFor(() => deferred.has('201'), 'multi clear query');
  await panel.click('clear-panel');
  deferred.get('201')(bosResult([syntheticRecord(201)]));
  await cleared;
  assert.equal(elements.get('bos-results').children.length, 0);
  assert.equal(elements.get('bos-id').value, '');
  assert.equal(deferred.has('202'), false);
  assert.match(elements.get('status').textContent, /已清屏/);

  let releaseFetch;
  const fetchStarted = Promise.withResolvers();
  const fetchImpl = () => new Promise(resolve => {
    if (!releaseFetch) {
      releaseFetch = () => resolve(new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }));
      fetchStarted.resolve();
    }
  });
  const lateBos = idleBos(async args => {
    if (args.id === '401') return bosResult([linkedRecord(401, '迟到 401')]);
    if (args.id === '402') return bosResult([linkedRecord(402, '迟到 402')]);
    return bosResult([]);
  });
  const latePanel = await createPanel(t, lateBos, { bosMaterials: { fetchImpl } });
  await latePanel.input('root', join(latePanel.fixture.root, '迟到项目'));
  await latePanel.input('bos-id', '401,402');
  await latePanel.click('bos-query');
  const applying = latePanel.click('bos-apply');
  await fetchStarted.promise;
  await latePanel.click('clear-panel');
  releaseFetch();
  await applying;
  assert.equal(latePanel.elements.get('bos-linked').hidden, true);
  assert.equal(latePanel.elements.get('bos-linked-list').children.length, 0);
  assert.equal(latePanel.elements.get('attachment-list').children.length, 0);
  assert.equal(latePanel.elements.get('source-list').children.length, 0);
  assert.equal(latePanel.elements.get('requirement-id').value, '');
  assert.equal(latePanel.elements.get('requirement-prompt').value, '');
  assert.match(latePanel.elements.get('status').textContent, /已清屏/);
  assert.equal(latePanel.calls.filter(call => call.name === 'panel_bos_collect').length, 1);
});
