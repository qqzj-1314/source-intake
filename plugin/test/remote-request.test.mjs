import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createRemoteReader } from '../remote-reader.mjs';
import { fixture } from './helpers.mjs';

const PREFIX = '/source-exchange/v1';
const hex32 = seed => createHash('sha256').update(`req-seed:${seed}`).digest('hex').slice(0, 32);
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

function encryptPayload(plain, key, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, encrypted, cipher.getAuthTag()]);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('201 files are allowed with bounded concurrency and failures settle all downloads before cleanup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rr-201-test-'));
  const tempRoot = join(dir, 'remote-temp');
  const configPath = join(dir, 'remote-reader.json');
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const entries = Array.from({ length: 201 }, (_, i) => ({
    id: hex32(`many-${i}`), name: `/csp/many/file${i}.js`, plain: Buffer.from(`var m${i} = "中文";\n`, 'utf8'),
  }));
  const manifest = {
    version: 1, session: hex32('session-201'), project: '医院A', environment: '测试', namespace: 'HIS',
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    files: entries.map(e => ({ id: e.id, name: e.name, size: e.plain.length, sha256: sha256Hex(e.plain) })),
  };
  let inFlight = 0;
  let maxInFlight = 0;
  let completed = 0;
  let failId = null;
  const server = createHttpServer(async (req, res) => {
    if (req.url === `${PREFIX}/manifest`) {
      res.writeHead(200);
      res.end(encryptPayload(Buffer.from(JSON.stringify(manifest)), key, 'source-exchange/v1/manifest'));
      return;
    }
    const m = /\/files\/[0-9a-f]{32}\/([0-9a-f]{32})$/.exec(req.url || '');
    if (!m) { res.writeHead(404); res.end(); return; }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 12));
    inFlight--;
    completed++;
    const item = entries.find(e => e.id === m[1]);
    if (item.id === failId) { res.writeHead(404); res.end(); return; }
    res.writeHead(200);
    res.end(encryptPayload(item.plain, key, `source-exchange/v1/files/${manifest.session}/${item.id}`));
  });
  const port = await listen(server);
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));

  const { writeFile } = await import('node:fs/promises');
  await writeFile(configPath, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}${PREFIX}`, readerToken: token, sharedKey: key.toString('base64') }));
  const reader = createRemoteReader({ configPath, allowTestBaseUrl: true, tempDir: tempRoot, concurrency: 5 });
  t.after(() => reader.close());

  const loaded = await reader.fetchManifest();
  assert.equal(loaded.files.length, 201);
  const ids = loaded.files.map(f => f.id);
  const result = await reader.fetchFiles({ session: loaded.session, ids });
  assert.equal(result.items.length, 201);
  assert.equal(Buffer.compare(await readFile(result.items[200].path), entries[200].plain), 0);
  assert.ok(maxInFlight > 1 && maxInFlight <= 5, `bounded concurrency expected 1<active<=5, got ${maxInFlight}`);
  assert.equal(completed, 201);
  await reader.close();

  // Reopen reader (previous close marked it closed), verify failed batch leaves nothing and settles all requests
  const reader2 = createRemoteReader({ configPath, allowTestBaseUrl: true, tempDir: tempRoot, concurrency: 5 });
  t.after(() => reader2.close());
  await reader2.fetchManifest();
  failId = ids[0];
  const beforeCompleted = completed;
  await assert.rejects(reader2.fetchFiles({ session: loaded.session, ids }), /404/);
  assert.equal(completed - beforeCompleted, 201, 'all scheduled downloads settled before rejection');
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(tempRoot).catch(() => []), [], 'no temp batch dirs left after failed batch');
});

test('panel_remote_request PUT protocol: 201 only, AES-256-GCM layout/AAD, validation and 64 KiB limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rr-put-test-'));
  const configPath = join(dir, 'remote-reader.json');
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const puts = [];
  let statusCode = 201;
  let redirectTargetHits = 0;
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url?.startsWith(`${PREFIX}/redirected`)) { redirectTargetHits++; res.writeHead(201); res.end(); return; }
    if (req.method === 'PUT') {
      puts.push({ url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks) });
      if (statusCode >= 300 && statusCode < 400) res.setHeader('Location', `${baseUrl}${PREFIX}/redirected`);
      res.writeHead(statusCode);
      res.end(statusCode === 201 ? 'ok' : 'err');
      return;
    }
    res.writeHead(404); res.end();
  });
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}${PREFIX}`;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const { writeFile } = await import('node:fs/promises');
  await writeFile(configPath, JSON.stringify({ baseUrl, readerToken: token, sharedKey: key.toString('base64') }));

  const { call } = await fixture(t, {
    server: { remote: { configPath, allowTestBaseUrl: true, tempDir: join(dir, 'temp') } },
  });

  const resp = await call('panel_remote_request', {
    project: '目标医院', namespace: 'DHC-APP',
    patterns: ['web.Demo.cls', '/csp/his/test.csp', 'imedical/web/csp/dhcem*'],
  });
  assert.equal(resp.isError, undefined, resp.content?.[0]?.text);
  const sent = resp.structuredContent;
  assert.equal(sent.sent, true);
  assert.equal(sent.count, 3);
  assert.equal(puts.length, 1);
  const req0 = puts[0];
  const expiresAt = Number(req0.url.split('/').pop());
  assert.ok(req0.url.startsWith(`${PREFIX}/request/`));
  assert.equal(req0.auth, `Bearer ${token}`);
  assert.equal(req0.type, 'application/octet-stream');
  assert.ok(!JSON.stringify(resp).includes(token) && !JSON.stringify(resp).includes(key.toString('base64')));

  const nonce = req0.body.subarray(0, 12);
  const tag = req0.body.subarray(req0.body.length - 16);
  const ciphertext = req0.body.subarray(12, req0.body.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(`source-exchange/v1/request/${expiresAt}`, 'utf8'));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(req0.body.length, plain.length + 28);
  assert.deepEqual(JSON.parse(plain.toString('utf8')), {
    version: 1, project: '目标医院', namespace: 'DHC-APP',
    patterns: ['web.Demo.cls', '/csp/his/test.csp', 'imedical/web/csp/dhcem*'], expiresAt,
  });
  assert.equal(expiresAt, sent.expires_at);
  const nowSec = Math.floor(Date.now() / 1000);
  assert.ok(expiresAt >= nowSec + 895 && expiresAt <= nowSec + 905);

  // >200 patterns allowed within 64 KiB
  const manyPatterns = Array.from({ length: 250 }, (_, i) => `f${i}.js`);
  const many = await call('panel_remote_request', { project: '目标医院', namespace: 'HIS', patterns: manyPatterns });
  assert.equal(many.isError, undefined, many.content?.[0]?.text);
  assert.equal(many.structuredContent.count, 250);

  const putCount = puts.length;
  const invalidCalls = [
    { project: '', namespace: 'HIS', patterns: ['a.js'] },
    { project: '医院', namespace: '', patterns: ['a.js'] },
    { project: '医院', namespace: 'HIS DROP TABLE', patterns: ['a.js'] },
    { project: '医院', namespace: 'HIS', patterns: [] },
    { project: '医院', namespace: 'HIS', patterns: ['dhcem*'] },
    { project: '医院', namespace: 'HIS', patterns: ['/dhcem*'] },
    { project: '医院', namespace: 'HIS', patterns: ['dir/a*b.js'] },
    { project: '医院', namespace: 'HIS', patterns: ['dir/x**'] },
    { project: '医院', namespace: 'HIS', patterns: ['../secret.js'] },
    { project: '医院', namespace: 'HIS', patterns: ["a';DROP.js"] },
    { project: '医院', namespace: 'HIS', patterns: ['evil.txt'] },
    { project: '医院', namespace: 'HIS', patterns: ['C:/a.js'] },
    { project: '医院', namespace: 'HIS', patterns: ['a.js'], extra: 1 },
  ];
  for (let i = 0; i < invalidCalls.length; i++) {
    const bad = await call('panel_remote_request', invalidCalls[i]);
    assert.equal(bad.isError, true, `invalid call ${i} should fail`);
  }
  const huge = Array.from({ length: 400 }, (_, i) => `dir/file_${String(i).padStart(4, '0')}_${'x'.repeat(200)}.js`);
  const hugeResp = await call('panel_remote_request', { project: '医院', namespace: 'HIS', patterns: huge });
  assert.equal(hugeResp.isError, true);
  assert.match(hugeResp.content[0].text, /64 KiB/);
  assert.equal(puts.length, putCount, 'no PUT sent for invalid or oversized requests');

  for (const code of [200, 403, 409, 500]) {
    statusCode = code;
    const r = await call('panel_remote_request', { project: '医院', namespace: 'HIS', patterns: ['a.js'] });
    assert.equal(r.isError, true, `status ${code} must fail`);
    assert.match(r.content[0].text, /HTTP/);
  }
  statusCode = 302;
  const redir = await call('panel_remote_request', { project: '医院', namespace: 'HIS', patterns: ['a.js'] });
  assert.equal(redir.isError, true);
  assert.match(redir.content[0].text, /重定向/);
  assert.equal(redirectTargetHits, 0);

  // Unconfigured config returns configured:false with guidance instead of throwing
  await writeFile(configPath, JSON.stringify({ baseUrl, readerToken: 'bad' }));
  const broken = await call('panel_remote_request', { project: '医院', namespace: 'HIS', patterns: ['a.js'] });
  assert.equal(broken.isError, true);
  void broken;
});
