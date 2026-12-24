import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { once } from 'node:events';
import {
  DEFAULT_REMOTE_BASE_URL, MAX_FILE_BYTES, MAX_MANIFEST_PLAINTEXT, createRemoteReader,
  defaultRemoteConfigPath, validateRemoteBasename,
} from '../remote-reader.mjs';
import { previewArgs, fixture } from './helpers.mjs';

const PREFIX = '/source-exchange/v1';
const hex32 = seed => createHash('sha256').update(`seed:${seed}`).digest('hex').slice(0, 32);
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

function encryptPayload(plain, key, aad, nonce = randomBytes(12)) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, encrypted, cipher.getAuthTag()]);
}

async function startMockServer(t, handle) {
  const requests = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const entry = { method: req.method, url: req.url, auth: req.headers.authorization };
    requests.push(entry);
    try {
      await handle({ req, res, entry });
    } catch (error) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}${PREFIX}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { baseUrl, port, requests, server };
}

async function makeWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'source-intake-remote-test-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  const configPath = join(dir, '.source-intake', 'remote-reader.json');
  const writeConfig = async (overrides = {}) => {
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      baseUrl: '',
      readerToken: token,
      sharedKey: key.toString('base64'),
      ...overrides,
    }), 'utf8');
  };
  const tempRoot = join(dir, 'remote-temp');
  const tempRemoteDirs = async () => readdir(tempRoot).then(names => names.filter(name => name.startsWith('source-intake-remote-')).sort(), () => []);
  return { dir, tempRoot, key, token, configPath, writeConfig, tempRemoteDirs };
}

function buildFiles() {
  const contents = {
    cls: Buffer.from('Class web.Demo\n{\nMethod Greet() As %String { Quit "你好" }\n}\n', 'utf8'),
    csp: Buffer.from('\ufeff<html>中文\r\n</html>\r\n', 'utf8'),
    js: Buffer.from('\ufeff// 中文注释\r\nvar remoteValue = "中文值";\r\n', 'utf8'),
    css: Buffer.from('.panel { color: #333; }\r\n/* 中文注释 */\n', 'utf8'),
  };
  const entries = [
    { id: hex32('cls'), name: 'web.Demo.cls', plain: contents.cls },
    { id: hex32('csp'), name: '/csp/his/test.csp', plain: contents.csp },
    { id: hex32('js'), name: '/csp/his/test.js', plain: contents.js },
    { id: hex32('css'), name: '样式.css', plain: contents.css },
  ];
  const manifest = {
    version: 1,
    session: hex32('session-1'),
    project: '模拟协和医院',
    environment: '测试环境',
    namespace: 'HIS_DEMO',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    files: entries.map(item => ({ id: item.id, name: item.name, size: item.plain.length, sha256: sha256Hex(item.plain) })),
  };
  return { entries, manifest, manifestBytes: Buffer.from(JSON.stringify(manifest), 'utf8') };
}

function mockExchange(key, { manifest, entries }, token) {
  return async ({ req, res }) => {
    const authOk = req.headers.authorization === `Bearer ${token}`;
    if (!authOk) { res.writeHead(401); res.end('unauthorized'); return; }
    if (req.url === `${PREFIX}/manifest`) {
      if (manifest === null) { res.writeHead(404); res.end(); return; }
      const body = Buffer.isBuffer(manifest) ? manifest : Buffer.from(JSON.stringify(manifest));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(encryptPayload(body, key, 'source-exchange/v1/manifest'));
      return;
    }
    const match = /^\/source-exchange\/v1\/files\/([0-9a-f]{32})\/([0-9a-f]{32})$/.exec(req.url);
    if (match) {
      const [, session, id] = match;
      const item = entries.find(entry => entry.id === id && (!entry.session || entry.session === session));
      if (!item) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(encryptPayload(item.plain, key, `source-exchange/v1/files/${session}/${id}`));
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

function createTestReader(options) {
  return createRemoteReader({ allowTestBaseUrl: true, ...options });
}


test('config path default, unconfigured guidance and strict credential/baseUrl checks without leaking secrets', async t => {
  const ws = await makeWorkspace(t);
  assert.equal(defaultRemoteConfigPath(), join(homedir(), '.source-intake', 'remote-reader.json'));

  const reader = createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot });
  const status = await reader.status();
  assert.equal(status.configured, false);
  assert.equal(status.config_path, ws.configPath);
  assert.match(status.message, /remote-reader\.json/);
  const manifestResult = await reader.fetchManifest();
  assert.equal(manifestResult.configured, false);
  await assert.rejects(reader.fetchFiles({ session: hex32('s'), ids: [hex32('a')] }), /尚未加载|会话已变化/);

  const mock = await startMockServer(t, async ({ res }) => { res.writeHead(404); res.end(); });
  const secretKeyB64 = ws.key.toString('base64');
  const badConfigs = [
    { baseUrl: `${DEFAULT_REMOTE_BASE_URL}/`, readerToken: ws.token, sharedKey: secretKeyB64 },
    { baseUrl: 'http://175.24.204.222/source-exchange/v1', readerToken: ws.token, sharedKey: secretKeyB64 },
    { baseUrl: mock.baseUrl, readerToken: 'not-base64-secret-value', sharedKey: secretKeyB64 },
    { baseUrl: mock.baseUrl, readerToken: randomBytes(31).toString('base64'), sharedKey: secretKeyB64 },
    { baseUrl: mock.baseUrl, readerToken: ws.token, sharedKey: randomBytes(33).toString('base64') },
    { baseUrl: 'http://evil.example.test/source-exchange/v1', readerToken: ws.token, sharedKey: secretKeyB64 },
  ];
  for (const config of badConfigs) {
    await ws.writeConfig(config);
    const strictReader = createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot });
    await assert.rejects(strictReader.fetchManifest(), error => {
      assert.ok(error instanceof Error && error.message.length > 0);
      assert.ok(!error.message.includes(secretKeyB64));
      assert.ok(!error.message.includes('not-base64-secret-value'));
      return true;
    });
    const statusBad = await strictReader.status();
    assert.equal(statusBad.configured, false);
    if (typeof config.sharedKey === 'string') assert.ok(!JSON.stringify(statusBad).includes(config.sharedKey));
  }
  // Non-loopback URL rejected even in allowTestBaseUrl mode
  await ws.writeConfig({ baseUrl: 'http://192.0.2.10/source-exchange/v1' });
  await assert.rejects(createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot }).fetchManifest(), /baseUrl/);
  // Without allowTestBaseUrl, loopback mock URL is also rejected
  await ws.writeConfig({ baseUrl: mock.baseUrl });
  await assert.rejects(createRemoteReader({ configPath: ws.configPath }).fetchManifest(), /不受信任/);
  reader.close();
});

test('real fetch honors Bearer auth, exact URLs, AAD, no redirects, 404/409/410 and 401 handling', async t => {
  const ws = await makeWorkspace(t);
  const { entries, manifest } = buildFiles();
  const state = { manifest, entries, statusOverride: 0 };
  const mock = await startMockServer(t, async ({ req, res }) => {
    if (req.url === `${PREFIX}/redirect-target`) { res.writeHead(200); res.end('should never be fetched'); return; }
    if (state.statusOverride) { res.writeHead(state.statusOverride, { Location: `${mockBaseUrl}/redirect-target` }); res.end(); return; }
    return mockExchange(ws.key, state, ws.token)({ req, res });
  });
  const mockBaseUrl = mock.baseUrl;
  await ws.writeConfig({ baseUrl: mock.baseUrl });
  const reader = createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot });
  t.after(() => reader.close());

  const loaded = await reader.fetchManifest();
  assert.equal(loaded.session, manifest.session);
  assert.equal(loaded.project, '模拟协和医院');
  assert.equal(loaded.environment, '测试环境');
  assert.equal(loaded.namespace, 'HIS_DEMO');
  assert.equal(loaded.expires_at, manifest.expiresAt);
  assert.equal(loaded.files.length, 4);
  assert.deepEqual(mock.requests[0], { method: 'GET', url: `${PREFIX}/manifest`, auth: `Bearer ${ws.token}` });
  assert.ok(!JSON.stringify(loaded).includes(ws.token));

  // Redirect on manifest must not follow
  state.statusOverride = 302;
  await assert.rejects(reader.fetchManifest(), /重定向/);
  assert.equal(mock.requests.filter(item => item.url.endsWith('/redirect-target')).length, 0);
  // Stale session cannot fetch after failed refresh
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [manifest.files[0].id] }), /会话已变化/);

  for (const code of [401, 403, 409, 410]) {
    state.statusOverride = code;
    await assert.rejects(reader.fetchManifest(), error => !error.message.includes(ws.token));
  }
  state.statusOverride = 404;
  await assert.rejects(reader.fetchManifest(), /404/);

  // Wrong readerToken against mock -> 401
  await ws.writeConfig({ baseUrl: mock.baseUrl, readerToken: randomBytes(32).toString('base64') });
  state.statusOverride = 0;
  await assert.rejects(reader.fetchManifest(), /鉴权失败|401/);
});

test('manifest validation rejects expired, oversize, bad paths, wrong types, bad hashes and field overflows', async t => {
  const ws = await makeWorkspace(t);
  const base = buildFiles();
  let currentManifest = base.manifest;
  let manifestPlainOverride = null;
  const mock = await startMockServer(t, async ({ req, res }) => {
    if (req.url === `${PREFIX}/manifest`) {
      if (manifestPlainOverride) { res.writeHead(200); res.end(manifestPlainOverride); return; }
      res.writeHead(200);
      res.end(encryptPayload(Buffer.from(JSON.stringify(currentManifest)), ws.key, 'source-exchange/v1/manifest'));
      return;
    }
    res.writeHead(404); res.end();
  });
  await ws.writeConfig({ baseUrl: mock.baseUrl });
  const reader = createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot });
  t.after(() => reader.close());

  const clone = () => JSON.parse(JSON.stringify(base.manifest));
  const badMutations = [
    m => { m.version = 2; },
    m => { m.session = m.session.toUpperCase(); },
    m => { m.session = 'abc123'; },
    m => { m.expiresAt = Math.floor(Date.now() / 1000) - 1; },
    m => { m.expiresAt = 123.5; },
    m => { m.project = '医'.repeat(101); },
    m => { m.project = ''; },
    m => { m.project = '   '; },
    m => { m.project = ' 带首尾空格 '; },
    m => { m.environment = ''; },
    m => { m.environment = '   '; },
    m => { m.namespace = ''; },
    m => { m.namespace = ' \t '; },
    m => { m.environment = 'env\nbad'; },
    m => { m.namespace = 123; },
    m => { m.files[1].id = m.files[0].id; },
    m => { m.files[0].sha256 = m.files[0].sha256.toUpperCase(); },
    m => { m.files[0].size = -1; },
    m => { m.files[0].size = MAX_FILE_BYTES + 1; },
    m => { m.files = [0, 1, 2, 3, 4].map(i => ({ id: hex32(`big-${i}`), name: `f${i}.js`, size: MAX_FILE_BYTES, sha256: 'a'.repeat(64) })); },
    m => { m.files[0].name = '../evil.js'; },
    m => { m.files[0].name = '/csp/../../evil.js'; },
    m => { m.files[0].name = 'sub\\evil.js'; },
    m => { m.files[0].name = 'C:/temp/evil.js'; },
    m => { m.files[0].name = '/csp//evil.js'; },
    m => { m.files[0].name = 'evil.txt'; },
    m => { m.files[0].name = 'CON.js'; },
    m => { m.files[0].name = '.js'; },
    m => { m.files[0].name = 'te:st.js'; },
    m => { m.files[0].name = 'test.js:stream'; },
    m => { m.files[0].name = '/cs:p/test.js'; },
    m => { m.files[0].name = '/csp/dir./test.js'; },
    m => { m.files[0].name = '/csp/dir /test.js'; },
    m => { m.files[0].name = '/csp/di?r/test.js'; },
    m => { m.files[0].name = '/csp/dir|x/test.js'; },
    m => { m.files[0].name = '/csp/.hidden/test.js'; },
    m => { m.files[0].name = 'dir.name./test.js'; },
  ];
  for (let index = 0; index < badMutations.length; index++) {
    currentManifest = clone();
    badMutations[index](currentManifest);
    await assert.rejects(reader.fetchManifest(), error => {
      assert.ok(error instanceof Error);
      return true;
    }, `bad mutation index ${index}`);
  }
  // Boundary: 100-char project/env/namespace and exactly 4 MiB single file size accepted in manifest metadata
  currentManifest = clone();
  currentManifest.project = '医'.repeat(100);
  currentManifest.environment = 'e'.repeat(100);
  currentManifest.namespace = 'n'.repeat(100);
  currentManifest.files[0].size = MAX_FILE_BYTES;
  const boundary = await reader.fetchManifest();
  assert.equal(boundary.project.length, 100);

  // Manifest plaintext > 256 KiB is rejected before JSON parse
  const padded = Buffer.concat([Buffer.from(JSON.stringify(clone())), Buffer.alloc(MAX_MANIFEST_PLAINTEXT + 128, 0x20)]);
  manifestPlainOverride = encryptPayload(padded, ws.key, 'source-exchange/v1/manifest');
  await assert.rejects(reader.fetchManifest(), /大小上限/);

  assert.equal(validateRemoteBasename('ok.js'), 'ok.js');
  assert.equal(validateRemoteBasename('/csp/his/test.js'), 'test.js');
});

test('fetchFiles verifies exact ciphertext layout, sha256, size, isolated dirs and atomic cleanup on any failure', async t => {
  const ws = await makeWorkspace(t);
  const { entries, manifest } = buildFiles();
  const state = { manifest, entries, tamperId: null, wrongSizeId: null };
  const mock = await startMockServer(t, async ({ req, res }) => {
    const match = /\/files\/[0-9a-f]{32}\/([0-9a-f]{32})$/.exec(req.url || '');
    const item = match ? entries.find(entry => entry.id === match[1]) : null;
    if (item && item.id === state.tamperId) {
      const good = encryptPayload(item.plain, ws.key, `source-exchange/v1/files/${manifest.session}/${item.id}`);
      good[good.length - 1] ^= 0x01;
      res.writeHead(200); res.end(good); return;
    }
    if (item && item.id === state.wrongSizeId) {
      res.writeHead(200);
      res.end(encryptPayload(Buffer.concat([item.plain, Buffer.from('EXTRA')]), ws.key, `source-exchange/v1/files/${manifest.session}/${item.id}`));
      return;
    }
    return mockExchange(ws.key, state, ws.token)({ req, res });
  });
  await ws.writeConfig({ baseUrl: mock.baseUrl });
  const reader = createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot });
  t.after(() => reader.close());
  await reader.fetchManifest();

  const baselineTemp = await ws.tempRemoteDirs();
  // Two files sharing a basename in different virtual paths must not collide and must stay in isolated dirs
  const dupA = { id: hex32('dup-a'), name: '/a/same.js', plain: Buffer.from('var a = 1;\n') };
  const dupB = { id: hex32('dup-b'), name: '/b/same.js', plain: Buffer.from('var b = 2;\n') };
  entries.push(dupA, dupB);

  // Swap mock manifest to include dupA/dupB
  const originalManifest = manifest;
  const swapped = { ...originalManifest, files: [...originalManifest.files, ...[dupA, dupB].map(d => ({ id: d.id, name: d.name, size: d.plain.length, sha256: sha256Hex(d.plain) }))] };
  state.manifest = swapped;
  await reader.fetchManifest();

  const subset = [dupA.id, dupB.id, manifest.files[1].id];
  const fetched = await reader.fetchFiles({ session: manifest.session, ids: subset });
  assert.equal(fetched.items.length, 3);
  assert.equal(basename(fetched.items[0].path), 'same.js');
  assert.equal(basename(fetched.items[1].path), 'same.js');
  assert.notEqual(fetched.items[0].path, fetched.items[1].path);
  assert.notEqual(dirname(fetched.items[0].path), dirname(fetched.items[1].path));
  for (let i = 0; i < fetched.items.length; i++) {
    const expectedPlain = [...entries].find(item => item.id === subset[i]).plain;
    const onDisk = await readFile(fetched.items[i].path);
    assert.equal(Buffer.compare(onDisk, expectedPlain), 0, 'raw bytes preserved exactly');
  }
  const requestedPaths = mock.requests.filter(item => item.url.includes('/files/')).map(item => item.url);
  assert.ok(requestedPaths.every(url => subset.some(id => url.endsWith(id))), 'only selected ids are requested');
  assert.equal(requestedPaths.length, 3);

  // Restore manifest without dups for failure cases
  state.manifest = originalManifest;
  await reader.fetchManifest();

  // 1) Tampered ciphertext in 2nd item fails whole batch and removes staged temp dirs
  const beforeFail = await ws.tempRemoteDirs();
  state.tamperId = originalManifest.files[1].id;
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [originalManifest.files[0].id, originalManifest.files[1].id] }), /解密失败/);
  assert.deepEqual(await ws.tempRemoteDirs(), beforeFail, 'no leftover temp dir after tamper failure');
  state.tamperId = null;

  // 2) Wrong plaintext size rejected and cleaned
  state.wrongSizeId = originalManifest.files[0].id;
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [originalManifest.files[0].id] }), /密文长度|大小不符|大小上限/);
  assert.deepEqual(await ws.tempRemoteDirs(), beforeFail);
  state.wrongSizeId = null;

  // 3) Unknown id or wrong session never triggers a file HTTP request
  const countBefore = mock.requests.length;
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [hex32('not-in-manifest')] }), /不在当前远程清单/);
  await assert.rejects(reader.fetchFiles({ session: hex32('wrong-session'), ids: [originalManifest.files[0].id] }), /会话已变化/);
  assert.equal(mock.requests.length, countBefore);

  // 4) close() cleans successfully staged directories
  const batchDirs = [...new Set(fetched.items.map(item => dirname(dirname(item.path))))];
  await reader.close();
  for (const path of fetched.items.map(item => item.path)) {
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  }
  for (const dir of batchDirs) {
    await assert.rejects(readdir(dir), { code: 'ENOENT' });
  }
  assert.deepEqual(await ws.tempRemoteDirs(), baselineTemp);
});

test('sha256 mismatch, per-file 404, session switch mid-flight and expiry mid-flight abort batch and clean temp files', async t => {
  const ws = await makeWorkspace(t);
  const { entries, manifest } = buildFiles();
  const altManifest = { ...manifest, session: hex32('session-2') };
  let activeManifest = manifest;
  let failHashId = null;
  let missingId = null;
  let gate = null;
  const mock = await startMockServer(t, async ({ req, res }) => {
    if (req.url === `${PREFIX}/manifest`) {
      res.writeHead(200);
      res.end(encryptPayload(Buffer.from(JSON.stringify(activeManifest)), ws.key, 'source-exchange/v1/manifest'));
      return;
    }
    const match = /\/files\/([0-9a-f]{32})\/([0-9a-f]{32})$/.exec(req.url || '');
    if (!match) { res.writeHead(404); res.end(); return; }
    if (gate) await gate;
    if (match[2] === missingId) { res.writeHead(404); res.end(); return; }
    const item = entries.find(entry => entry.id === match[2]);
    const sessionInUrl = match[1];
    if (!item) { res.writeHead(404); res.end(); return; }
    const plain = item.id === failHashId
      ? Buffer.concat([item.plain.subarray(0, item.plain.length - 1), Buffer.from([item.plain[item.plain.length - 1] ^ 1])])
      : item.plain;
    res.writeHead(200);
    res.end(encryptPayload(plain, ws.key, `source-exchange/v1/files/${sessionInUrl}/${item.id}`));
  });
  await ws.writeConfig({ baseUrl: mock.baseUrl });
  let nowMs = Date.now();
  const reader = createTestReader({ configPath: ws.configPath, tempDir: ws.tempRoot, now: () => nowMs });
  t.after(() => reader.close());
  await reader.fetchManifest();
  const initialTemp = await ws.tempRemoteDirs();

  // SHA mismatch (valid GCM, wrong content) rejected by sha256 check
  failHashId = manifest.files[0].id;
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [manifest.files[0].id] }), /SHA-256/);
  assert.deepEqual(await ws.tempRemoteDirs(), initialTemp);
  failHashId = null;

  // 2nd file returns 404 after 1st succeeded -> whole batch fails and temp dir removed
  missingId = manifest.files[1].id;
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [manifest.files[0].id, manifest.files[1].id] }), /404/);
  assert.deepEqual(await ws.tempRemoteDirs(), initialTemp);
  missingId = null;

  // Batch switch mid-flight (new manifest fetched while files downloading)
  let release;
  gate = new Promise(resolve => { release = resolve; });
  const pending = reader.fetchFiles({ session: manifest.session, ids: [manifest.files[0].id, manifest.files[2].id] });
  const assertion = assert.rejects(pending, /清单已切换|会话已变化/);
  activeManifest = altManifest;
  await reader.fetchManifest();
  release();
  gate = null;
  await assertion;
  assert.deepEqual(await ws.tempRemoteDirs(), initialTemp);

  // Session from old manifest rejected against new current manifest
  await assert.rejects(reader.fetchFiles({ session: manifest.session, ids: [manifest.files[0].id] }), /会话已变化/);

  // Expiry mid-flight
  activeManifest = { ...manifest, session: hex32('session-3'), expiresAt: Math.floor(nowMs / 1000) + 5 };
  await reader.fetchManifest();
  gate = new Promise(resolve => { release = resolve; });
  const expiring = reader.fetchFiles({ session: activeManifest.session, ids: [manifest.files[0].id] });
  const expAssert = assert.rejects(expiring, /已切换或过期|已过期/);
  nowMs += 10_000;
  release();
  gate = null;
  await expAssert;
  assert.deepEqual(await ws.tempRemoteDirs(), initialTemp);
});

test('expired manifest rejected and server MCP tools run app-only flow end-to-end with HISUI routing and conflict preview', async t => {
  const ws = await makeWorkspace(t);
  const { entries, manifest } = buildFiles();
  const state = { manifest, entries, token: ws.token };
  const mock = await startMockServer(t, mockExchange(ws.key, state, ws.token));
  await ws.writeConfig({ baseUrl: mock.baseUrl });

  const unconfigured = await fixture(t, { server: { remote: { configPath: join(ws.dir, 'missing.json'), tempDir: ws.tempRoot, allowTestBaseUrl: true } } });
  assert.equal((await unconfigured.call('panel_remote_status')).structuredContent.configured, false);
  assert.equal((await unconfigured.call('panel_remote_manifest')).structuredContent.configured, false);
  const unauthFetch = await unconfigured.call('panel_remote_fetch', { session: manifest.session, ids: [manifest.files[0].id] });
  assert.equal(unauthFetch.isError, true);

  const projectRoot = join(ws.dir, 'project-hisui');
  const manualLocal = join(ws.dir, 'manual-local.js');
  await writeFile(manualLocal, 'var manualOriginal = 1;\n');
  // Pre-existing target with different content to force conflict status 'exists'
  const conflictTarget = join(projectRoot, 'frontend', 'scripts', 'dhcnewpro', 'dhcemc', 'test.js');
  await mkdir(dirname(conflictTarget), { recursive: true });
  await writeFile(conflictTarget, 'var existingConflict = true;\n');

  const { call } = await fixture(t, {
    server: { remote: { configPath: ws.configPath, tempDir: ws.tempRoot, allowTestBaseUrl: true } },
  });
  const status = (await call('panel_remote_status')).structuredContent;
  assert.equal(status.configured, true);
  assert.ok(!JSON.stringify(status).includes(ws.token) && !JSON.stringify(status).includes(ws.key.toString('base64')));

  const mResp = await call('panel_remote_manifest');
  assert.equal(mResp.isError, undefined, mResp.content?.[0]?.text);
  assert.ok(!mResp.content[0].text.includes(ws.token));
  assert.ok(!mResp.content[0].text.includes(ws.key.toString('base64')));
  const files = mResp.structuredContent.files;
  const pull = await call('panel_remote_fetch', { session: mResp.structuredContent.session, ids: files.map(f => f.id) });
  assert.equal(pull.isError, undefined, pull.content?.[0]?.text);
  const remoteSources = pull.structuredContent.items.map(item => ({ path: item.path, filename: item.filename }));

  // Schema strictness
  const badSchema = await call('panel_remote_fetch', { session: mResp.structuredContent.session, ids: [files[0].id], extra: 1 });
  assert.equal(badSchema.isError, true);

  // Expired manifest rejected via injected clock
  const expiredFixture = await fixture(t, {
    server: { remote: { configPath: ws.configPath, tempDir: ws.tempRoot, allowTestBaseUrl: true, now: () => (manifest.expiresAt + 10) * 1000 } },
  });
  const expiredResult = await expiredFixture.call('panel_remote_manifest');
  assert.equal(expiredResult.isError, true);
  assert.match(expiredResult.content[0].text, /过期/);

  // Preview remote + manual local + pasted text together
  const sources = [
    ...remoteSources,
    { path: manualLocal, filename: 'manual-local.js' },
    { text: 'var pastedSource = 2;\n', filename: 'pasted-extra.js' },
  ];
  const previewResp = await call('panel_preview', previewArgs(projectRoot, sources));
  assert.equal(previewResp.isError, undefined, previewResp.content?.[0]?.text);
  const plan = previewResp.structuredContent.plan;
  const byName = new Map(plan.items.map(item => [item.filename, item]));
  assert.equal(byName.get('test.csp').status, 'ready');
  assert.equal(byName.get('test.csp').destination, 'frontend/csp/test.csp');
  assert.equal(byName.get('test.js').status, 'exists', 'pre-existing target produces conflict status in preview');
  assert.equal(byName.get('test.js').destination, 'frontend/scripts/dhcnewpro/dhcemc/test.js');
  assert.equal(byName.get('样式.css').status, 'ready');
  assert.equal(byName.get('web.Demo.cls').status, 'ready');
  assert.equal(byName.get('web.Demo.cls').kind, 'cls');
  assert.ok(byName.get('web.Demo.cls').destination.startsWith('backend/') && byName.get('web.Demo.cls').destination.endsWith('.cls'), byName.get('web.Demo.cls').destination);
  assert.equal(byName.get('manual-local.js').status, 'ready');
  assert.equal(byName.get('pasted-extra.js').status, 'ready');

  const imported = await call('panel_import', { preview_id: previewResp.structuredContent.preview_id, conflict: 'skip' });
  assert.equal(imported.isError, undefined, imported.content?.[0]?.text);
  assert.equal(imported.structuredContent.ok, true, JSON.stringify(imported.structuredContent));
  // Existing conflicting target skipped under default policy
  assert.equal(await readFile(conflictTarget, 'utf8'), 'var existingConflict = true;\n');
  // Other files imported with exact remote raw bytes / text content
  assert.equal(Buffer.compare(await readFile(join(projectRoot, 'frontend', 'csp', 'test.csp')), entries[1].plain), 0);
  assert.ok((await readFile(join(projectRoot, byName.get('web.Demo.cls').destination), 'utf8')).includes('Class web.Demo'));
  assert.equal(await readFile(join(projectRoot, 'frontend', 'scripts', 'dhcnewpro', 'dhcemc', 'manual-local.js'), 'utf8'), 'var manualOriginal = 1;\n');
});
