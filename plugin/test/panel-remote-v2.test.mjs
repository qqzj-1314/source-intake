import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createNative, fixture, waitFor, waitForPanelReady } from './helpers.mjs';
import { sealV2, deriveV2Key, openV2, nameMatchesPatterns } from '../remote-v2-client.mjs';
import { startWeb } from '../web-server.mjs';

const ROUTE_ID = '0123456789abcdef';
const DEVICE_ID = '0123456789abcdef0123456789abcdef';

function sha256Hex(buf) { return createHash('sha256').update(buf).digest('hex'); }
function v1Seal(plain, key, aad) {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
}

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
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(n => n && !names.includes(n)).join(' '); },
      toggle: (name, force) => { const on = force ?? !this.classList.contains(name); return on ? (this.classList.add(name), true) : (this.classList.remove(name), false); },
      contains: name => this.className.split(/\s+/).includes(name),
    };
  }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; this.childNodes = this.children; }
  appendChild(child) { this._text = ''; this.children.push(child); return child; }
  append(...children) { for (const child of children) this.appendChild(child); }
  removeChild(child) { this.children = this.children.filter(c => c !== child); this.childNodes = this.children; return child; }
  addEventListener(name, cb) { const list = this.listeners.get(name) || []; list.push(cb); this.listeners.set(name, list); }
  async emit(name) { return Promise.all((this.listeners.get(name) || []).map(cb => cb({ target: this, currentTarget: this }))); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; void this.emit('close'); }
  querySelector() { return null; }
}

async function startMockRelay() {
  const routeKey = randomBytes(32);
  const requesterToken = randomBytes(32).toString('base64url');
  const v1Key = randomBytes(32);
  const v1Token = randomBytes(32).toString('base64');
  const v1Session = createHash('sha256').update('v1-session').digest('hex').slice(0, 32);
  const catalog = [
    { id: sha256Hex('f1').slice(0, 32), name: 'web.Demo.cls', data: Buffer.from('Class web.Demo\n{\n/// 自动导入测试\n}\n') },
    { id: sha256Hex('f2').slice(0, 32), name: '/csp/app/a.js', data: Buffer.from('// a1\n') },
    { id: sha256Hex('f3').slice(0, 32), name: '/csp/app/b.js', data: Buffer.from('// b2\n') },
    { id: sha256Hex('f4').slice(0, 32), name: 'Demo.Slow.cls', data: Buffer.from('Class Demo.Slow\n{\n}\n') },
  ];
  const tasks = new Map();
  let online = true;
  let slowReleased = false;
  let cancelCalls = 0;
  const polls = new Map();

  const server = createHttpServer(async (req, res) => {
    const sendJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const sendBin = (code, buf) => { res.writeHead(code, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length }); res.end(buf); };
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (p.startsWith('/source-exchange/v1/')) {
      if (req.headers.authorization !== 'Bearer ' + v1Token) return sendJson(403, { error: 'forbidden' });
      if (req.method === 'GET' && p === '/source-exchange/v1/manifest') {
        const manifest = {
          version: 1, session: v1Session, project: '手动医院', environment: '手动环境', namespace: 'HIS',
          expiresAt: Math.floor(Date.now() / 1000) + 900,
          files: catalog.slice(0, 2).map(f => ({ id: f.id, name: f.name, size: f.data.length, sha256: sha256Hex(f.data) })),
        };
        return sendBin(200, v1Seal(Buffer.from(JSON.stringify(manifest)), v1Key, 'source-exchange/v1/manifest'));
      }
      const fm = p.match(/^\/source-exchange\/v1\/files\/([0-9a-f]{32})\/([0-9a-f]{32})$/);
      if (fm) {
        const f = catalog.find(x => x.id === fm[2]);
        if (!f) return sendJson(404, {});
        return sendBin(200, v1Seal(f.data, v1Key, `source-exchange/v1/files/${v1Session}/${f.id}`));
      }
      return sendJson(404, {});
    }

    if (req.headers.authorization !== 'Bearer ' + requesterToken) return sendJson(403, { error: 'AUTH', message: 'bad token' });
    if (req.method === 'GET' && p === '/source-exchange/v2/route') {
      return sendJson(200, {
        route: { routeId: ROUTE_ID, hospital: '面板医院', campus: '总院', environment: '仿真环境', namespace: 'HIS', label: '面板路由', status: 'active', policySha256: 'a'.repeat(64) },
        devices: [{ deviceId: DEVICE_ID, name: '院内终端01', online, disabled: false }],
        online, serverTime: Math.floor(Date.now() / 1000),
      });
    }
    const putM = p.match(/^\/source-exchange\/v2\/tasks\/([0-9a-f]{32})$/);
    if (putM && req.method === 'PUT') {
      const taskId = putM[1];
      const nl = raw.indexOf(10);
      const meta = JSON.parse(raw.subarray(0, nl).toString('utf8'));
      assert.equal('patterns' in meta, false, 'client must not send plaintext patterns to cloud');
      const cipher = raw.subarray(nl + 1);
      const reqPlain = JSON.parse(openV2(cipher, deriveV2Key(routeKey, 'req'), `si-v2/req/${ROUTE_ID}/${DEVICE_ID}/${taskId}`).toString('utf8'));
      tasks.set(taskId, { meta, cipher, patterns: reqPlain.patterns, acked: false, resultCipher: null, outcome: null, status: undefined });
      return sendJson(201, { taskId, status: 'queued', expiresAt: meta.expiresAt, deviceOnline: online });
    }
    const getM = p.match(/^\/source-exchange\/v2\/tasks\/([0-9a-f]{32})(\/ack|\/result|\/cancel)?$/);
    if (getM) {
      const taskId = getM[1];
      const sub = getM[2] || '';
      const t = tasks.get(taskId);
      if (!t) return sendJson(404, { error: 'TASK_NOT_FOUND', message: '不存在' });
      if (sub === '/cancel') { cancelCalls++; return sendJson(200, { taskId, status: 'cancelled' }); }
      if (sub === '/ack' && req.method === 'POST') {
        t.acked = true;
        t.resultCipher = null;
        t.status = 'confirmed';
        return sendJson(200, { taskId, status: 'confirmed' });
      }
      if (sub === '/result' && req.method === 'GET') {
        if (!t.resultCipher) return sendJson(409, { error: 'RESULT_NOT_READY', message: 'not ready' });
        return sendBin(200, t.resultCipher);
      }
      if (!sub && req.method === 'GET') {
        const count = (polls.get(taskId) || 0) + 1;
        polls.set(taskId, count);
        const isSlow = t.patterns.includes('Demo.Slow.cls');
        if (t.status === undefined && count >= 2 && (!isSlow || slowReleased)) {
          const isFail = t.patterns.includes('Demo.Fail.cls');
          t.status = isFail ? 'failed' : 'succeeded';
          t.outcome = isFail ? 'failed' : 'ok';
          const selected = catalog.filter(f => nameMatchesPatterns(f.name, t.patterns));
          const inner = isFail
            ? { version: 2, kind: 'result', routeId: ROUTE_ID, deviceId: DEVICE_ID, taskId, namespace: 'HIS', ok: false, errorCode: 'SCOPE_DENIED', error: '类不在已获批白名单内（模拟策略拒绝）', files: [] }
            : { version: 2, kind: 'result', routeId: ROUTE_ID, deviceId: DEVICE_ID, taskId, namespace: 'HIS', ok: true, errorCode: null, error: null, files: selected.map(f => ({ name: f.name, size: f.data.length, sha256: sha256Hex(f.data), data: f.data.toString('base64') })) };
          const cipher = sealV2(deriveV2Key(routeKey, 'res'), `si-v2/res/${ROUTE_ID}/${DEVICE_ID}/${taskId}`, Buffer.from(JSON.stringify(inner)));
          t.resultCipher = cipher;
          t.resultSha256 = sha256Hex(cipher);
        }
        const st = t.status || 'queued';
        return sendJson(200, {
          taskId, routeId: ROUTE_ID, deviceId: DEVICE_ID, status: st,
          outcome: t.outcome || null, createdAt: 1, expiresAt: t.meta.expiresAt,
          hasResult: Boolean(t.resultCipher), resultSha256: t.resultSha256 || null, deviceOnline: online,
        });
      }
    }
    sendJson(404, { error: 'NOT_FOUND', message: 'no route' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    server, baseUrl: origin + '/source-exchange/v2', v1BaseUrl: origin + '/source-exchange/v1',
    routeKey, requesterToken, v1Key, v1Token, tasks,
    get cancelCalls() { return cancelCalls; },
    setOnline(v) { online = v; },
    releaseSlow(v = true) { slowReleased = v; },
    close() { return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); },
  };
}

async function createPanelV2(t, { withConfig = true, mock } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'panel-v2-test-'));
  const routesDir = join(dir, 'routes');
  await mkdir(routesDir, { recursive: true });
  if (withConfig && mock) {
    await writeFile(join(routesDir, ROUTE_ID + '.json'), JSON.stringify({
      version: 2, baseUrl: mock.baseUrl, routeId: ROUTE_ID, requesterToken: mock.requesterToken,
      routeKey: mock.routeKey.toString('base64'), label: '测试路由',
    }), 'utf8');
  }
  const v1ConfigPath = join(dir, 'remote-reader.json');
  await writeFile(v1ConfigPath, JSON.stringify({
    baseUrl: mock.v1BaseUrl, readerToken: mock.v1Token, sharedKey: mock.v1Key.toString('base64'),
  }), 'utf8');
  const manualPath = join(dir, 'manual.js');
  await writeFile(manualPath, 'var manual_v2_test = true;\n');
  const native = createNative({ chooseFiles: () => ({ ok: true, canceled: false, paths: [manualPath] }) });
  const current = await fixture(t, {
    native,
    server: {
      remote: { configPath: v1ConfigPath, allowTestBaseUrl: true, tempDir: join(dir, 'v1-staged') },
      remoteV2: { configDir: routesDir, allowTestBaseUrl: true, pollIntervalMs: 20, tempDir: join(dir, 'staged') },
    },
    async beforeCleanup() {
      await mock?.close().catch(() => {});
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  });
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new FakeElement('div', match[1]));
  elements.get('conflict').value = 'skip';
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement(tag); },
  };
  const hostCalls = [];
  const window = {
    sourceIntakeHost: {
      call(name, args = {}) {
        hostCalls.push({ name, args: JSON.parse(JSON.stringify(args)) });
        return current.call(name, args).then(r => {
          if (r.isError) throw new Error(r.content?.[0]?.text || '工具错误');
          return r.structuredContent;
        });
      },
      onClose() {},
    },
  };
  vm.runInNewContext(source, { window, document, Intl, Date, Math, JSON, console, setTimeout, clearTimeout });
  await waitForPanelReady(elements);
  await waitFor(() => elements.get('remote-v2-hint').textContent && !elements.get('remote-v2-hint').textContent.includes('正在读取'), 'v2 routes status loaded');
  return {
    elements, current, hostCalls, dir, manualPath,
    async input(id, value) { const el = elements.get(id); el.value = value; await el.emit('input'); },
    async click(id) { await elements.get(id).emit('click'); },
  };
}

test('unconfigured v2 pane shows guidance and manual mode switch remains available', async t => {
  const mock = await startMockRelay();
  const panel = await createPanelV2(t, { withConfig: false, mock });
  assert.equal(panel.elements.get('remote-v2-pane').hidden, false);
  assert.equal(panel.elements.get('remote-manual-pane').hidden, true);
  assert.match(panel.elements.get('remote-v2-hint').textContent, /未配置 v2 路由凭据/);
  await panel.click('remote-mode-manual');
  assert.equal(panel.elements.get('remote-manual-pane').hidden, false);
  assert.equal(panel.elements.get('remote-v2-pane').hidden, true);
});

test('browser repro regression: single pending remote batch (no stacking), imported batch replacement, preview/import/originals and secrets', async t => {
  const mock = await startMockRelay();
  const panel = await createPanelV2(t, { withConfig: true, mock });
  const allDomText = () => [...panel.elements.values()].map(el => `${el.textContent} ${el.value}`).join('\n');

  await waitFor(() => panel.elements.get('remote-v2-route-info').textContent.includes('仿真环境'), 'route info rendered');
  assert.match(panel.elements.get('remote-v2-online').textContent, /在线/);

  await panel.click('choose-files');
  const targetRoot = join(panel.dir, 'business-project');
  await mkdir(targetRoot, { recursive: true });
  await panel.input('root', targetRoot);

  // First order: web.Demo.cls + csp/app/a* -> 2 remote items + 1 manual = 3 total.
  await panel.input('remote-v2-patterns', 'web.Demo.cls\ncsp/app/a*');
  await panel.click('remote-v2-submit');
  await waitFor(() => panel.elements.get('source-list').children.length === 3, 'batch 1 received', { details: () => 'v2status=' + panel.elements.get('remote-v2-status').textContent });
  assert.equal(panel.elements.get('remote-v2-files').children.length, 2);
  assert.ok([...mock.tasks.values()].every(t => t.acked && t.resultCipher === null), 'cloud ciphertext confirmed-cleaned');
  assert.equal((await readdir(targetRoot, { recursive: true })).length, 0, 'nothing written to business project before import');

  // Second identical order before importing batch 1: must NOT stack (stays 2 remote + 1 manual = 3, no 2nd submit to cloud).
  await panel.input('remote-v2-patterns', 'web.Demo.cls\ncsp/app/a*');
  await panel.click('remote-v2-submit');
  assert.equal(panel.hostCalls.filter(c => c.name === 'panel_remote_v2_submit').length, 1, 'duplicate batch not submitted');
  assert.equal(panel.elements.get('source-list').children.length, 3);
  assert.equal(panel.elements.get('remote-v2-files').children.length, 2);
  assert.match(panel.elements.get('remote-v2-status').textContent, /批次隔离|未叠加/);
  assert.ok(!allDomText().includes(mock.requesterToken) && !allDomText().includes(mock.routeKey.toString('base64')));

  // Preview & import batch 1 -> business files and original backups written only now.
  await panel.click('preview');
  await waitFor(() => panel.elements.get('preview-summary').textContent.includes('可导入'), 'preview ready');
  assert.equal((await readdir(targetRoot, { recursive: true })).length, 0, 'preview still does not write');
  await panel.click('import');
  await waitFor(() => readdirSync(targetRoot).includes('.source-intake'), 'imported with snapshots');
  assert.doesNotMatch(panel.elements.get('status').textContent, /导入失败/, panel.elements.get('status').textContent);
  assert.ok((await readdir(targetRoot, { recursive: true })).some(p => String(p).endsWith('web.Demo.cls')));

  // After batch 1 imported, second order replaces old remote entries cleanly (1 manual + 1 new remote = 2 total, old a.js removed).
  await panel.input('remote-v2-patterns', 'web.Demo.cls');
  await panel.click('remote-v2-submit');
  await waitFor(() => panel.elements.get('source-list').children.length === 2, 'batch 2 replaced imported remote entries');
  assert.equal(panel.elements.get('remote-v2-files').children.length, 1);
  assert.match(panel.elements.get('source-list').textContent, /manual\.js/);
  assert.doesNotMatch(panel.elements.get('source-list').textContent, /csp\/app\/a\.js/);

  // Failure task surfaces exact error and adds nothing.
  await panel.click('clear-panel');
  await panel.input('remote-v2-patterns', 'Demo.Fail.cls');
  await panel.click('remote-v2-submit');
  await waitFor(() => panel.elements.get('remote-v2-status').textContent.includes('未成功'), 'failure surfaced');
  assert.match(panel.elements.get('remote-v2-status').className, /error/);
  assert.equal(panel.elements.get('source-list').children.length, 0);

  // Offline route info indicator.
  mock.setOnline(false);
  await panel.click('remote-v2-refresh-routes');
  await waitFor(() => panel.elements.get('remote-v2-online').textContent.includes('离线'), 'offline indicator');
});

test('two-way isolation between 1.2 manual pull and 2.0 unattended batch', async t => {
  {
    const mock = await startMockRelay();
    const panel = await createPanelV2(t, { withConfig: true, mock });
    await panel.input('remote-v2-patterns', 'web.Demo.cls');
    await panel.click('remote-v2-submit');
    await waitFor(() => panel.elements.get('source-list').children.length === 1, 'v2 batch in sources');
    await panel.click('remote-mode-manual');
    await panel.click('remote-refresh');
    await waitFor(() => panel.elements.get('remote-controls').hidden === false, 'v1 manifest loaded', { details: () => 'v1status=' + panel.elements.get('remote-status').textContent });
    await panel.click('remote-select-filtered');
    await panel.click('remote-pull');
    assert.equal(panel.hostCalls.filter(c => c.name === 'panel_remote_fetch').length, 0, 'v1 pull blocked by existing v2 batch');
    assert.match(panel.elements.get('remote-status').textContent, /其他批次|不同/);
    assert.equal(panel.elements.get('source-list').children.length, 1);
  }
  {
    const mock = await startMockRelay();
    const panel = await createPanelV2(t, { withConfig: true, mock });
    await panel.click('remote-mode-manual');
    await panel.click('remote-refresh');
    await waitFor(() => panel.elements.get('remote-controls').hidden === false, 'v1 manifest loaded', { details: () => 'v1status=' + panel.elements.get('remote-status').textContent });
    await panel.click('remote-select-filtered');
    await panel.click('remote-pull');
    await waitFor(() => panel.elements.get('source-list').children.length === 2, 'v1 batch in sources');
    await panel.click('remote-mode-v2');
    await panel.input('remote-v2-patterns', 'web.Demo.cls');
    await panel.click('remote-v2-submit');
    assert.equal(panel.hostCalls.filter(c => c.name === 'panel_remote_v2_submit').length, 0, 'v2 submit blocked by existing 1.2 batch');
    assert.equal(panel.elements.get('source-list').children.length, 2);
    assert.match(panel.elements.get('remote-v2-status').textContent, /批次隔离/);
  }
});

test('clear-panel and project switch prevent late async results from touching current sources', async t => {
  {
    const mock = await startMockRelay();
    const panel = await createPanelV2(t, { withConfig: true, mock });
    await panel.input('remote-v2-patterns', 'Demo.Slow.cls');
    await panel.click('remote-v2-submit');
    await waitFor(() => panel.hostCalls.filter(c => c.name === 'panel_remote_v2_wait').length >= 1, 'first wait call sent');
    await panel.click('clear-panel');
    mock.releaseSlow(true);
    await new Promise(r => setTimeout(r, 400));
    assert.equal(panel.elements.get('source-list').children.length, 0);
    assert.equal(panel.elements.get('remote-v2-status').textContent, '');
    assert.equal(panel.elements.get('remote-v2-progress').hidden, true);
  }
  {
    const mock = await startMockRelay();
    const panel = await createPanelV2(t, { withConfig: true, mock });
    await panel.input('root', join(panel.dir, 'projectA'));
    await panel.input('remote-v2-patterns', 'Demo.Slow.cls');
    await panel.click('remote-v2-submit');
    await waitFor(() => panel.hostCalls.filter(c => c.name === 'panel_remote_v2_wait').length >= 1, 'slow task tracking started');
    await panel.input('root', join(panel.dir, 'projectB'));
    mock.releaseSlow(true);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(panel.elements.get('source-count').textContent, '0 项', 'project B did not receive old project task sources');
    assert.doesNotMatch(panel.elements.get('remote-v2-status').textContent, /自动下载并校验通过/);
    assert.equal(panel.elements.get('remote-v2-progress').hidden, true, 'old project task progress not rendered into project B');
  }
});

test('stop tracking never claims cloud revocation, sends no cancel API, and ignores later result', async t => {
  const mock = await startMockRelay();
  const panel = await createPanelV2(t, { withConfig: true, mock });
  await panel.input('remote-v2-patterns', 'Demo.Slow.cls');
  await panel.click('remote-v2-submit');
  await waitFor(() => panel.elements.get('remote-v2-stop-wait').disabled === false, 'tracking active');
  await panel.click('remote-v2-stop-wait');
  assert.match(panel.elements.get('remote-v2-status').textContent, /未撤销云端任务/);
  assert.doesNotMatch(panel.elements.get('remote-v2-status').textContent, /已撤销/);
  assert.equal(mock.cancelCalls, 0, 'no cloud cancel/revoke API called by stop-tracking');
  mock.releaseSlow(true);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(panel.elements.get('source-list').children.length, 0);
  assert.equal(panel.elements.get('remote-v2-stop-wait').disabled, true);
});

test('local web UI exposes v2 status tool via shared server.mjs without returning keys', async t => {
  const mock = await startMockRelay();
  const dir = await mkdtemp(join(tmpdir(), 'web-v2-test-'));
  const routesDir = join(dir, 'routes');
  await mkdir(routesDir, { recursive: true });
  await writeFile(join(routesDir, ROUTE_ID + '.json'), JSON.stringify({
    version: 2, baseUrl: mock.baseUrl, routeId: ROUTE_ID, requesterToken: mock.requesterToken,
    routeKey: mock.routeKey.toString('base64'), label: 'web-route',
  }), 'utf8');
  const web = await startWeb({ remoteV2: { configDir: routesDir, allowTestBaseUrl: true }, settingsDir: join(dir, 'settings'), native: createNative() });
  try {
    const u = new URL(web.url);
    const headers = { origin: u.origin, authorization: 'Bearer ' + u.hash.slice(1), 'content-type': 'application/json' };
    const s = await fetch(u.origin + '/session', { method: 'POST', headers, body: '{}' });
    const { session } = await s.json();
    const r = await fetch(u.origin + '/rpc', { method: 'POST', headers, body: JSON.stringify({ session, name: 'panel_remote_v2_status', arguments: {} }) });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.structuredContent.configured, true);
    assert.equal(body.structuredContent.routes[0].environment, '仿真环境');
    const text = JSON.stringify(body);
    assert.ok(!text.includes(mock.requesterToken));
    assert.ok(!text.includes(mock.routeKey.toString('base64')));
  } finally {
    await web.close();
    await mock.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
