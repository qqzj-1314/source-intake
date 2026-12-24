import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import vm from 'node:vm';
import { createNative, fixture, waitFor, waitForPanelReady } from './helpers.mjs';

const PREFIX = '/source-exchange/v1';
const hex32 = seed => createHash('sha256').update(`panel-seed:${seed}`).digest('hex').slice(0, 32);
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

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
  getAttribute(name) { return this.attributes[name]; }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; void this.emit('close'); }
}

function collectInputs(node) {
  const result = [];
  if (node.tagName === 'INPUT') result.push(node);
  for (const child of node.children || []) result.push(...collectInputs(child));
  return result;
}

function encryptPayload(plain, key, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, encrypted, cipher.getAuthTag()]);
}

// Undici can leave unused keep-alive sockets open after a failed batch.
// Stop accepting first, then drain only this test server's connections.
function closeMock(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function createRemotePanel(t, { configured = true, tamperId = null, intercept } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'panel-remote-test-'));
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  const configPath = join(dir, 'remote-reader.json');

  const files = [
    { id: hex32('cls'), name: 'web.Demo.cls', plain: Buffer.from('Class web.Demo\n{\nMethod Hi() As %String { Quit "hi" }\n}\n') },
    { id: hex32('csp'), name: '/csp/his/test.csp', plain: Buffer.from('<html>测试</html>\n') },
    { id: hex32('js'), name: '/csp/his/test.js', plain: Buffer.from('var remoteJs = true;\r\n') },
    { id: hex32('css'), name: '样式.css', plain: Buffer.from('.a { color: red; }\n') },
  ];
  const manifest = {
    version: 1,
    session: hex32('session'),
    project: '模拟第一人民医院',
    environment: '联调环境',
    namespace: 'HIS',
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    files: files.map(f => ({ id: f.id, name: f.name, size: f.plain.length, sha256: sha256Hex(f.plain) })),
  };
  let activeManifest = manifest;
  let activeFiles = files;
  const fileRequests = [];
  const putRequests = [];
  const hostCalls = [];

  let serverHandle;
  let mockBaseUrl = '';
  if (configured) {
    const mock = createHttpServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end(); return; }
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        putRequests.push({ url: req.url, body: Buffer.concat(chunks) });
        res.writeHead(201);
        res.end('created');
        return;
      }
      if (req.url === `${PREFIX}/manifest`) {
        res.writeHead(200);
        res.end(encryptPayload(Buffer.from(JSON.stringify(activeManifest)), key, 'source-exchange/v1/manifest'));
        return;
      }
      const m = /\/files\/([0-9a-f]{32})\/([0-9a-f]{32})$/.exec(req.url || '');
      if (m) fileRequests.push({ session: m[1], id: m[2] });
      const item = m ? activeFiles.find(f => f.id === m[2]) : null;
      if (!item) { res.writeHead(404); res.end(); return; }
      let body = encryptPayload(item.plain, key, `source-exchange/v1/files/${activeManifest.session}/${item.id}`);
      if (item.id === tamperId) body[body.length - 1] ^= 1;
      res.writeHead(200);
      res.end(body);
    });
    mock.listen(0, '127.0.0.1');
    await once(mock, 'listening');
    mockBaseUrl = `http://127.0.0.1:${mock.address().port}${PREFIX}`;
    serverHandle = mock;
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ baseUrl: mockBaseUrl, readerToken: token, sharedKey: key.toString('base64') }), 'utf8');
  }

  const manualPath = join(dir, 'manual.js');
  await writeFile(manualPath, 'var manual = true;\n');
  const native = createNative({
    chooseFiles: () => ({ ok: true, canceled: false, paths: [manualPath] }),
  });
  const pendingCalls = new Set();
  const current = await fixture(t, {
    native,
    server: { remote: { configPath, tempDir: join(dir, 'remote-temp'), allowTestBaseUrl: true } },
    async beforeCleanup() {
      while (pendingCalls.size) await Promise.allSettled([...pendingCalls]);
      if (serverHandle) await closeMock(serverHandle);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  });

  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  const created = [];
  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    elements.set(match[1], new FakeElement('div', match[1]));
  }
  elements.get('conflict').value = 'skip';
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) {
      const node = new FakeElement(tagName);
      created.push(node);
      return node;
    },
  };
  const window = {
    sourceIntakeHost: {
      call(name, args = {}) {
        hostCalls.push({ name, args: JSON.parse(JSON.stringify(args)) });
        const invoke = async () => {
          const response = await current.call(name, args);
          if (response.isError) throw new Error(response.content?.[0]?.text || '工具错误');
          return response.structuredContent;
        };
        const request = Promise.resolve().then(() => intercept ? intercept({ name, args, invoke }) : invoke());
        pendingCalls.add(request);
        request.finally(() => pendingCalls.delete(request)).catch(() => {});
        return request;
      },
      onClose() {},
    },
  };
  vm.runInNewContext(source, {
    window, document, Intl, Date, Math, JSON, console, setTimeout, clearTimeout,
  });
  await waitForPanelReady(elements);
  const allText = () => [...elements.values()].map(el => `${el.textContent} ${el.value}`).join('\n');
  return {
    elements, created, allText, secretValues: [token, key.toString('base64')], manifest, files, dir,
    pendingCalls, fileRequests, hostCalls, putRequests,
    setBatch(nextManifest, nextFiles) { activeManifest = nextManifest; activeFiles = nextFiles; },
    async input(id, value) { const el = elements.get(id); el.value = value; await el.emit('input'); },
    async click(id) { await elements.get(id).emit('click'); },
    async settle() { await waitFor(() => pendingCalls.size === 0, 'pending host calls'); },
  };
}

test('unconfigured panel shows local file guidance and never exposes inputs for secrets', async t => {
  const panel = await createRemotePanel(t, { configured: false });
  await waitFor(() => panel.elements.get('remote-config-hint').textContent.includes('未配置远程拉取'), 'unconfigured hint');
  assert.match(panel.elements.get('remote-config-hint').textContent, /remote-reader\.json/);
  await panel.click('remote-refresh');
  assert.match(panel.elements.get('remote-status').textContent, /尚未配置远程拉取/);
  assert.equal(panel.elements.get('remote-controls').hidden, true);
  assert.equal(panel.elements.get('remote-pull').disabled, true);
});

test('panel remote flow supports search, multi-line match, checkbox toggle, pull, preview, clear and failure rollback', async t => {
  const panel = await createRemotePanel(t);
  await panel.settle();
  assert.ok(!panel.secretValues.some(secret => panel.allText().includes(secret)), 'panel never renders token or sharedKey');

  // Add a manual source first to verify original manual sources are preserved
  await panel.click('choose-files');
  assert.equal(panel.elements.get('source-count').textContent, '1 项');

  await panel.click('remote-refresh');
  const meta = panel.elements.get('remote-meta');
  assert.equal(meta.hidden, false);
  assert.match(meta.textContent, /模拟第一人民医院/);
  assert.match(meta.textContent, /联调环境/);
  assert.match(meta.textContent, /HIS/);
  assert.match(meta.textContent, /有效期至/);
  assert.ok(!panel.secretValues.some(secret => panel.allText().includes(secret)), 'manifest rendering never leaks credentials');

  // Name search filters visible checkboxes
  await panel.input('remote-search', '/csp/');
  assert.equal(collectInputs(panel.elements.get('remote-files')).length, 2);
  await panel.input('remote-search', '');

  // Multi-line match + checkbox toggle
  await panel.input('remote-match-input', `web.Demo.cls\n${panel.manifest.files[3].name}\n`);
  await panel.click('remote-match');
  assert.equal(panel.elements.get('remote-selected-count').textContent, '已选 2 项');
  const cspBox = collectInputs(panel.elements.get('remote-files')).find(box => box.getAttribute('data-remote-id') === panel.files[1].id);
  assert.ok(cspBox, 'checkbox rendered with remote id');
  cspBox.checked = true;
  await cspBox.emit('change');
  assert.equal(panel.elements.get('remote-selected-count').textContent, '已选 3 项');
  assert.equal(panel.elements.get('remote-pull').disabled, false);

  // Batch pull appends safe staged files and preserves manual source
  await panel.click('remote-pull');
  assert.equal(panel.elements.get('source-count').textContent, '4 项');
  assert.match(panel.elements.get('source-list').textContent, /远程拉取 · web\.Demo\.cls/);
  assert.match(panel.elements.get('source-list').textContent, /远程拉取 · \/csp\/his\/test\.csp/);
  assert.match(panel.elements.get('source-list').textContent, /manual\.js/);
  assert.equal(panel.elements.get('remote-selected-count').textContent, '已选 0 项');

  // Reuse normal HISUI preview pipeline
  const projectRoot = join(panel.dir, 'target-project');
  await panel.input('root', projectRoot);
  await panel.click('preview');
  assert.match(panel.elements.get('preview-summary').textContent, /共 4 项/);
  assert.match(panel.elements.get('preview-summary').textContent, /可导入 4/);

  // Clear panel resets remote UI and sources
  await panel.click('clear-panel');
  assert.equal(panel.elements.get('source-count').textContent, '0 项');
  assert.equal(panel.elements.get('remote-meta').hidden, true);
  assert.equal(panel.elements.get('remote-selected-count').textContent, '已选 0 项');
});

test('failed batch pull in panel reports error and adds zero remote items to sources', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'panel-remote-fail-'));
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  const configPath = join(dir, 'remote-reader.json');
  const files = [
    { id: hex32('ok'), name: 'ok.js', plain: Buffer.from('var ok = 1;\n') },
    { id: hex32('bad'), name: 'bad.js', plain: Buffer.from('var bad = 2;\n') },
  ];
  const manifest = {
    version: 1, session: hex32('session-fail'), project: '模拟医院', environment: '测试', namespace: 'NS',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    files: files.map(f => ({ id: f.id, name: f.name, size: f.plain.length, sha256: sha256Hex(f.plain) })),
  };
  const mock = createHttpServer((req, res) => {
    if (req.url === `${PREFIX}/manifest`) {
      res.writeHead(200);
      res.end(encryptPayload(Buffer.from(JSON.stringify(manifest)), key, 'source-exchange/v1/manifest'));
      return;
    }
    const m = /\/files\/[0-9a-f]{32}\/([0-9a-f]{32})$/.exec(req.url || '');
    const item = m ? files.find(f => f.id === m[1]) : null;
    if (!item) { res.writeHead(404); res.end(); return; }
    if (item.id === files[1].id) { res.writeHead(404); res.end(); return; }
    res.writeHead(200);
    res.end(encryptPayload(item.plain, key, `source-exchange/v1/files/${manifest.session}/${item.id}`));
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(async () => {
    await closeMock(mock);
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(configPath, JSON.stringify({
    baseUrl: `http://127.0.0.1:${mock.address().port}${PREFIX}`, readerToken: token, sharedKey: key.toString('base64'),
  }));

  // Reuse createRemotePanel structure with an intercept by building a custom fixture
  const current = await fixture(t, { server: { remote: { configPath, tempDir: join(dir, 'remote-temp'), allowTestBaseUrl: true } } });
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new FakeElement('div', match[1]));
  elements.get('conflict').value = 'skip';
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tagName) { return new FakeElement(tagName); },
  };
  const window = {
    sourceIntakeHost: {
      async call(name, args = {}) {
        const response = await current.call(name, args);
        if (response.isError) throw new Error(response.content?.[0]?.text || '工具错误');
        return response.structuredContent;
      },
      onClose() {},
    },
  };
  vm.runInNewContext(source, { window, document, Intl, Date, Math, JSON, console, setTimeout, clearTimeout });
  await waitForPanelReady(elements);
  await elements.get('remote-refresh').emit('click');
  await panelSelectAllAndPull(elements);
  assert.equal(elements.get('source-list').children.length, 0);
  assert.match(elements.get('status').textContent, /远程拉取失败，整批未加入/);
});

async function panelSelectAllAndPull(elements) {
  await elements.get('remote-select-filtered').emit('click');
  assert.equal(elements.get('remote-selected-count').textContent, '已选 2 项');
  await elements.get('remote-pull').emit('click');
}

function collectButtons(node) {
  const result = [];
  if (node.tagName === 'BUTTON') result.push(node);
  for (const child of node.children || []) result.push(...collectButtons(child));
  return result;
}

test('cross-hospital switch blocks mixed-session remote pull without deleting manual sources and records remoteSession metadata', async t => {
  const panel = await createRemotePanel(t);
  await panel.click('remote-refresh');
  await panel.input('remote-match-input', 'web.Demo.cls');
  await panel.click('remote-match');
  await panel.click('remote-pull');
  assert.equal(panel.elements.get('source-count').textContent, '1 项');
  await panel.click('choose-files');
  assert.equal(panel.elements.get('source-count').textContent, '2 项');

  // Switch cloud mock to a second hospital with a different session and project
  const filesB = [{ id: hex32('b-js'), name: 'b-hospital.js', plain: Buffer.from('var hospitalB = 1;\n') }];
  const manifestB = {
    version: 1, session: hex32('session-B'), project: '模拟第二人民医院', environment: '生产测试环境', namespace: 'HIS2',
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    files: [{ id: filesB[0].id, name: filesB[0].name, size: filesB[0].plain.length, sha256: sha256Hex(filesB[0].plain) }],
  };
  panel.setBatch(manifestB, filesB);
  await panel.click('remote-refresh');
  assert.match(panel.elements.get('remote-meta').textContent, /模拟第二人民医院/);
  assert.match(panel.elements.get('remote-status').textContent, /其他批次.*先删除|先删除.*其他批次/);
  assert.equal(panel.elements.get('source-count').textContent, '2 项', 'switching manifest never deletes old sources automatically');

  await panel.input('remote-match-input', 'b-hospital.js');
  await panel.click('remote-match');
  const fetchCallsBefore = panel.hostCalls.filter(c => c.name === 'panel_remote_fetch').length;
  await panel.click('remote-pull');
  assert.match(panel.elements.get('remote-status').textContent, /先删除该批远程来源或完成导入/);
  assert.match(panel.elements.get('remote-status').textContent, /不会删除手工来源/);
  assert.equal(panel.elements.get('source-count').textContent, '2 项');
  assert.equal(panel.hostCalls.filter(c => c.name === 'panel_remote_fetch').length, fetchCallsBefore, 'mixed-batch pull rejected before server call');
  assert.equal(panel.fileRequests.filter(r => r.session === manifestB.session).length, 0, 'no file download for second hospital while batch A remains');

  // User deletes ONLY the old batch remote item; manual source survives
  const remoteArticles = panel.elements.get('source-list').children.filter(node => node.textContent.includes('远程拉取 ·'));
  assert.equal(remoteArticles.length, 1);
  const removeBtn = collectButtons(remoteArticles[0]).find(btn => btn.textContent === '删除');
  await removeBtn.emit('click');
  assert.equal(panel.elements.get('source-count').textContent, '1 项');
  assert.match(panel.elements.get('source-list').textContent, /manual\.js/);
  assert.doesNotMatch(panel.elements.get('source-list').textContent, /远程拉取/);

  // Now hospital B can be pulled; only hospital B and manual sources go to preview
  await panel.click('remote-pull');
  assert.equal(panel.elements.get('source-count').textContent, '2 项', panel.elements.get('remote-status').textContent);
  assert.match(panel.elements.get('source-list').textContent, /b-hospital\.js/);
  assert.match(panel.elements.get('source-list').textContent, /模拟第二人民医院/);
  assert.doesNotMatch(panel.elements.get('source-list').textContent, /web\.Demo\.cls/);

  await panel.input('root', join(panel.dir, 'mixed-check-project'));
  await panel.click('preview');
  const previewCall = panel.hostCalls.filter(c => c.name === 'panel_preview').at(-1);
  assert.ok(previewCall, 'preview called');
  assert.equal(previewCall.args.sources.length, 2);
  assert.ok(!JSON.stringify(previewCall.args).includes('remoteSession'), 'internal remoteSession metadata is not forwarded to preview schema');
  assert.match(panel.elements.get('preview-summary').textContent, /可导入 2/);
});

test('panel allows pulling 201 remote files, keeps cross-batch guard, and re-validates pull response', async t => {
  const panel = await createRemotePanel(t);
  await panel.click('remote-refresh');

  // 201 remote files pulled in one batch without a 200 count cap
  const files201 = Array.from({ length: 201 }, (_, i) => ({
    id: hex32(`panel-many-${i}`), name: `web/F${i}.js`, plain: Buffer.from(`var f${i} = ${i};\n`),
  }));
  const manifest201 = {
    version: 1, session: hex32('session-201'), project: '模拟第一人民医院', environment: '联调环境', namespace: 'HIS',
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    files: files201.map(f => ({ id: f.id, name: f.name, size: f.plain.length, sha256: sha256Hex(f.plain) })),
  };
  panel.setBatch(manifest201, files201);
  await panel.click('remote-refresh');
  await panel.click('remote-select-filtered');
  assert.equal(panel.elements.get('remote-selected-count').textContent, '已选 201 项');
  await panel.click('remote-pull');
  assert.equal(panel.elements.get('source-count').textContent, '201 项', panel.elements.get('remote-status').textContent);

  // Cross-batch interception still blocks a different session even with 201 items present
  const otherFile = { id: hex32('other-b'), name: 'other.js', plain: Buffer.from('var other = 1;\n') };
  const manifestOther = {
    version: 1, session: hex32('session-other'), project: '另一家医院', environment: '生产', namespace: 'OTHER',
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    files: [{ id: otherFile.id, name: otherFile.name, size: otherFile.plain.length, sha256: sha256Hex(otherFile.plain) }],
  };
  panel.setBatch(manifestOther, [otherFile]);
  await panel.click('remote-refresh');
  await panel.input('remote-match-input', 'other.js');
  await panel.click('remote-match');
  await panel.click('remote-pull');
  assert.match(panel.elements.get('remote-status').textContent, /先删除该批远程来源或完成导入/);
  assert.equal(panel.elements.get('source-count').textContent, '201 项');

  // Post-await check rejects inconsistent returned item count without adding anything
  const tampered = await createRemotePanel(t, {
    intercept: async ({ name, invoke }) => {
      const result = await invoke();
      if (name === 'panel_remote_fetch') return { ...result, items: [...result.items, ...result.items] };
      return result;
    },
  });
  await tampered.click('remote-refresh');
  await tampered.input('remote-match-input', 'test.csp\ntest.js');
  await tampered.click('remote-match');
  await tampered.click('remote-pull');
  assert.equal(tampered.elements.get('source-list').children.length, 0);
  assert.match(tampered.elements.get('status').textContent, /整批未加入/);
});

test('panel send request UI prefills from manifest, sends deduplicated lines only on explicit click and reports errors', async t => {
  const panel = await createRemotePanel(t);
  assert.equal(panel.putRequests.length, 0);
  await panel.click('remote-refresh');
  assert.equal(panel.elements.get('remote-req-project').value, '模拟第一人民医院');
  assert.equal(panel.elements.get('remote-req-namespace').value, 'HIS');
  assert.equal(panel.putRequests.length, 0, 'expanding or refreshing never auto-sends request');

  await panel.input('remote-req-patterns', 'web.Demo.cls\nimedical/web/csp/dhcem*\nweb.Demo.cls\n');
  await panel.click('remote-req-send');
  assert.equal(panel.putRequests.length, 1);
  assert.match(panel.elements.get('remote-req-status').textContent, /已发送 2 行名称/);
  assert.match(panel.elements.get('remote-req-status').textContent, /手动接收/);

  await panel.input('remote-req-patterns', '../secret.js');
  await panel.click('remote-req-send');
  assert.match(panel.elements.get('remote-req-status').textContent, /发送需求清单失败/);
  assert.equal(panel.putRequests.length, 1, 'invalid pattern never reaches server PUT');

  const unconfigured = await createRemotePanel(t, { configured: false });
  await unconfigured.input('remote-req-project', '目标医院');
  await unconfigured.input('remote-req-namespace', 'HIS');
  await unconfigured.input('remote-req-patterns', 'a.js');
  await unconfigured.click('remote-req-send');
  assert.match(unconfigured.elements.get('remote-req-status').textContent, /失败|未配置/);
});
