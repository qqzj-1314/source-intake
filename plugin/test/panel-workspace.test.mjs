import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { normalizeBosRequirement } from '../bos-client.mjs';
import { DEFAULT_REMOTE_BASE_URL } from '../remote-reader.mjs';
import { SettingsStore } from '../settings.mjs';
import { createNative, fixture, waitFor, waitForPanelReady, writeLegacySettings } from './helpers.mjs';

const KEY_FOR_ROOT = value => String(value || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const hex32 = seed => createHash('sha256').update(`ws:${seed}`).digest('hex').slice(0, 32);
const TAB_IDS = ['requirement', 'remote', 'paste', 'code-preview', 'sources', 'attachments', 'rules', 'history', 'plan', 'prompts'];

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
    this.scrollTop = 0;
    this._text = '';
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this._classes(), ...names])].join(' '); },
      remove: (...names) => { this.className = this._classes().filter(c => !names.includes(c)).join(' '); },
      toggle: (name, force) => {
        const enabled = force ?? !this.classList.contains(name);
        if (enabled) this.classList.add(name); else this.classList.remove(name);
        return enabled;
      },
      contains: name => this._classes().includes(name),
    };
  }
  _classes() { return this.className.split(/\s+/).filter(Boolean); }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; this.childNodes = this.children; }
  appendChild(child) { this._text = ''; this.children.push(child); this.childNodes = this.children; return child; }
  append(...children) { for (const child of children) this.appendChild(child); }
  removeChild(child) { this.children = this.children.filter(item => item !== child); this.childNodes = this.children; return child; }
  addEventListener(name, callback) {
    const callbacks = this.listeners.get(name) || [];
    callbacks.push(callback);
    this.listeners.set(name, callbacks);
  }
  async emit(name, extra = {}) {
    const results = (this.listeners.get(name) || []).map(callback => callback({ target: this, currentTarget: this, preventDefault() {}, ...extra }));
    return Promise.all(results);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() {}
  select() {}
  setRangeText() {}
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; void this.emit('close'); }
}

function collectNodes(node, predicate) {
  if (!node) return [];
  const out = [];
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) out.push(...collectNodes(child, predicate));
  return out;
}

function encryptPayload(plain, key, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function makeRemoteBatch(count, seedLabel = 'a') {
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  const files = Array.from({ length: count }, (_, index) => {
    const plain = Buffer.from(`// remote ${index}\nvar remote_${index} = ${index};\n`, 'utf8');
    return {
      id: hex32(`${seedLabel}-file-${index}`),
      name: `imedical/web/csp/dhcem/very/long/hospital/module/path/Item${String(index).padStart(3, '0')}.csp`,
      plain,
      size: plain.length,
      sha256: createHash('sha256').update(plain).digest('hex'),
    };
  });
  const state = {
    key, token, files,
    manifest: {
      version: 1, session: hex32(`${seedLabel}-session`), project: '模拟长清单医院', environment: '联调', namespace: 'HIS',
      expiresAt: Math.floor(Date.now() / 1000) + 900,
      files: files.map(file => ({ id: file.id, name: file.name, size: file.size, sha256: file.sha256 })),
    },
    fileRequests: 0,
  };
  state.fetchImpl = async url => {
    if (url.endsWith('/manifest')) {
      return { status: 200, headers: { get: () => null }, arrayBuffer: async () => encryptPayload(Buffer.from(JSON.stringify(state.manifest)), key, 'source-exchange/v1/manifest') };
    }
    const match = /\/files\/([0-9a-f]{32})\/([0-9a-f]{32})$/.exec(url);
    state.fileRequests++;
    const item = match ? state.files.find(file => file.id === match[2]) : null;
    if (!item || match[1] !== state.manifest.session) return { status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
    return { status: 200, headers: { get: () => null }, arrayBuffer: async () => encryptPayload(item.plain, key, `source-exchange/v1/files/${state.manifest.session}/${item.id}`) };
  };
  return state;
}

async function createWorkspace(t, { nativeOverrides = {}, serverOptions = {}, remoteBatch, intercept, initialWidth = 1400, beforeStart, clock } = {}) {
  const remoteDir = await mkdtemp(join(tmpdir(), 'ws-remote-'));
  let remoteConfigPath;
  if (remoteBatch) {
    remoteConfigPath = join(remoteDir, 'remote-reader.json');
    await writeFile(remoteConfigPath, JSON.stringify({
      baseUrl: DEFAULT_REMOTE_BASE_URL, readerToken: remoteBatch.token, sharedKey: remoteBatch.key.toString('base64'),
    }));
  }
  const native = {
    clipboard: async () => ({ ok: true, kind: 'empty' }),
    chooseDirectory: async () => ({ ok: true, canceled: true, path: null }),
    chooseFiles: async () => ({ ok: true, canceled: true, paths: [] }),
    screenshot: async () => ({ ok: false }),
    ...nativeOverrides,
  };
  const fixtureServerOptions = {
    ...(remoteBatch ? { remote: { configPath: remoteConfigPath, tempDir: join(remoteDir, 'staged'), fetchImpl: remoteBatch.fetchImpl } } : {}),
    ...(clock ? { now: () => clock.now } : {}),
    ...serverOptions,
  };
  const pendingCalls = new Set();
  const current = await fixture(t, {
    native,
    server: fixtureServerOptions,
    async beforeCleanup() {
      while (pendingCalls.size) await Promise.allSettled([...pendingCalls]);
      await rm(remoteDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  });
  if (beforeStart) await beforeStart(current);

  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
    const tag = match[1].toLowerCase();
    const tagText = match[0];
    const node = new FakeElement(tag, match[2]);
    node.hidden = /\bhidden\b/.test(tagText);
    node.disabled = /\bdisabled\b/.test(tagText);
    node.checked = /\bchecked\b/.test(tagText);
    elements.set(match[2], node);
  }
  elements.get('conflict').value = 'skip';
  elements.get('profile').value = 'hisui';
  elements.get('cls-layout').value = 'package';
  elements.get('prompt-remember').checked = true;

  const windowListeners = new Map();
  const document = {
    documentElement: { style: {}, clientWidth: initialWidth },
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) { return new FakeElement(tagName); },
    execCommand() { return false; },
  };
  const calls = [];
  const closeCallbacks = [];
  const window = {
    innerWidth: initialWidth,
    addEventListener(name, cb) {
      const list = windowListeners.get(name) || [];
      list.push(cb);
      windowListeners.set(name, list);
    },
    removeEventListener() {},
    sourceIntakeHost: {
      call(name, args = {}) {
        const entry = { name, args: JSON.parse(JSON.stringify(args)) };
        calls.push(entry);
        const invoke = async () => {
          const response = await current.call(name, args);
          if (response.isError) throw new Error(response.content?.[0]?.text || '工具错误');
          return response.structuredContent;
        };
        const wrapped = Promise.resolve().then(() => intercept ? intercept({ name, args: entry.args, invoke }) : invoke());
        pendingCalls.add(wrapped);
        wrapped.finally(() => pendingCalls.delete(wrapped)).catch(() => {});
        return wrapped;
      },
      onClose(cb) { closeCallbacks.push(cb); },
    },
  };
  class PanelDate extends Date {
    static now() { return clock ? clock.now : Date.now(); }
  }
  vm.runInNewContext(`${normalizeBosRequirement.toString()}\n${source}`, {
    window, document, Intl, Date: PanelDate, Math, JSON, console, setTimeout, clearTimeout,
  });
  await waitForPanelReady(elements);

  const api = {
    current, elements, calls, pendingCalls, html, source, document, window, remoteDir,
    rootDir: current.root,
    hostCalls(name) { return calls.filter(entry => entry.name === name); },
    async input(id, value) { const el = elements.get(id); el.value = value; await el.emit('input'); },
    async change(id, value) { const el = elements.get(id); el.value = value; await el.emit('change'); },
    async click(id) { await elements.get(id).emit('click'); },
    findIn(rootId, attr, value) {
      return collectNodes(elements.get(rootId), node => node.getAttribute(attr) === value);
    },
    async clickProject(rootPath) {
      const key = KEY_FOR_ROOT(rootPath);
      const buttons = collectNodes(elements.get('project-list'), node => node.tagName === 'BUTTON' && node.getAttribute('data-project-key') === key);
      assert.ok(buttons.length, `project item exists for ${rootPath}`);
      await buttons[0].emit('click');
    },
    projectItems() {
      return elements.get('project-list').children.filter(node => node.className.includes('project-item'));
    },
    tabPanel(id) { return elements.get(`tab-panel-${id}`); },
    activeTabIds() { return TAB_IDS.filter(id => !api.tabPanel(id).hidden); },
    activeTabPanelId() {
      const open = api.activeTabIds();
      return open.length === 1 ? open[0] : (open.length ? open.join(',') : null);
    },
    openTabIds() {
      return elements.get('tab-list').children.filter(node => node.className.includes('tab-item')).map(node => node.getAttribute('data-tab-id'));
    },
    async openViaMenu(id) {
      await api.click('tab-add');
      const items = api.findIn('tab-menu', 'data-menu-tab', id);
      assert.ok(items.length, `menu item for ${id}`);
      await items[0].emit('click');
    },
    async closeTabById(id) {
      const buttons = collectNodes(elements.get('tab-list'), node => node.getAttribute('data-tab-close') === id);
      assert.ok(buttons.length, `close button for ${id}`);
      await buttons[0].emit('click');
    },
    async resize(width) {
      window.innerWidth = width;
      document.documentElement.clientWidth = width;
      for (const cb of windowListeners.get('resize') || []) cb({ type: 'resize' });
    },
    async settle() { await waitFor(() => pendingCalls.size === 0, 'all pending host calls settled', { timeoutMs: 20000 }); },
  };
  return api;
}

async function clickTabOpen(api, id) {
  const buttons = collectNodes(api.elements.get('tab-list'), node => node.getAttribute('data-tab-open') === id);
  assert.ok(buttons.length, `open tab button ${id}`);
  await buttons[0].emit('click');
}

test('three-pane static contract removes 980px width cap and bounds all long lists with fixed bars', async () => {
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  assert.match(html, /main\{[^}]*max-width:none/);
  assert.doesNotMatch(html, /main\{[^}]*max-width:980px/);
  assert.match(html, /body\{[^}]*height:100dvh;overflow:hidden/);
  assert.match(html, /\.workspace\{[^}]*grid-template-columns:264px minmax\(0,1fr\) 304px/);
  assert.match(html, /\.workspace\.left-collapsed\{grid-template-columns:0 minmax\(0,1fr\) 304px\}/);
  assert.match(html, /\.workspace\.right-collapsed\{grid-template-columns:264px minmax\(0,1fr\) 0\}/);
  assert.match(html, /#remote-files\{[^}]*min-height:\d+px[^}]*max-height:100%;overflow-y:auto/);
  assert.match(html, /#source-list,#attachment-list\{max-height:\d+px;overflow-y:auto/);
  assert.match(html, /#bos-results,#requirement-results\{max-height:\d+px;overflow-y:auto/);
  assert.match(html, /\.app-footer\{flex:none/);

  const remoteFilesPos = html.indexOf('id="remote-files"');
  for (const controlId of ['id="remote-search"', 'id="remote-match"', 'id="remote-pull"', 'id="remote-selected-count"', 'id="remote-refresh"']) {
    assert.ok(html.indexOf(controlId) > 0 && html.indexOf(controlId) < remoteFilesPos, `${controlId} stays above the scrollable list`);
  }
  for (const id of ['left-pane', 'right-pane', 'project-search', 'project-list', 'project-add', 'project-add-dialog', 'project-add-root', 'project-add-name', 'project-add-cancel', 'project-add-confirm', 'project-add-browse',
    'tab-list', 'tab-add', 'tab-menu', 'tab-empty', 'tab-reopen-defaults', 'tree-root', 'tree-refresh', 'view-batch-btn', 'code-viewer', 'code-origin', 'code-batch-select', 'footer-preview-btn', 'footer-open-plan', 'footer-source-count']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  assert.doesNotMatch(html, /localStorage|navigator\.clipboard/);
});

test('228-item remote list keeps controls fixed, cross-filter counts, unpulled guard and one-click batch preview', async t => {
  const batch = makeRemoteBatch(228, 'long');
  const fullFiles = batch.manifest.files;
  const ws = await createWorkspace(t, { remoteBatch: batch });

  batch.manifest = { ...batch.manifest, session: hex32('empty-session'), files: [] };
  await ws.click('remote-refresh');
  assert.equal(collectNodes(ws.elements.get('remote-files'), node => node.tagName === 'INPUT').length, 0);
  assert.match(ws.elements.get('remote-files').textContent, /当前远程清单为空/);
  assert.equal(ws.elements.get('remote-pull').disabled, true);

  batch.manifest = { ...batch.manifest, session: hex32('long-session-2'), files: fullFiles };
  await ws.click('remote-refresh');
  assert.equal(ws.elements.get('remote-controls').hidden, false);
  assert.equal(collectNodes(ws.elements.get('remote-files'), node => node.tagName === 'INPUT').length, 228);
  assert.equal(ws.elements.get('remote-pull').disabled, true);
  assert.equal(ws.elements.get('view-batch-btn').disabled, true);

  const previewBefore = ws.hostCalls('panel_fs_read').length;
  const unpulledButton = ws.findIn('remote-files', 'data-remote-preview', batch.files[0].id)[0];
  assert.ok(unpulledButton.textContent.includes('未拉取'));
  await unpulledButton.emit('click');
  assert.match(ws.elements.get('remote-status').textContent, /尚未拉取/);
  assert.equal(ws.hostCalls('panel_fs_read').length, previewBefore, 'unpulled manifest item never reads file content');
  assert.equal(batch.fileRequests, 0, 'unpulled preview never downloads remote file');

  const titleNodes = collectNodes(ws.elements.get('remote-files'), node => node.getAttribute('title') === batch.files[10].name);
  assert.equal(titleNodes.length, 1, 'full long path available via title attribute');

  const expectedFilter = batch.files.filter(file => file.name.toLowerCase().includes('item01')).length;
  await ws.input('remote-search', 'Item01');
  assert.equal(collectNodes(ws.elements.get('remote-files'), node => node.tagName === 'INPUT').length, expectedFilter);
  await ws.click('remote-select-filtered');
  assert.equal(ws.elements.get('remote-selected-count').textContent, `已选 ${expectedFilter} 项`);

  await ws.input('remote-search', 'Item220');
  assert.equal(ws.elements.get('remote-selected-count').textContent, `已选 ${expectedFilter} 项`, 'selection count persists across filter changes');
  const filteredBox = collectNodes(ws.elements.get('remote-files'), node => node.tagName === 'INPUT')[0];
  filteredBox.checked = true;
  await filteredBox.emit('change');
  assert.equal(ws.elements.get('remote-selected-count').textContent, `已选 ${expectedFilter + 1} 项`);

  await ws.input('remote-match-input', `${batch.files[5].name}\n${batch.files[6].name}\n`);
  await ws.click('remote-match');
  assert.match(ws.elements.get('remote-status').textContent, /多行匹配命中/);
  await ws.click('remote-clear-selection');
  assert.equal(ws.elements.get('remote-selected-count').textContent, '已选 0 项', 'clear resets count even with active filter');

  ws.elements.get('remote-files').scrollTop = 640;
  await ws.input('remote-search', '');
  assert.equal(ws.elements.get('remote-files').scrollTop, 640, 'list scroll position preserved across re-render');

  const fiveNames = batch.files.slice(0, 5).map(file => file.name).join('\n');
  await clickTabOpen(ws, 'remote');
  await ws.input('remote-match-input', fiveNames);
  await ws.click('remote-match');
  assert.equal(ws.elements.get('remote-selected-count').textContent, '已选 5 项');
  await ws.click('remote-pull');
  assert.equal(ws.elements.get('source-count').textContent, '5 项');
  assert.equal(ws.elements.get('remote-selected-count').textContent, '已选 0 项');
  assert.equal(ws.activeTabPanelId(), 'remote', 'pull success stays on remote tab without stealing focus');
  assert.equal(ws.elements.get('content-preview').open, false);
  assert.equal(ws.elements.get('view-batch-btn').disabled, false);
  assert.match(ws.elements.get('view-batch-btn').textContent, /5/);
  assert.equal(ws.elements.get('remote-files').scrollTop, 640);

  await ws.click('view-batch-btn');
  assert.equal(ws.activeTabPanelId(), 'code-preview');
  assert.equal(ws.elements.get('code-origin').textContent, '暂存文件');
  assert.equal(ws.elements.get('code-batch-select').children.length, 5);
  await waitFor(() => ws.elements.get('code-viewer').textContent.includes('var remote_0 = 0;'), 'batch first file preview loaded');
  await ws.change('code-batch-select', '2');
  await waitFor(() => ws.elements.get('code-viewer').textContent.includes('var remote_2 = 2;'), 'batch third file preview');
  assert.equal(ws.elements.get('source-count').textContent, '5 项', 'code preview never adds to import sources');

  await clickTabOpen(ws, 'remote');
  await ws.input('remote-match-input', batch.files.slice(5, 25).map(file => file.name).join('\n'));
  await ws.click('remote-match');
  await ws.click('remote-pull');
  assert.equal(ws.elements.get('source-count').textContent, '25 项');
  await ws.click('view-batch-btn');
  await waitFor(() => ws.elements.get('code-batch-select').children.length === 25, '25-item batch preview selector');
});

test('left sidebar lists >9 saved projects with canonical dedupe and same-name distinction; add dialog cancel and uncreated rules', async t => {
  const base = await mkdtemp(join(tmpdir(), 'ws-proj-list-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const settingsDir = join(base, 'settings');
  const store = new SettingsStore({ dir: settingsDir });
  const roots = [];
  for (let index = 0; index < 11; index++) {
    const projectRoot = join(base, `parent-${index}`, index < 2 ? '同名目录' : `目录${index}`);
    roots.push(projectRoot);
    await store.saveProject({ root: projectRoot, project_name: index < 2 ? '同名系统' : `项目${index}` });
  }
  await writeLegacySettings(settingsDir, {
    recent_roots: [roots[0].replace(/\//g, '\\').toUpperCase(), roots[1]],
    projects: { [KEY_FOR_ROOT(roots[0])]: { root: roots[0], project_name: '旧重复项目' } },
  });
  const legacyBefore = await readFile(join(settingsDir, 'settings.json'), 'utf8');

  const ws = await createWorkspace(t, { serverOptions: { settingsDir } });
  assert.equal(ws.projectItems().length, 11, 'all 11 projects listed despite recent_roots cap 8 and legacy duplicate');

  const sameNameItems = ws.projectItems().filter(item => collectNodes(item, n => n.className === 'project-item-name').some(n => n.textContent.startsWith('同名系统')));
  assert.equal(sameNameItems.length, 2);
  const labels = sameNameItems.map(item => item.children[0].textContent);
  assert.notEqual(labels[0], labels[1], 'same-name projects get distinct display labels');
  assert.notEqual(sameNameItems[0].getAttribute('data-project-key'), sameNameItems[1].getAttribute('data-project-key'));

  await ws.input('project-search', `parent-10`);
  assert.equal(ws.projectItems().length, 1);
  assert.match(ws.projectItems()[0].textContent, /项目10/);
  await ws.input('project-search', '');
  assert.equal(ws.projectItems().length, 11);

  const panelSettingsPath = join(settingsDir, 'panel-settings.json');
  const settingsBeforeCancel = await readFile(panelSettingsPath, 'utf8');
  const rootBeforeAdd = ws.elements.get('root').value;
  await ws.click('project-add');
  assert.equal(ws.elements.get('project-add-dialog').open, true);
  await ws.input('project-add-root', join(base, 'cancelled-proj'));
  await ws.input('project-add-name', '取消项目');
  await ws.click('project-add-cancel');
  assert.equal(ws.elements.get('project-add-dialog').open, false);
  assert.equal(await readFile(panelSettingsPath, 'utf8'), settingsBeforeCancel, 'cancel writes nothing');
  assert.match(ws.elements.get('project-notice').textContent, /取消/);
  assert.equal(ws.elements.get('root').value, rootBeforeAdd, 'cancel does not switch current project');

  // Browse button inside dialog fills path but does not save until confirm.
  const browseTarget = join(base, 'browsed-dir');
  ws.window.sourceIntakeHost; // host call routes to server native
  await ws.click('project-add');
  const callsBeforeBrowse = ws.hostCalls('panel_save_settings').length;
  // Default native cancels directory dialog; verify dialog note updates and path untouched.
  await ws.click('project-add-browse');
  assert.match(ws.elements.get('project-add-note').textContent, /已取消目录选择/);
  assert.equal(ws.elements.get('project-add-root').value, '');
  await ws.click('project-add-cancel');
  assert.equal(ws.hostCalls('panel_save_settings').length, callsBeforeBrowse);

  const missingRoot = join(base, 'never-created');
  await ws.click('project-add');
  await ws.input('project-add-name', '未建目录项目');
  await ws.input('project-add-root', missingRoot);
  await ws.click('project-add-confirm');
  await waitFor(() => !ws.elements.get('project-add-dialog').open && ws.elements.get('root').value === missingRoot, 'add dialog confirm switches project');
  assert.equal(ws.projectItems().length, 12);
  assert.match(ws.elements.get('project-notice').textContent, /目录尚未创建/);
  assert.match(ws.elements.get('project-notice').textContent, /预览不会创建/);
  await assert.rejects(access(missingRoot), { code: 'ENOENT' }, 'adding project never creates directory on disk');
  assert.equal(await readFile(join(settingsDir, 'settings.json'), 'utf8'), legacyBefore, 'legacy settings never rewritten');
  void browseTarget;
});

test('project switching A->B->A isolates drafts and invalidates plans; rapid switch and slow responses never cross projects', async t => {
  const base = await mkdtemp(join(tmpdir(), 'ws-isolation-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rootA = join(base, '项目A');
  const rootB = join(base, '项目B');
  const sourceA = join(base, 'source-a.js');
  const sourceB = join(base, 'source-b.js');
  await mkdir(rootA, { recursive: true });
  await mkdir(rootB, { recursive: true });
  await writeFile(sourceA, 'var fromA = 1;\n');
  await writeFile(sourceB, 'var fromB = 2;\n');

  const settingsDir = join(base, 'settings');
  const store = new SettingsStore({ dir: settingsDir });
  await store.saveProject({ root: rootA, project_name: '项目A', profile: 'hisui' });
  await store.saveProject({ root: rootB, project_name: '项目B', profile: 'hisui' });

  let releaseSlowBos;
  const slowBosGate = new Promise(resolve => { releaseSlowBos = resolve; });
  const bos = {
    status: () => ({ configured: true, connected: true }),
    async query(args) {
      if (args.id === '111') await slowBosGate;
      return { items: [{ '需求号': Number(args.id), '标题': `标题${args.id}`, '描述': '', '状态': '开发' }], count: 1, total: 1, truncated: false };
    },
    async close() {},
  };

  const ws = await createWorkspace(t, {
    serverOptions: { settingsDir, bos },
    nativeOverrides: {
      chooseFiles: async initial => ({ ok: true, canceled: false, paths: [initial.includes('项目A') ? sourceA : sourceB] }),
    },
    intercept: async ({ name, args, invoke }) => {
      if (name === 'panel_bos_query' && args.id === '111') return invoke();
      return invoke();
    },
  });

  await ws.clickProject(rootA);
  await ws.input('requirement-id', 'REQ-A');
  await ws.input('requirement-title', 'A需求标题');
  await ws.click('choose-files');
  assert.equal(ws.elements.get('source-count').textContent, '1 项');
  await ws.click('paste-code');
  await ws.input('paste-text', '未提交A草稿文本');
  await ws.input('paste-filename', 'draft-a.js');
  await ws.change('profile', 'flat');
  await ws.input('bos-id', '222');
  await ws.click('preview');
  await waitFor(() => ws.elements.get('import').disabled === false, 'project A preview ready');

  await ws.clickProject(rootB);
  assert.equal(ws.elements.get('root').value, rootB);
  assert.equal(ws.elements.get('requirement-id').value, '');
  assert.equal(ws.elements.get('source-count').textContent, '0 项');
  assert.equal(ws.elements.get('paste-text').value, '');
  assert.equal(ws.elements.get('profile').value, 'hisui');
  assert.equal(ws.elements.get('import').disabled, true, 'B has no A preview');

  await ws.input('requirement-id', 'REQ-B');
  await ws.input('requirement-title', 'B需求标题');
  await ws.click('choose-files');
  assert.equal(ws.elements.get('source-count').textContent, '1 项');
  assert.match(ws.elements.get('source-list').textContent, /source-b\.js/);

  await ws.clickProject(rootA);
  assert.equal(ws.elements.get('root').value, rootA);
  assert.equal(ws.elements.get('requirement-id').value, 'REQ-A');
  assert.equal(ws.elements.get('requirement-title').value, 'A需求标题');
  assert.equal(ws.elements.get('source-count').textContent, '1 项');
  assert.match(ws.elements.get('source-list').textContent, /source-a\.js/);
  assert.doesNotMatch(ws.elements.get('source-list').textContent, /source-b\.js/);
  assert.equal(ws.elements.get('paste-text').value, '未提交A草稿文本', 'uncommitted paste draft restored per project');
  assert.equal(ws.elements.get('paste-filename').value, 'draft-a.js');
  assert.equal(ws.elements.get('profile').value, 'flat', 'per-project route edit retained');
  assert.equal(ws.elements.get('bos-id').value, '222', 'BOS input isolated and restored');
  assert.equal(ws.elements.get('import').disabled, true, 'A previous preview plan invalidated by switching');

  const importCallsBefore = ws.hostCalls('panel_import').length;
  await ws.click('import');
  assert.equal(ws.hostCalls('panel_import').length, importCallsBefore, 'stale preview cannot be imported after switching back');

  // Slow BOS query started in A resolves after switching to B: must not pollute B.
  await ws.input('bos-id', '111');
  const pendingQuery = ws.click('bos-query');
  await waitFor(() => ws.elements.get('bos-query-status').textContent.includes('正在查询 BOS'), 'BOS query in flight');
  await ws.clickProject(rootB);
  assert.equal(ws.elements.get('requirement-title').value, 'B需求标题');
  releaseSlowBos();
  await pendingQuery;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ws.elements.get('root').value, rootB);
  assert.equal(ws.elements.get('requirement-title').value, 'B需求标题');
  assert.doesNotMatch(ws.elements.get('bos-results').textContent, /标题111/, 'late BOS result from A never renders into B');
});

test('busy import and remote pull protect project switching until batch finishes', async t => {
  const batch = makeRemoteBatch(2, 'busy');
  const base = await mkdtemp(join(tmpdir(), 'ws-busy-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rootA = join(base, '项目A');
  const rootB = join(base, '项目B');
  await mkdir(rootA, { recursive: true });
  await mkdir(rootB, { recursive: true });
  const settingsDir = join(base, 'settings');
  const store = new SettingsStore({ dir: settingsDir });
  await store.saveProject({ root: rootA, project_name: 'A' });
  await store.saveProject({ root: rootB, project_name: 'B' });

  let releaseImport;
  const importGate = new Promise(resolve => { releaseImport = resolve; });
  const ws = await createWorkspace(t, {
    remoteBatch: batch,
    serverOptions: { settingsDir },
    intercept: async ({ name, invoke }) => {
      if (name === 'panel_import') { await importGate; return invoke(); }
      return invoke();
    },
  });
  await ws.clickProject(rootA);
  await ws.click('choose-files'); // canceled, add text via paste instead
  await ws.click('paste-code');
  await ws.input('paste-text', 'var busyA = 1;');
  await ws.input('paste-filename', 'busy.js');
  await ws.click('add-paste');
  await ws.click('preview');
  await waitFor(() => ws.elements.get('import').disabled === false, 'preview enabled for busy test');

  const importPromise = ws.click('import');
  await waitFor(() => ws.hostCalls('panel_import').length === 1, 'panel_import started');
  await ws.clickProject(rootB);
  assert.equal(ws.elements.get('root').value, rootA, 'project switch blocked during import');
  assert.match(ws.elements.get('status').textContent, /阻止项目切换|已保护当前批次/);
  releaseImport();
  await importPromise;
  await ws.settle();

  // Slow remote fetch blocks project switch too.
  let releaseFetch;
  const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
  const ws2 = await createWorkspace(t, {
    remoteBatch: batch,
    serverOptions: { settingsDir },
    intercept: async ({ name, invoke }) => {
      if (name === 'panel_remote_fetch') { await fetchGate; return invoke(); }
      return invoke();
    },
  });
  await ws2.click('remote-refresh');
  await ws2.input('remote-match-input', batch.files[0].name);
  await ws2.click('remote-match');
  const pullPromise = ws2.click('remote-pull');
  await waitFor(() => ws2.hostCalls('panel_remote_fetch').length === 1, 'remote fetch started');
  await ws2.clickProject(rootB);
  assert.notEqual(ws2.elements.get('root').value, rootB, 'project switch blocked during remote fetch');
  assert.match(ws2.elements.get('status').textContent, /阻止项目切换|已保护当前批次/);
  releaseFetch();
  await pullPromise;
  assert.match(ws2.elements.get('source-count').textContent, /1 项/);
});

test('tabs open, locate, close-hide without losing input/scroll, close-all recovery, and pane collapse/width adaptation', async t => {
  const ws = await createWorkspace(t, { initialWidth: 1400 });
  assert.deepEqual(ws.openTabIds(), ['requirement', 'remote', 'paste', 'code-preview']);
  assert.equal(ws.activeTabPanelId(), 'requirement');

  await ws.click('tab-add');
  assert.equal(ws.elements.get('tab-menu').hidden, false);
  const menuLabels = ws.elements.get('tab-menu').children.map(node => node.textContent).join('|');
  for (const label of ['来源清单', '需求附件', '目录规则', '已有需求', '预览与导入', 'AI 提示词', '关联需求', '拉取代码', '粘贴代码', '代码预览']) {
    assert.ok(menuLabels.includes(label), menuLabels);
  }

  await ws.openViaMenu('sources');
  assert.equal(ws.activeTabPanelId(), 'sources');
  assert.deepEqual(ws.openTabIds(), ['requirement', 'remote', 'paste', 'code-preview', 'sources']);

  await ws.openViaMenu('sources');
  assert.equal(ws.openTabIds().filter(id => id === 'sources').length, 1, 'already-open menu item locates instead of duplicating');

  await clickTabOpen(ws, 'requirement');
  await ws.input('requirement-title', '页签草稿保留');
  ws.elements.get('tab-panel-requirement').scrollTop = 155;
  await ws.openViaMenu('paste');
  assert.equal(ws.elements.get('paste-box').hidden, false);
  await ws.input('paste-text', '页签内粘贴草稿');

  await ws.closeTabById('paste');
  assert.equal(ws.tabPanel('paste').hidden, true);
  assert.equal(ws.elements.get('paste-text').value, '页签内粘贴草稿', 'closing tab hides panel without clearing its input');
  await ws.openViaMenu('paste');
  assert.equal(ws.elements.get('paste-text').value, '页签内粘贴草稿');

  // Close paste again and reopen requirement -> inputs and scroll preserved.
  await ws.closeTabById('paste');
  await ws.closeTabById('sources');
  await clickTabOpen(ws, 'requirement');
  assert.equal(ws.elements.get('requirement-title').value, '页签草稿保留');
  assert.equal(ws.elements.get('tab-panel-requirement').scrollTop, 155);

  for (const id of ws.openTabIds().slice()) await ws.closeTabById(id);
  assert.deepEqual(ws.openTabIds(), []);
  assert.equal(ws.elements.get('tab-empty').hidden, false);
  assert.ok(ws.activeTabIds().length === 0);
  await ws.click('tab-reopen-defaults');
  assert.deepEqual(ws.openTabIds(), ['requirement', 'remote', 'paste', 'code-preview']);
  assert.equal(ws.elements.get('tab-empty').hidden, true);
  assert.equal(ws.elements.get('requirement-title').value, '页签草稿保留');

  // Manual pane collapse/expand.
  await ws.click('collapse-left');
  assert.equal(ws.elements.get('left-pane').hidden, true);
  await ws.click('toggle-left');
  assert.equal(ws.elements.get('left-pane').hidden, false);
  await ws.click('collapse-right');
  assert.equal(ws.elements.get('right-pane').hidden, true);
  await ws.click('toggle-right');
  assert.equal(ws.elements.get('right-pane').hidden, false);

  // Width adaptation: narrow right first, then left, and manual expand always available.
  await ws.resize(1050);
  assert.equal(ws.elements.get('right-pane').hidden, true);
  assert.equal(ws.elements.get('left-pane').hidden, false);
  await ws.resize(800);
  assert.equal(ws.elements.get('right-pane').hidden, true);
  assert.equal(ws.elements.get('left-pane').hidden, true);
  await ws.click('toggle-right');
  assert.equal(ws.elements.get('right-pane').hidden, false, 'right pane can be expanded even at narrow width');
  await ws.resize(1400);
  assert.equal(ws.elements.get('left-pane').hidden, false);
  assert.equal(ws.elements.get('right-pane').hidden, false);
});

test('read-only tree expands, pages, refreshes on demand and after import, and previews without touching import plan', async t => {
  const base = await mkdtemp(join(tmpdir(), 'ws-tree-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, 'tree-project');
  const outside = join(base, 'outside-secret');
  await mkdir(join(project, 'sub'), { recursive: true });
  await mkdir(join(project, 'many'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(project, 'sub', 'inner.js'), 'var treeInner = 42;\n');
  await writeFile(join(outside, 'secret.js'), 'var leaked = true;\n');
  await writeFile(join(project, 'binary.js'), Buffer.from('var x=1;\n\0\0\0\0'));
  await writeFile(join(project, 'huge.js'), Buffer.alloc(600 * 1024, 'a'));
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6s8AAAAASUVORK5CYII=', 'base64');
  await writeFile(join(project, 'pic.png'), PNG);
  for (let index = 0; index < 205; index++) {
    await writeFile(join(project, 'many', `f${String(index).padStart(3, '0')}.js`), `var n${index} = ${index};\n`);
  }
  let linked = false;
  try {
    await symlink(outside, join(project, 'escape-link'), 'junction');
    linked = true;
  } catch { linked = false; }

  const settingsDir = join(base, 'settings');
  const store = new SettingsStore({ dir: settingsDir });
  await store.saveProject({ root: project, project_name: '树项目' });
  const sourceFile = join(base, 'import-me.js');
  await writeFile(sourceFile, 'var importedTree = 1;\n');

  const ws = await createWorkspace(t, {
    serverOptions: { settingsDir },
    nativeOverrides: { chooseFiles: async () => ({ ok: true, canceled: false, paths: [sourceFile] }) },
  });
  await waitFor(() => ws.elements.get('tree-root').textContent.includes('sub'), 'initial tree root loaded');

  // Expand sub directory.
  await ws.findIn('tree-root', 'data-rel', 'sub')[0].emit('click');
  await waitFor(() => ws.findIn('tree-root', 'data-rel', 'sub/inner.js').length > 0, 'sub children loaded on expand');
  assert.equal(ws.findIn('tree-root', 'data-rel', 'sub')[0].getAttribute('aria-expanded'), 'true');

  // Big directory paginates at 200 then loads more.
  await ws.findIn('tree-root', 'data-rel', 'many')[0].emit('click');
  await waitFor(() => ws.findIn('tree-root', 'data-tree-more', 'many').length === 1, 'load-more button shown for large directory');
  assert.equal(ws.findIn('tree-root', 'data-rel', 'many').length, 1, 'dir node itself found once');
  const manyFileButtons = collectNodes(ws.elements.get('tree-root'), node => node.tagName === 'BUTTON' && String(node.getAttribute('data-rel') || '').startsWith('many/'));
  assert.equal(manyFileButtons.length, 200, 'first page renders 200 files');
  await ws.findIn('tree-root', 'data-tree-more', 'many')[0].emit('click');
  await waitFor(() => collectNodes(ws.elements.get('tree-root'), node => node.tagName === 'BUTTON' && String(node.getAttribute('data-rel') || '').startsWith('many/f')).length === 205, 'second page renders remaining 5 files');
  assert.equal(ws.findIn('tree-root', 'data-tree-more', 'many').length, 0);

  // Viewing tree file does not add sources or invalidate import plan.
  await ws.click('choose-files');
  await ws.click('preview');
  await waitFor(() => ws.elements.get('import').disabled === false, 'import plan ready before tree browse');
  await ws.findIn('tree-root', 'data-rel', 'sub/inner.js')[0].emit('click');
  await waitFor(() => ws.elements.get('code-viewer').textContent.includes('var treeInner = 42;'), 'tree file preview loaded');
  assert.equal(ws.activeTabPanelId(), 'code-preview');
  assert.equal(ws.elements.get('code-origin').textContent, '本地文件');
  assert.equal(ws.elements.get('import').disabled, false, 'viewing tree file does not invalidate preview');
  assert.match(ws.elements.get('source-count').textContent, /^1 项$/, 'viewing tree file does not add to import sources');

  // Image preview in code-preview tab.
  await ws.findIn('tree-root', 'data-rel', 'pic.png')[0].emit('click');
  await waitFor(() => ws.elements.get('code-image-wrap').hidden === false, 'tree image preview shown');
  assert.match(ws.elements.get('code-image').src, /^data:image\/png;base64,/);

  // Binary and oversized file errors surface cleanly.
  await ws.findIn('tree-root', 'data-rel', 'binary.js')[0].emit('click');
  await waitFor(() => !ws.elements.get('code-error').hidden && /二进制/.test(ws.elements.get('code-error').textContent), 'binary preview error shown');
  await ws.findIn('tree-root', 'data-rel', 'huge.js')[0].emit('click');
  await waitFor(() => !ws.elements.get('code-error').hidden && /512 KiB/.test(ws.elements.get('code-error').textContent), 'oversized preview error shown');

  if (linked) {
    const linkNodes = collectNodes(ws.elements.get('tree-root'), node => node.getAttribute('data-rel') === 'escape-link');
    assert.equal(linkNodes.length, 1);
    assert.equal(linkNodes[0].disabled, true, 'escape junction rendered disabled in tree');
    assert.equal(ws.hostCalls('panel_fs_read').filter(c => String(c.args.relative_path || '').includes('escape-link')).length, 0);
  }

  // Manual refresh picks up newly created file while keeping expanded directory open.
  await writeFile(join(project, 'sub', 'added-later.js'), 'var later = 1;\n');
  await ws.click('tree-refresh');
  await waitFor(() => ws.findIn('tree-root', 'data-rel', 'sub/added-later.js').length === 1, 'refresh shows new file in expanded dir');

  // Import writes new files and refreshes tree automatically.
  const fsListBeforeImport = ws.hostCalls('panel_fs_list').length;
  await ws.click('import');
  await waitFor(() => ws.elements.get('status').textContent.includes('导入完成'), 'import completed');
  await waitFor(() => ws.findIn('tree-root', 'data-rel', 'frontend').length === 1, 'tree shows imported frontend directory without manual refresh');
  assert.ok(ws.hostCalls('panel_fs_list').length > fsListBeforeImport);
});

test('expired manifest and cleaned staged files show explicit refresh or re-pull guidance in UI', async t => {
  const clock = { now: Date.now() };
  const base = await mkdtemp(join(tmpdir(), 'ws-expiry-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rootA = join(base, '项目A');
  const rootB = join(base, '项目B');
  await mkdir(rootA, { recursive: true });
  await mkdir(rootB, { recursive: true });
  const settingsDir = join(base, 'settings');
  const store = new SettingsStore({ dir: settingsDir });
  await store.saveProject({ root: rootB, project_name: 'B' });
  await store.saveProject({ root: rootA, project_name: 'A' });

  const batch = makeRemoteBatch(3, 'expiry');
  batch.manifest.expiresAt = Math.floor(clock.now / 1000) + 30;
  const ws = await createWorkspace(t, { remoteBatch: batch, clock, serverOptions: { settingsDir } });
  await clickTabOpen(ws, 'remote');
  await ws.click('remote-refresh');
  await ws.input('remote-match-input', batch.files[0].name);
  await ws.click('remote-match');
  await ws.click('remote-pull');
  assert.equal(ws.elements.get('source-count').textContent, '1 项');

  const sourcePreviewButtons = collectNodes(ws.elements.get('source-list'), node => node.tagName === 'BUTTON' && node.textContent === '查看原文');
  assert.equal(sourcePreviewButtons.length, 1, 'pulled source row exposes 查看原文 button');
  await sourcePreviewButtons[0].emit('click');
  await waitFor(() => ws.elements.get('code-viewer').textContent.includes('var remote_0 = 0;'), 'source list staged preview text');
  assert.equal(ws.elements.get('code-origin').textContent, '暂存文件');

  const { readdir } = await import('node:fs/promises');
  const stageRoot = join(ws.remoteDir, 'staged');
  for (const dir of await readdir(stageRoot)) await rm(join(stageRoot, dir), { recursive: true, force: true });
  await sourcePreviewButtons[0].emit('click');
  await waitFor(() => !ws.elements.get('code-error').hidden && /过期|清理|重新拉取/.test(ws.elements.get('code-error').textContent), 'expired staged preview error shown');
  assert.match(ws.elements.get('code-error').textContent, /重新拉取/);

  clock.now += 45 * 1000;
  await ws.clickProject(rootB);
  await ws.clickProject(rootA);
  assert.match(ws.elements.get('remote-status').textContent, /清单已过期/);
  assert.match(ws.elements.get('remote-status').textContent, /获取远程清单/);

  await ws.input('remote-search', '');
  await ws.click('remote-select-filtered');
  await ws.click('remote-pull');
  await waitFor(() => /获取远程清单.*重拉|重拉.*获取远程清单/.test(ws.elements.get('remote-status').textContent), 'expired pull prompts manifest refresh before retry');
  assert.equal(ws.elements.get('source-count').textContent, '1 项', 'expired pull never adds partial sources');
});


test('plugin panel A→B→A draft keeps its own baseProjectRevision and never overwrites another window update to A', async t => {
  const settingsDir = await mkdtemp(join(tmpdir(), 'ws-draft-base-'));
  t.after(() => rm(settingsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const seed = new SettingsStore({ dir: settingsDir });
  const rootA = join(settingsDir, 'projA');
  const rootB = join(settingsDir, 'projB');
  await seed.saveProject({ root: rootB, project_name: 'B-orig', profile: 'hisui', routes: { js: 'b/orig' } });
  await seed.saveProject({ root: rootA, project_name: 'A-orig', profile: 'hisui', routes: { js: 'a/orig' } });
  const otherStore = new SettingsStore({ dir: settingsDir });

  const ws = await createWorkspace(t, {
    serverOptions: { settingsDir },
    intercept: async ({ name, args, invoke }) => {
      if (name === 'panel_preview') {
        return { preview_id: '00000000-0000-4000-8000-000000000001', expires_at: '2099-01-01T00:00:00Z', plan: { root_exists: true, summary: { total: 1, ready: 1 }, items: [{ status: 'ready' }] } };
      }
      return invoke();
    },
  });
  await ws.settle();
  assert.equal(ws.elements.get('root').value.toLowerCase(), rootA.toLowerCase());
  await ws.input('project-name', 'A-draft');

  // Another SettingsStore instance updates project A on disk.
  await otherStore.saveProject({ root: rootA, project_name: 'A-other', profile: 'hisui', routes: { js: 'other/js' } });

  // Switch to B and save B-mine via preview auto-save.
  await ws.clickProject(rootB);
  await ws.input('project-name', 'B-mine');
  await ws.click('preview');
  await ws.settle();
  assert.equal(ws.elements.get('status').textContent.includes('预览完成') || ws.elements.get('status').textContent.includes('导入'), true, ws.elements.get('status').textContent);

  // Back to A: auto save from preview must be rejected by stale draft base and not overwrite A-other.
  await ws.clickProject(rootA);
  assert.equal(ws.elements.get('project-name').value, 'A-draft');
  await ws.click('preview');
  await ws.settle();
  await ws.click('preview');
  await ws.settle();
  let disk = await new SettingsStore({ dir: settingsDir }).load();
  const keyA = Object.keys(disk.projects).find(k => String(disk.projects[k].root).toLowerCase() === rootA.toLowerCase());
  assert.equal(disk.projects[keyA].project_name, 'A-other', 'stale A draft did not overwrite A-other');
  assert.match(ws.elements.get('status').textContent, /目录规则保存失败/);

  // Explicit user re-read of project rules adopts latest config and revision, then save works.
  await ws.click('reload-rules');
  await ws.settle();
  assert.equal(ws.elements.get('project-name').value, 'A-other');
  await ws.input('project-name', 'A-after-reload');
  await ws.click('preview');
  await ws.settle();
  disk = await new SettingsStore({ dir: settingsDir }).load();
  const keyB = Object.keys(disk.projects).find(k => String(disk.projects[k].root).toLowerCase() === rootB.toLowerCase());
  assert.equal(disk.projects[keyA].project_name, 'A-after-reload');
  assert.equal(disk.projects[keyB].project_name, 'B-mine', 'B saved change still preserved');
});
