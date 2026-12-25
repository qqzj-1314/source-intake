import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import vm from 'node:vm';
import { normalizeBosRequirement } from '../bos-client.mjs';
import { fixture, waitFor, waitForPanelReady } from './helpers.mjs';

const TRUSTED = 'https://xt.imedway.com/ylxt/FtpFile/';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6s8AAAAASUVORK5CYII=', 'base64');
const DOCX = Buffer.from('PK\x03\x04synthetic-docx-bytes\x00\xff', 'latin1');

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

function recordA() {
  return {
    '需求号': 101,
    '标题': '截图需求 <b>标题</b>',
    '描述': `说明文字 <img src="${TRUSTED}101/image.png?size=1&amp;v=2"> <img src="${TRUSTED}101/image.png?size=1&v=2">`,
    '操作时间': '2026-01-02 03:04:05',
    '审批意见': '同意，注意 <边界>',
    '附件': [],
    '状态': '处理中',
  };
}

function recordB() {
  return {
    '需求号': 102,
    '标题': '文档需求',
    '描述': '见附件文档',
    '操作时间': '2026-01-03 04:05:06',
    '审批意见': '请按文档实施',
    '附件': [{
      '附件': '需求说明.docx',
      '链接': `${TRUSTED}102/需求说明.docx`,
      '大小': '1024 字节',
      '上传人': '合成上传人',
      '上传时间': '2026-01-03 04:05:06',
    }],
    '状态': '待处理',
  };
}

async function createPanel(t, { bos, serverOptions = {}, intercept } = {}) {
  let current;
  const pendingCalls = new Set();
  const native = {
    calls: [],
    async clipboard() { return { kind: 'empty' }; },
    async chooseDirectory() { return { canceled: true, path: null }; },
    async chooseFiles(initial, purpose) {
      return { canceled: false, paths: [join(current.root, purpose === 'attachment' ? 'synthetic.txt' : 'synthetic.js')] };
    },
    async screenshot() { return { canceled: true, note: '无截图' }; },
  };
  current = await fixture(t, {
    native,
    server: { bos, ...serverOptions },
    async beforeCleanup() {
      while (pendingCalls.size) await Promise.allSettled([...pendingCalls]);
    },
  });
  await writeFile(join(current.root, 'synthetic.js'), 'const synthetic = true;\n');
  await writeFile(join(current.root, 'synthetic.txt'), 'synthetic attachment\n');
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  const created = [];
  for (const match of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const id = match[1];
    const element = new FakeElement('div', id);
    element.hidden = /\bhidden\b/.test(match[0]);
    element.disabled = /\bdisabled\b/.test(match[0]);
    elements.set(id, element);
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
          } finally { pendingCalls.delete(request); }
        };
        const wrapped = Promise.resolve().then(() => intercept
          ? intercept({ name, args: entry.args, invoke, entry })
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
    closeCallbacks,
    async input(id, value) { const element = elements.get(id); element.value = value; await element.emit('input'); },
    async change(id, value) { const element = elements.get(id); element.value = value; await element.emit('change'); },
    async click(id) { await elements.get(id).emit('click'); },
  };
}

const idleBos = query => ({ status: () => ({ configured: true, connected: false }), query, close: async () => {} });

test('project drafts isolate replacement policy, pending code reads, paste text and import state', async t => {
  let release;
  const panel = await createPanel(t, {
    bos: idleBos(async () => []),
    intercept({ name, invoke }) {
      if (name === 'panel_fs_read') return new Promise(resolve => { release = resolve; });
      return invoke();
    },
  });
  const field = id => panel.elements.get(id);
  const a = join(panel.fixture.root, 'A');
  const b = join(panel.fixture.root, 'B');
  await panel.input('root', a);
  await panel.input('requirement-id', 'A-1');
  await panel.change('conflict', 'backup-replace');
  await panel.click('choose-files');
  await panel.input('paste-text', 'const a = 1;');
  await panel.click('preview');
  assert.equal(field('import').disabled, false);
  await panel.click('footer-code-btn');
  await waitFor(() => Boolean(release), 'pending file read');
  await panel.input('root', b);
  release({ kind: 'text', text: 'old project', bytes: 11, origin: 'local' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(field('code-viewer').textContent, '');
  assert.equal(field('conflict').value, 'skip');
  assert.equal(field('source-list').children.length, 0);
  assert.equal(field('paste-text').value, '');
  assert.equal(field('requirement-id').value, '');
  assert.equal(field('import').disabled, true);
  await panel.click('clear-panel');
  await panel.input('root', a);
  assert.equal(field('source-list').children.length, 1);
  assert.equal(field('conflict').value, 'backup-replace');
  assert.equal(field('paste-text').value, 'const a = 1;');
  assert.equal(field('requirement-id').value, 'A-1');
  assert.equal(field('import').disabled, true);
  await panel.input('paste-filename', 'a.js');
  await panel.click('add-paste');
  assert.equal(field('source-list').children.length, 2);
  await panel.click('footer-import');
  assert.equal(panel.calls.filter(item => item.name === 'panel_import').length, 0);
});

test('Orca sends the displayed text once and keeps the server-selected project for history', async t => {
  const launches = [];
  let release;
  const panel = await createPanel(t, { bos: idleBos(async () => []), serverOptions: {
    orcaLauncher: async input => {
      launches.push(input);
      if (launches.length === 1) await new Promise(resolve => { release = resolve; });
      return { session_id: 'chat-' + launches.length, worktree: 'path:demo', delivery: 'journaled', mode: 'structured', added: false };
    },
  } });
  const field = id => panel.elements.get(id);
  const project = join(panel.fixture.root, '测试 Orca');
  await panel.input('root', project);
  await panel.input('requirement-id', 'MIX-007');
  await panel.input('requirement-title', '只在原项目执行');
  await panel.click('choose-files');
  await panel.click('preview');
  await panel.click('import');
  await panel.change('prompt-template', 'orca-standard');
  const prompt = field('prompt-preview').value + '\n\n仅此一次 "quoted" & $value  ';
  assert.ok(prompt.includes('--agent qoder'));
  await panel.input('prompt-preview', prompt);
  assert.equal(launches.length, 0);
  assert.equal(field('orca-send').disabled, false);
  const pending = panel.click('orca-send');
  await panel.click('orca-send');
  await waitFor(() => release, 'Orca receives launch');
  assert.equal(launches.length, 1);
  assert.equal(launches[0].prompt, prompt);
  assert.equal(launches[0].root, await realpath(project));
  release();
  await pending;
  assert.match(field('orca-status').textContent, /chat-1/);
  await panel.click('orca-send');
  assert.equal(launches.length, 1);

  await panel.click('clear-panel');
  assert.equal(field('orca-send-row').hidden, true);
  await panel.input('requirement-title', '不要串用新标题');
  await panel.click('search-requirements');
  const row = field('requirement-results').children[0];
  await row.children.find(e => e.textContent === '重新生成提示词').emit('click');
  assert.equal(launches.length, 1);
  await panel.input('prompt-preview', '  ');
  assert.equal(field('orca-send').disabled, true);
  await panel.click('prompt-reset');
  await panel.click('orca-send');
  assert.equal(launches[1].root, launches[0].root);
  assert.match(launches[1].prompt, /只在原项目执行/);
  assert.doesNotMatch(launches[1].prompt, /不要串用新标题/);
  await panel.input('root', join(project, 'other'));
  await panel.click('orca-send');
  assert.equal(launches.length, 2);
});

test('Orca app-only ticket rejects forged paths, deleted packages and replay of uncertain launches', async t => {
  const launches = [];
  const panel = await createPanel(t, { bos: idleBos(async () => []), serverOptions: {
    orcaLauncher: async input => {
      launches.push(input);
      if (launches.length === 1) throw new Error('Orca 未就绪');
      throw Object.assign(new Error('回执丢失'), { uncertain: true });
    },
  } });
  const { fixture, calls } = panel;
  const send = args => fixture.call('panel_send_orca', args);
  await panel.input('root', fixture.root);
  await panel.click('create-empty');
  const pkg = calls.find(c => c.name === 'panel_import').response.work_package;
  const args = { ticket: pkg.orca_ticket, prompt: 'demo' };
  assert.ok(args.ticket);
  assert.equal((await send({ ...args, root: fixture.root })).isError, true);
  assert.equal((await send({ ...args, ticket: 'dc0837e6-bdfc-435b-b589-083206ffec3b' })).structuredContent.status, 'failed');
  for (const prompt of [' ', 'x\0y', 'z'.repeat(24001)]) {
    assert.equal((await send({ ...args, prompt })).structuredContent.status, 'failed');
  }
  assert.equal(launches.length, 0);
  await panel.click('orca-send');
  assert.match(panel.elements.get('orca-status').textContent, /未就绪/);
  assert.equal(panel.elements.get('orca-send').disabled, false);
  await panel.click('orca-send');
  assert.equal(panel.elements.get('orca-send').disabled, true);
  assert.equal((await send(args)).structuredContent.status, 'unknown');
  assert.equal(launches.length, 2);
  const result = (await fixture.call('panel_list_requirements', { root: fixture.root })).structuredContent;
  await rm(join(pkg.dir, 'requirement.json'));
  assert.equal((await send({ ...args, ticket: result.items[0].orca_ticket })).structuredContent.status, 'failed');
  assert.equal(launches.length, 2);
});

test('template selection, custom edits and history stay bound to the selected package', async t => {
  const panel = await createPanel(t, { bos: idleBos(async () => []) });
  const { elements, fixture, calls } = panel;
  const field = id => elements.get(id);
  const preview = () => field('prompt-preview').value;
  const project = join(fixture.root, 'template-project');
  const realProject = join(await realpath(fixture.root), 'template-project');
  await panel.input('root', project);
  await panel.input('requirement-id', '1234');
  await panel.input('requirement-title', '测试 {{executor}} $&');
  await panel.input('requirement-prompt', '原始说明');
  await panel.click('choose-files');
  await panel.click('preview');
  await panel.click('import');
  const imported = calls.find(c => c.name === 'panel_import').response;
  const dir = imported.work_package.dir;
  assert.equal(await realpath(project), realProject);
  assert.equal(imported.root, realProject);
  assert.ok(dir.startsWith(realProject + sep), dir);
  assert.ok(preview().includes(dir));
  const original = await readFile(join(dir, '修改说明.md'), 'utf8');
  for (const id of ['orca-standard', 'orca-review', 'orca-parallel', 'orca-team']) {
    await panel.change('prompt-template', id);
    assert.ok(preview().includes('$orchestration') && preview().includes('--agent qoder'));
    assert.equal(preview().includes('--agent dsh'), ['orca-review', 'orca-team'].includes(id));
    assert.ok(preview().includes('1234 · 测试 {{executor}} $&'));
    const lines = preview().split('\n');
    assert.ok(lines.includes('项目目录：' + realProject), preview());
    assert.ok(lines.includes('需求目录：' + dir), preview());
  }
  await panel.click('prompt-edit');
  assert.ok(field('prompt-body').value.includes('{{requirement_dir}}'));
  assert.ok(!field('prompt-body').value.includes(dir));
  await panel.input('prompt-name', '本地测试');
  await panel.input('prompt-body', '{{requirement_id}} / {{requirement_title}} / {{requirement_dir}} / {{project_dir}}');
  await panel.click('prompt-save');
  assert.equal(field('prompt-editor').open, false, field('prompt-editor-note').textContent);
  const custom = field('prompt-template').value;
  assert.match(custom, /^custom-/);
  const first = '1234 / 测试 {{executor}} $& / ' + dir + ' / ' + realProject;
  assert.equal(preview(), first);
  await panel.click('clear-panel');
  assert.equal(preview(), '');
  assert.equal(field('prompt-copy').disabled, true);
  await panel.input('requirement-id', '9876');
  await panel.input('requirement-title', '第二条');
  await panel.click('create-empty');
  assert.match(preview(), /^9876 \/ 第二条 /);
  assert.ok(!preview().includes(dir));
  await panel.input('requirement-search', '1234');
  await panel.click('search-requirements');
  const history = field('requirement-results').children[0];
  await history.children.find(e => e.textContent === '重新生成提示词').emit('click');
  assert.equal(preview(), first);
  assert.equal(field('requirement-title').value, '第二条');
  await panel.input('prompt-preview', '临时编辑');
  const fieldPreview = field('prompt-preview');
  let selection;
  fieldPreview.select = () => { selection = fieldPreview.value; };
  await panel.click('prompt-copy');
  assert.equal(selection, '临时编辑');
  assert.match(field('prompt-status').textContent, /Ctrl\+C/);
  await panel.click('prompt-reset');
  assert.equal(preview(), first);
  await panel.click('prompt-edit');
  await panel.input('prompt-body', '继续 {{requirement_dir}}');
  await panel.click('prompt-save');
  assert.equal(field('prompt-template').value, custom);
  assert.equal(preview(), '继续 ' + dir);
  await panel.click('prompt-edit');
  await panel.click('prompt-delete');
  assert.equal(field('prompt-editor').open, true);
  await panel.click('prompt-delete');
  assert.equal(field('prompt-template').value, 'general');
  assert.equal(await readFile(join(dir, '修改说明.md'), 'utf8'), original);
  assert.equal(calls.filter(c => c.name === 'panel_import').length, 2);
  await panel.input('root', join(fixture.root, 'other'));
  assert.equal(preview(), '');
  assert.equal(field('requirement-results').children.length, 0);
});

test('panel clear removes drafts, BOS state, sources, preview and results while preserving project path and rules', async t => {
  const deferredQueries = new Map();
  let holdPreview = false;
  let resolvePreview;
  const bos = idleBos(args => new Promise(resolve => deferredQueries.set(args.id, resolve)));
  const panel = await createPanel(t, {
    bos,
    intercept({ name, invoke }) {
      if (name === 'panel_preview' && holdPreview) return new Promise(resolve => { resolvePreview = resolve; });
      return invoke();
    },
  });
  const { elements, fixture } = panel;
  const project = join(fixture.root, '保留项目');
  await panel.input('root', project);
  await panel.input('project-name', '保留项目');
  await panel.change('profile', 'flat');
  await panel.input('route-js', 'custom/js');
  await panel.change('cls-layout', 'fullname');
  await panel.input('requirement-id', 'MANUAL-OLD');
  await panel.input('requirement-title', '旧标题');
  await panel.input('requirement-description', '旧描述');
  await panel.input('requirement-url', 'https://example.invalid/old');
  await panel.input('requirement-prompt', '旧提示词原文\n第二行');
  await panel.input('bos-id', '900');
  await panel.input('bos-tuser', '合成用户');
  await panel.input('bos-tgroup', '合成组');
  await panel.input('bos-title', '合成标题');
  await panel.click('choose-files');
  await panel.click('choose-attachments');
  await panel.click('paste-code');
  elements.get('paste-text').value = '粘贴草稿内容';
  elements.get('paste-filename').value = 'draft.js';
  await panel.click('add-paste');
  elements.get('paste-text').value = '未提交草稿';
  elements.get('paste-filename').value = 'draft2.js';
  assert.equal(elements.get('source-list').children.length, 2);
  assert.equal(elements.get('attachment-list').children.length, 1);
  assert.equal(elements.get('paste-box').hidden, false);

  const queryPromise = panel.click('bos-query');
  await waitFor(() => deferredQueries.has('900'), 'first BOS query');
  holdPreview = true;
  const previewPromise = panel.click('preview');
  await waitFor(() => Boolean(resolvePreview), 'preview request');
  assert.match(elements.get('bos-query-status').textContent, /正在查询 BOS/);

  await panel.click('clear-panel');
  assert.equal(elements.get('root').value, project);
  assert.equal(elements.get('project-name').value, '保留项目');
  assert.equal(elements.get('profile').value, 'flat');
  assert.equal(elements.get('route-js').value, 'custom/js');
  assert.equal(elements.get('cls-layout').value, 'fullname');
  for (const id of ['requirement-id', 'requirement-title', 'requirement-description', 'requirement-url', 'requirement-prompt',
    'bos-id', 'bos-tuser', 'bos-tgroup', 'bos-title', 'paste-filename', 'paste-text']) {
    assert.equal(elements.get(id).value, '', id);
  }
  assert.match(elements.get('bos-date').value, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(elements.get('bos-date2').value, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(elements.get('requirement-source').textContent, '手工填写');
  assert.equal(elements.get('switch-manual').hidden, true);
  assert.equal(elements.get('bos-results').children.length, 0);
  assert.equal(elements.get('bos-query-status').textContent, '');
  assert.equal(elements.get('bos-material-status').textContent, '');
  assert.equal(elements.get('source-list').children.length, 0);
  assert.equal(elements.get('attachment-list').children.length, 0);
  assert.equal(elements.get('source-count').textContent, '0 项');
  assert.equal(elements.get('source-empty').hidden, false);
  assert.equal(elements.get('paste-box').hidden, true);
  assert.equal(elements.get('preview-summary').textContent, '尚未预览。');
  assert.equal(elements.get('result').hidden, true);
  assert.equal(elements.get('result').children.length, 0);
  assert.equal(elements.get('import').disabled, true);
  assert.equal(elements.get('preview').disabled, false);
  assert.equal(elements.get('bos-cancel').hidden, true);
  assert.match(elements.get('status').textContent, /已清屏/);
  assert.match(elements.get('status').textContent, /已导入文件保持不变/);

  resolvePreview({
    preview_id: '00000000-0000-4000-8000-000000000000',
    plan: { items: [{ index: 0, kind: 'js', status: 'ready', destination: 'custom/js/draft.js' }], summary: { total: 1, ready: 1 }, work_package: { enabled: true, relative_dir: 'requirements/late' } },
  });
  deferredQueries.get('900')({
    items: [{ '需求号': 900, '标题': '迟到需求', '描述': '迟到描述', '操作时间': '2026-01-02 03:04:05', '附件': [] }],
    count: 1, total: 1, truncated: false,
  });
  await previewPromise;
  await queryPromise;
  assert.equal(elements.get('bos-results').children.length, 0);
  assert.equal(elements.get('bos-id').value, '');
  assert.equal(elements.get('requirement-id').value, '');
  assert.equal(elements.get('preview-summary').textContent, '尚未预览。');
  assert.equal(elements.get('import').disabled, true);
  assert.match(elements.get('status').textContent, /已清屏/);
  assert.equal(panel.calls.filter(call => call.name === 'panel_bos_collect').length, 0);

  await panel.input('bos-id', '901');
  const requery = panel.click('bos-query');
  await waitFor(() => deferredQueries.has('901'), 'second BOS query');
  deferredQueries.get('901')({
    items: [{
      '需求号': 901, '标题': '清屏后新需求', '描述': '新描述', '操作时间': '2026-01-05 06:07:08',
      '审批意见': '重新带入', '附件': [],
    }],
    count: 1, total: 1, truncated: false, truncated_items: [false],
  });
  await requery;
  const radio901 = elements.get('bos-results').children[0].children[0].children[0];
  await radio901.emit('change');
  await panel.click('bos-apply');
  assert.equal(elements.get('requirement-id').value, '901');
  assert.equal(elements.get('requirement-source').textContent, 'BOS · 901');
  assert.equal(elements.get('attachment-list').children.length, 1);
  assert.match(elements.get('attachment-list').textContent, /BOS原始记录-901\.json/);
  assert.equal(elements.get('source-list').children.length, 0);
  assert.equal(elements.get('root').value, project);
  holdPreview = false;
  await panel.click('preview');
  const previewRequest = panel.calls.filter(call => call.name === 'panel_preview').at(-1).args;
  assert.equal(previewRequest.requirement.id, '901');
  assert.deepEqual(previewRequest.sources.map(source => [source.role, source.filename]),
    [['attachment', 'BOS原始记录-901.json']]);
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);
});

test('panel explicit BOS apply archives full record, images and docx, keeps manual materials and isolates switched requirements', async t => {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url.startsWith(`${TRUSTED}101/`) && url.includes('image.png')) {
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url.startsWith(`${TRUSTED}102/`)) {
      let decoded = url;
      try { decoded = decodeURIComponent(url); } catch { /* keep raw */ }
      if (decoded.endsWith('需求说明.docx')) return new Response(DOCX, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    return new Response('archive-test-not-found', { status: 404 });
  };
  const bos = idleBos(async args => {
    if (args.id === '101') return { items: [recordA()], count: 1, total: 1, truncated: false, truncated_items: [false] };
    if (args.id === '102') return { items: [recordB()], count: 1, total: 1, truncated: false, truncated_items: [false] };
    return { items: [], count: 0, total: 0, truncated: false };
  });
  const panel = await createPanel(t, { bos, serverOptions: { bosMaterials: { fetchImpl } } });
  const { elements, fixture } = panel;
  const prompt = '补充说明原文\n保留 <b>不执行</b>';
  const project = join(fixture.root, '项目');
  await panel.input('root', project);
  await panel.input('requirement-prompt', prompt);
  await panel.click('choose-files');
  await panel.click('choose-attachments');
  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('attachment-list').children.length, 1);

  await panel.input('bos-id', '101');
  await panel.click('bos-query');
  assert.equal(fetched.length, 0, 'query itself never downloads');
  assert.equal(panel.calls.filter(call => call.name === 'panel_bos_collect').length, 0, 'query itself never stages materials');
  const resultText = elements.get('bos-results').textContent;
  for (const expected of ['101 · 截图需求 <b>标题</b>', '处理中', '审批意见', '同意，注意 <边界>', '附件', '操作时间', '截图需求', '需求号']) {
    assert.ok(resultText.includes(expected), expected);
  }
  assert.ok(panel.created.some(element => element.tagName === 'DETAILS'));
  assert.match(resultText, /查看全部字段/);
  assert.equal(panel.created.filter(element => element.tagName === 'SCRIPT').length, 0);

  const radioA = elements.get('bos-results').children[0].children[0].children[0];
  await radioA.emit('change');
  assert.equal(fetched.length, 0, 'selection itself never downloads');
  await panel.click('bos-apply');
  assert.equal(fetched.length, 1);
  assert.ok(fetched[0].startsWith(`${TRUSTED}101/image.png`));
  assert.equal(elements.get('requirement-id').value, '101');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('requirement-source').textContent, 'BOS · 101');
  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('attachment-list').children.length, 3);
  const attachmentsTextA = elements.get('attachment-list').textContent;
  assert.match(attachmentsTextA, /BOS原始记录-101\.json/);
  assert.match(attachmentsTextA, /image\.png/);
  assert.match(attachmentsTextA, /synthetic\.txt/);
  assert.match(elements.get('bos-material-status').textContent, /已加入 2 项 BOS 材料/);
  assert.doesNotMatch(elements.get('bos-material-status').className, /error/);
  assert.equal(elements.get('import').disabled, true);

  await panel.click('preview');
  const requestA = panel.calls.filter(call => call.name === 'panel_preview').at(-1).args;
  assert.equal(requestA.requirement.system, 'BOS');
  assert.equal(requestA.requirement.id, '101');
  assert.equal(requestA.requirement.prompt, prompt);
  assert.deepEqual(requestA.sources.map(source => [source.role, source.filename || null]),
    [['source', null], ['attachment', null], ['attachment', 'BOS原始记录-101.json'], ['attachment', 'image.png']]);
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);
  await panel.click('import');
  const importedA = panel.calls.filter(call => call.name === 'panel_import').at(-1).response;
  assert.equal(importedA.ok, true, elements.get('status').textContent);
  const dirA = importedA.work_package.dir;
  const filesA = (await readdir(join(dirA, 'attachments'))).sort();
  assert.deepEqual(filesA, ['BOS原始记录-101.json', 'image.png', 'synthetic.txt']);
  assert.deepEqual(await readFile(join(dirA, 'attachments/image.png')), PNG);
  assert.deepEqual(await readFile(join(dirA, 'attachments/synthetic.txt')), Buffer.from('synthetic attachment\n'));
  const snapshotA = JSON.parse(await readFile(join(dirA, 'attachments/BOS原始记录-101.json'), 'utf8'));
  assert.equal(snapshotA.kind, 'bos_raw_record');
  assert.equal(snapshotA.source, 'BOS');
  assert.equal(snapshotA.truncated, false);
  assert.equal(snapshotA.record['审批意见'], '同意，注意 <边界>');
  assert.deepEqual(snapshotA.record['附件'], []);
  assert.ok(snapshotA.record['描述'].includes('image.png'));
  assert.equal(await readFile(join(dirA, '修改说明.md'), 'utf8'), prompt);
  const requirementA = JSON.parse(await readFile(join(dirA, 'requirement.json'), 'utf8'));
  assert.equal(requirementA.requirement.system, 'BOS');
  assert.equal(requirementA.requirement.id, '101');

  await panel.input('bos-id', '102');
  await panel.click('bos-query');
  assert.equal(fetched.length, 1, 'second query itself never downloads');
  const resultTextB = elements.get('bos-results').textContent;
  for (const expected of ['102 · 文档需求', '附件', '需求说明.docx', '1024 字节', '合成上传人', '上传时间', '请按文档实施']) {
    assert.ok(resultTextB.includes(expected), expected);
  }
  const radioB = elements.get('bos-results').children[0].children[0].children[0];
  await radioB.emit('change');
  await panel.click('bos-apply');
  assert.equal(fetched.length, 2);
  assert.equal(elements.get('requirement-id').value, '102');
  assert.equal(elements.get('requirement-prompt').value, prompt);
  assert.equal(elements.get('source-list').children.length, 1);
  assert.equal(elements.get('attachment-list').children.length, 3);
  const attachmentsTextB = elements.get('attachment-list').textContent;
  assert.match(attachmentsTextB, /BOS原始记录-102\.json/);
  assert.match(attachmentsTextB, /需求说明\.docx/);
  assert.match(attachmentsTextB, /synthetic\.txt/);
  assert.doesNotMatch(attachmentsTextB, /image\.png/);
  assert.doesNotMatch(attachmentsTextB, /BOS原始记录-101\.json/);

  await panel.click('preview');
  const requestB = panel.calls.filter(call => call.name === 'panel_preview').at(-1).args;
  assert.equal(requestB.requirement.id, '102');
  assert.equal(requestB.requirement.prompt, prompt);
  assert.deepEqual(requestB.sources.map(source => [source.role, source.filename || null]),
    [['source', null], ['attachment', null], ['attachment', 'BOS原始记录-102.json'], ['attachment', '需求说明.docx']]);
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);
  await panel.click('import');
  const importedB = panel.calls.filter(call => call.name === 'panel_import').at(-1).response;
  assert.equal(importedB.ok, true, elements.get('status').textContent);
  const dirB = importedB.work_package.dir;
  assert.notEqual(dirB, dirA);
  const filesB = (await readdir(join(dirB, 'attachments'))).sort();
  assert.deepEqual(filesB, ['BOS原始记录-102.json', 'synthetic.txt', '需求说明.docx']);
  assert.deepEqual(await readFile(join(dirB, 'attachments/需求说明.docx')), DOCX);
  const snapshotB = JSON.parse(await readFile(join(dirB, 'attachments/BOS原始记录-102.json'), 'utf8'));
  assert.equal(snapshotB.record['审批意见'], '请按文档实施');
  assert.equal(snapshotB.record['附件'][0]['附件'], '需求说明.docx');
  assert.equal(snapshotB.record['附件'][0]['大小'], '1024 字节');
  assert.equal(snapshotB.record['附件'][0]['上传人'], '合成上传人');
  assert.equal(snapshotB.record['附件'][0]['上传时间'], '2026-01-03 04:05:06');
  assert.equal(await readFile(join(dirA, 'attachments/image.png')).then(bytes => bytes.equals(PNG)), true,
    'switching requirements leaves already imported files untouched');

  await panel.click('clear-panel');
  assert.equal(elements.get('requirement-id').value, '');
  assert.equal(elements.get('source-list').children.length, 0);
  assert.equal(elements.get('attachment-list').children.length, 0);
  assert.equal(elements.get('root').value, project);
  assert.equal(await readFile(join(dirA, 'attachments/image.png')).then(bytes => bytes.equals(PNG)), true,
    'clear never deletes imported files');
  assert.equal(await readFile(join(dirB, 'attachments/需求说明.docx')).then(bytes => bytes.equals(DOCX)), true);
});

test('panel reports failed downloads and truncation while allowing existing materials to import', async t => {
  const fetched = [];
  const recordC = {
    '需求号': 103,
    '标题': '失败与截断需求',
    '描述': `<img src="${TRUSTED}103/missing.png"><img src="http://xt.imedway.com/ylxt/FtpFile/103/untrusted.png">`,
    '操作时间': '2026-01-04 05:06:07',
    '审批意见': '下载失败也可先导入手工材料',
    '附件': [],
  };
  const bos = idleBos(async args => {
    if (args.id === '103') return { items: [recordC], count: 1, total: 1, truncated: true, truncated_items: [true] };
    return { items: [], count: 0, total: 0, truncated: false };
  });
  const fetchImpl = async url => {
    fetched.push(url);
    return new Response('missing', { status: 404 });
  };
  const panel = await createPanel(t, { bos, serverOptions: { bosMaterials: { fetchImpl } } });
  const { elements, fixture } = panel;
  const project = join(fixture.root, '失败项目');
  await panel.input('root', project);
  await panel.input('requirement-prompt', '保留手工提示');
  await panel.click('choose-attachments');
  await panel.input('bos-id', '103');
  await panel.click('bos-query');
  assert.match(elements.get('bos-results').textContent, /已截断/);
  assert.match(elements.get('bos-results').textContent, /此记录部分字段或列表/);
  assert.match(elements.get('bos-query-status').textContent, /结果已截断/);
  const radio = elements.get('bos-results').children[0].children[0].children[0];
  await radio.emit('change');
  await panel.click('bos-apply');
  assert.deepEqual(fetched, [`${TRUSTED}103/missing.png`]);
  assert.equal(elements.get('requirement-id').value, '103');
  assert.equal(elements.get('requirement-prompt').value, '保留手工提示');
  assert.equal(elements.get('attachment-list').children.length, 2);
  const materialStatus = elements.get('bos-material-status');
  assert.match(materialStatus.className, /error/);
  assert.match(materialStatus.textContent, /未收集/);
  assert.match(materialStatus.textContent, /HTTP 404/);
  assert.match(materialStatus.textContent, /可继续使用已有材料预览导入/);
  assert.match(materialStatus.textContent, /已截断/);
  assert.match(elements.get('attachment-list').textContent, /BOS原始记录-103\.json/);
  assert.match(elements.get('attachment-list').textContent, /synthetic\.txt/);

  await panel.click('preview');
  assert.equal(elements.get('import').disabled, false, elements.get('preview-summary').textContent);
  await panel.click('import');
  const imported = panel.calls.filter(call => call.name === 'panel_import').at(-1).response;
  assert.equal(imported.ok, true, elements.get('status').textContent);
  const attachments = join(imported.work_package.dir, 'attachments');
  assert.deepEqual((await readdir(attachments)).sort(), ['BOS原始记录-103.json', 'synthetic.txt']);
  assert.deepEqual(await readFile(join(attachments, 'synthetic.txt')), Buffer.from('synthetic attachment\n'));
  const snapshot = JSON.parse(await readFile(join(attachments, 'BOS原始记录-103.json'), 'utf8'));
  assert.equal(snapshot.truncated, true);
  assert.match(snapshot.note, /截断/);
  assert.equal(snapshot.record['审批意见'], '下载失败也可先导入手工材料');
});

test('late BOS collect response after clear never repopulates the panel', async t => {
  let releaseFetch;
  const fetchStarted = Promise.withResolvers();
  const fetchImpl = () => new Promise(resolve => {
    if (!releaseFetch) {
      releaseFetch = () => resolve(new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }));
      fetchStarted.resolve();
    }
  });
  const bos = idleBos(async args => ({
    items: [{ '需求号': 104, '标题': '迟到收集', '描述': `<img src="${TRUSTED}104/late.png">`, '操作时间': '2026-01-02 03:04:05', '附件': [] }],
    count: 1, total: 1, truncated: false,
  }));
  const panel = await createPanel(t, { bos, serverOptions: { bosMaterials: { fetchImpl } } });
  const { elements, fixture } = panel;
  await panel.input('root', join(fixture.root, '迟到项目'));
  await panel.input('bos-id', '104');
  await panel.click('bos-query');
  const radio = elements.get('bos-results').children[0].children[0].children[0];
  await radio.emit('change');
  const applying = panel.click('bos-apply');
  await fetchStarted.promise;
  await panel.click('clear-panel');
  releaseFetch();
  await applying;
  assert.equal(elements.get('requirement-id').value, '');
  assert.equal(elements.get('attachment-list').children.length, 0);
  assert.equal(elements.get('source-list').children.length, 0);
  assert.equal(elements.get('bos-material-status').textContent, '');
  assert.match(elements.get('status').textContent, /已清屏/);
});
