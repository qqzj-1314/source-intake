import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createRemoteV2Client, deriveV2Key, sealV2, openV2, validateV2Patterns } from '../remote-v2-client.mjs';
import { PYTHON } from './helpers.mjs';

const projectRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const rsDir = join(projectRoot, 'integrations', 'remote-source');

async function freePort() {
  const srv = createNetServer();
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  const port = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  return port;
}

async function waitForFile(path, timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    try { await access(path); return; } catch { /* retry */ }
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${path}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

function py(args, input) {
  const r = spawnSync(PYTHON, ['-X', 'utf8', '-B', ...args], { cwd: rsDir, input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`python failed (${r.status}): ${r.stderr}\n${r.stdout}`);
  return JSON.parse(r.stdout.trim());
}

function waitExit(proc, timeoutMs = 6000) {
  return new Promise(resolve => {
    if (proc.exitCode !== null || proc.signalCode) return resolve();
    const t = setTimeout(() => { proc.kill(); resolve(); }, timeoutMs);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

test('v2 crypto key derivation and AAD binding match Python vectors', () => {
  const key = deriveV2Key(Buffer.alloc(32, 1), 'req');
  assert.equal(key.toString('hex'), '2896dd090632ae72d38a8edde8b61cd2489df84736334e14f95486e5f8f52d00');
  const sealed = sealV2(key, 'si-v2/req/r/d/t', Buffer.from('中文测试 payload'));
  assert.deepEqual(openV2(sealed, key, 'si-v2/req/r/d/t'), Buffer.from('中文测试 payload'));
  assert.throws(() => openV2(sealed, key, 'si-v2/req/r/d/other'), /认证失败/);
  assert.throws(() => validateV2Patterns(['../x.js', 'a*bc.js']), /清单包含/);
});

test('remote-v2-client talks to real Python relay CLI and real Python hospital agent peer', { skip: process.platform !== 'win32' && 'Hospital credential storage requires Windows DPAPI' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'si-v2-js-e2e-'));
  const routesDir = join(root, 'routes');
  await mkdir(routesDir, { recursive: true });
  const dbPath = join(root, 'relay.sqlite3');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}/source-exchange/v2`;
  const policy = { version: 1, classes: ['Demo.A.cls'], packages: [], webDirs: ['/csp/app/'], maxFiles: 10 };

  const setupPy = `
import json, sys, secrets
from pathlib import Path
import relay_v2, scope_v2, crypto_v2
db, routes_dir, base, policy_json = sys.argv[1:5]
policy = scope_v2.validate_policy(json.loads(policy_json))
store = relay_v2.Store(db)
out = []
for label in ('route-a', 'route-b'):
    key = secrets.token_bytes(32)
    c = store.create_route('同名医院' if label=='route-a' else '乙医院', '本部', '生产' if label=='route-a' else '测试',
                           'HIS', label, scope_v2.policy_sha256(policy), 'operator-'+label)
    prof = {'version': 2, 'baseUrl': base, 'routeId': c['routeId'], 'requesterToken': c['requesterToken'],
            'routeKey': crypto_v2.b64(key), 'label': label}
    Path(routes_dir, c['routeId'] + '.json').write_text(json.dumps(prof, ensure_ascii=False), encoding='utf-8')
    out.append({'routeId': c['routeId'], 'requesterToken': c['requesterToken'], 'routeKey': prof['routeKey'],
                'deviceCount': 0, 'namespace': 'HIS'})
print(json.dumps(out))
`;
  const routes = py(['-c', setupPy, dbPath, routesDir, baseUrl, JSON.stringify(policy)]);

  const relayProc = spawn(PYTHON, ['-X', 'utf8', '-B', 'relay_v2.py', '--port', String(port), '--db', dbPath],
    { cwd: rsDir, stdio: ['ignore', 'pipe', 'pipe'] });
  let relayOut = '';
  let relayErr = '';
  relayProc.stdout.on('data', d => { relayOut += d.toString(); });
  relayProc.stderr.on('data', d => { relayErr += d.toString(); });

  const peerProcs = [];
  const stopFiles = [];
  t.after(async () => {
    for (const sf of stopFiles) await writeFile(sf, 'stop', 'utf8').catch(() => {});
    await Promise.all(peerProcs.map(p => waitExit(p, 3000)));
    for (const p of peerProcs) p.kill();
    relayProc.kill();
    await waitExit(relayProc, 4000);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Wait for relay CLI /ping.
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(baseUrl + '/ping');
      if (r.ok) break;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 50));
  }

  // Start Python peer agents for route A and route B with distinct docs and body markers.
  async function startPeer(route, docs, tag) {
    const readyPath = join(root, `${tag}-ready.json`);
    const stopFile = join(root, `${tag}-stop.flag`);
    const specPath = join(root, `${tag}-spec.json`);
    stopFiles.push(stopFile);
    await writeFile(specPath, JSON.stringify({
      dbPath, routeId: route.routeId, namespace: 'HIS', policy, docs, routeKey: route.routeKey,
      baseUrl, readyPath, stopFile, stateDir: join(root, `peer-${tag}`),
      hospital: tag === 'a' ? '同名医院' : '乙医院', campus: '本部', environment: tag === 'a' ? '生产' : '测试',
    }), 'utf8');
    const proc = spawn(PYTHON, ['-X', 'utf8', '-B', 'test_v2.py', '--peer', specPath], { cwd: rsDir, stdio: ['ignore', 'pipe', 'pipe'] });
    peerProcs.push(proc);
    await waitForFile(readyPath, 30000);
    return JSON.parse(await readFile(readyPath, 'utf8'));
  }

  const markerA = 'SOURCE_PLAIN_MARKER_ALPHA_9x8y7z';
  const markerB = 'SOURCE_PLAIN_MARKER_BETA_3q4w5e';
  const devA = await startPeer(routes[0], {
    'Demo.A.cls': `Class Demo.A\n{\n/// ${markerA}\n}\n`,
    '/csp/app/one.js': `// ${markerA}-one`,
    '/csp/app/two.js': `// ${markerA}-two`,
  }, 'a');
  const devB = await startPeer(routes[1], {
    'Demo.A.cls': `Class Demo.A\n{\n/// ${markerB}\n}\n`,
  }, 'b');

  const mainPendingFile = join(root, 'pending-main.json');
  const client = createRemoteV2Client({ configDir: routesDir, allowTestBaseUrl: true, tempDir: join(root, 'staging'), pendingFile: mainPendingFile });
  t.after(() => client.close());

  await t.test('status exposes route/env/namespace/online without secrets', async () => {
    const st = await client.status({});
    assert.equal(st.configured, true);
    assert.equal(st.routes.length, 2);
    assert.ok(st.routes.some(r => r.environment === '测试' && r.hospital === '乙医院' && r.online));
    assert.ok(!JSON.stringify(st).includes(routes[0].requesterToken));
    assert.ok(!JSON.stringify(st).includes(routes[0].routeKey));
  });

  await t.test('submit, track, auto-download verify, ack cleanup and cross-task isolation', async () => {
    const t1 = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['Demo.A.cls'] });
    const t2 = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['/csp/app/o*'] });
    const t3 = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['/csp/app/two.js'] });
    const tb = await client.submitTask({ routeId: routes[1].routeId, deviceId: devB.deviceId, patterns: ['Demo.A.cls'] });
    assert.notEqual(t1.taskId, t2.taskId);
    assert.notEqual(t1.taskId, t3.taskId);

    const results = await Promise.all([
      client.waitTask({ routeId: t1.routeId, taskId: t1.taskId, waitMs: 15000, pollIntervalMs: 50 }),
      client.waitTask({ routeId: t2.routeId, taskId: t2.taskId, waitMs: 15000, pollIntervalMs: 50 }),
      client.waitTask({ routeId: t3.routeId, taskId: t3.taskId, waitMs: 15000, pollIntervalMs: 50 }),
      client.waitTask({ routeId: tb.routeId, taskId: tb.taskId, waitMs: 15000, pollIntervalMs: 50 }),
    ]);
    assert.ok(results.every(r => r.done && r.ok && r.confirmed), JSON.stringify(results));
    assert.ok(results[0].items[0].filename === 'Demo.A.cls');
    assert.match(results[0].files[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(results[1].items.length, 1);
    assert.ok(results[1].files[0].name.endsWith('csp/app/one.js'));
    assert.equal(results[2].files[0].name, '/csp/app/two.js');
    assert.notEqual(results[1].items[0].path, results[2].items[0].path, 'distinct staged paths per task');
    const bytesB = await readFile(results[3].items[0].path, 'utf8');
    assert.ok(bytesB.includes(markerB) && !bytesB.includes(markerA), 'route B task only contains route B content');
    const again = await client.waitTask({ routeId: t1.routeId, taskId: t1.taskId });
    assert.equal(again.cached, true);

    // Cross-route status query with another route's taskId -> NOT_FOUND.
    await assert.rejects(client.getTaskStatus({ routeId: routes[1].routeId, taskId: t1.taskId }), /不存在|其他路由/);
  });

  await t.test('scope denied failure reports decrypted reason and never stages files', async () => {
    const sub = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['/forbidden/evil.js'] });
    const res = await client.waitTask({ routeId: sub.routeId, taskId: sub.taskId, waitMs: 15000, pollIntervalMs: 50 });
    assert.equal(res.done, true);
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'SCOPE_DENIED');
    assert.equal(res.items.length, 0);
    assert.match(res.error, /白名单|默认拒绝/);
  });

  await t.test('tampered downloaded ciphertext fails hash/AEAD verification without staging', async () => {
    const sub = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['Demo.A.cls'] });
    const tamperFetch = async (url, init) => {
      const resp = await fetch(url, init);
      if (new URL(url).pathname.endsWith('/result')) {
        const buf = Buffer.from(await resp.arrayBuffer());
        buf[buf.length - 1] ^= 0xff;
        return new Response(buf, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      return resp;
    };
    const tamperClient = createRemoteV2Client({
      configDir: routesDir, allowTestBaseUrl: true, tempDir: join(root, 'tamper-staging'), fetchImpl: tamperFetch,
      pendingFile: mainPendingFile,
    });
    try {
      await assert.rejects(
        tamperClient.waitTask({ routeId: sub.routeId, taskId: sub.taskId, waitMs: 15000, pollIntervalMs: 50 }),
        /摘要|认证失败/,
      );
    } finally {
      await tamperClient.close();
    }
  });

  await t.test('rejects validly-encrypted result with out-of-request files or wrong namespace, without ack', async () => {
    const routeKey = Buffer.from(routes[0].routeKey, 'base64');
    const submittedIds = [];
    for (const variant of ['extra-file', 'wrong-ns']) {
      const sub = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['Demo.A.cls'] });
      submittedIds.push(sub.taskId);
      const rogueByTask = new Map();
      const rogueFor = (taskId) => {
        if (rogueByTask.has(taskId)) return rogueByTask.get(taskId);
        const plainFile = Buffer.from('rogue bytes');
        const inner = variant === 'extra-file'
          ? { version: 2, kind: 'result', routeId: sub.routeId, deviceId: sub.deviceId, taskId, namespace: 'HIS', ok: true, files: [{ name: 'Unrequested.Other.cls', size: plainFile.length, sha256: createHash('sha256').update(plainFile).digest('hex'), data: plainFile.toString('base64') }] }
          : { version: 2, kind: 'result', routeId: sub.routeId, deviceId: sub.deviceId, taskId, namespace: 'WRONG_NS', ok: true, files: [{ name: 'Demo.A.cls', size: plainFile.length, sha256: createHash('sha256').update(plainFile).digest('hex'), data: plainFile.toString('base64') }] };
        const sealed = sealV2(deriveV2Key(routeKey, 'res'), `si-v2/res/${sub.routeId}/${sub.deviceId}/${taskId}`, Buffer.from(JSON.stringify(inner)));
        const obj = { sealed, sha: createHash('sha256').update(sealed).digest('hex') };
        rogueByTask.set(taskId, obj);
        return obj;
      };
      const fakeFetch = async (url, init) => {
        const resp = await fetch(url, init);
        const u = new URL(url);
        if (u.pathname.endsWith('/result')) {
          const taskId = u.pathname.split('/').at(-2);
          return new Response(rogueFor(taskId).sealed, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
        }
        if (/\/tasks\/[0-9a-f]{32}$/.test(u.pathname) && init?.method !== 'PUT' && resp.ok) {
          const data = await resp.json();
          const rogue = rogueFor(data.taskId);
          if (data.status === 'succeeded' || data.status === 'failed') data.resultSha256 = rogue.sha;
          return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return resp;
      };
      const c = createRemoteV2Client({
        configDir: routesDir, allowTestBaseUrl: true, tempDir: join(root, 'rogue-staging-' + variant),
        pendingFile: mainPendingFile, fetchImpl: fakeFetch,
      });
      try {
        await assert.rejects(c.waitTask({ routeId: sub.routeId, taskId: sub.taskId, waitMs: 8000, pollIntervalMs: 50 }), /范围|清单之外|命名空间/);
      } finally {
        await c.close();
      }
    }
    // Rejected tasks were not acked/confirmed by us.
    for (const tid of submittedIds) {
      const st = await client.getTaskStatus({ routeId: routes[0].routeId, taskId: tid });
      assert.notEqual(st.status, 'confirmed');
    }
  });

  await t.test('fresh client without original request context refuses blind receipt while original client succeeds', async () => {
    const sub = await client.submitTask({ routeId: routes[0].routeId, deviceId: devA.deviceId, patterns: ['Demo.A.cls'] });
    for (let i = 0; i < 200; i++) {
      const st = await client.getTaskStatus({ routeId: sub.routeId, taskId: sub.taskId });
      if (st.hasResult) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const stranger = createRemoteV2Client({
      configDir: routesDir, allowTestBaseUrl: true, tempDir: join(root, 'stranger-staging'),
      pendingFile: join(root, 'nonexistent-stranger-context.json'),
    });
    try {
      await assert.rejects(stranger.waitTask({ routeId: sub.routeId, taskId: sub.taskId, waitMs: 2000, pollIntervalMs: 50 }), /原始请求上下文|拒绝盲收/);
    } finally {
      await stranger.close();
    }
    const ok = await client.waitTask({ routeId: sub.routeId, taskId: sub.taskId, waitMs: 8000, pollIntervalMs: 50 });
    assert.equal(ok.ok, true);
    assert.equal(ok.confirmed, true);
  });

  await t.test('offline warning, expiry cleanup and route disable surface clear states', async () => {
    // Route B device heartbeat freshness forced stale in DB -> offline queue warning.
    const offlinePy = `
import json, sys, time, sqlite3, secrets
import relay_v2
db, route_id = sys.argv[1:3]
store = relay_v2.Store(db)
c = sqlite3.connect(db)
row = c.execute("SELECT device_id FROM devices WHERE route_id=?", (route_id,)).fetchone()
dev = row[0]
c.execute("UPDATE devices SET last_seen=? WHERE device_id=?", (time.time()-3600, dev))
c.commit(); c.close()
print(json.dumps({'deviceId': dev}))
`;
    // Stop peer B first so it cannot claim the offline task or refresh heartbeat during expiry test.
    await writeFile(stopFiles[1], 'stop');
    await waitExit(peerProcs[1], 5000);
    const r = py(['-c', offlinePy, dbPath, routes[1].routeId]);

    const sub = await client.submitTask({ routeId: routes[1].routeId, deviceId: r.deviceId, patterns: ['Demo.A.cls'] });
    assert.equal(sub.deviceOnline, false);
    assert.match(sub.warning, /离线/);
    // Force task deadline into past; sweep marks expired and purges ciphertext.
    py(['-c', `import sqlite3,sys,time; c=sqlite3.connect(sys.argv[1]); c.execute("UPDATE tasks SET expires_at=? WHERE task_id=?", (time.time()-5, sys.argv[2])); c.commit(); print('{}')`, dbPath, sub.taskId]);
    const expired = await client.waitTask({ routeId: routes[1].routeId, taskId: sub.taskId, waitMs: 5000, pollIntervalMs: 50 });
    assert.equal(expired.done, true);
    assert.equal(expired.expired, true);
    assert.match(expired.error, /超时|清理/);

    py(['-c', `import relay_v2,sys; s=relay_v2.Store(sys.argv[1]); s.set_route_status(sys.argv[2], 'disabled'); print('{}')`, dbPath, routes[1].routeId]);
    const stDis = await client.status({ routeId: routes[1].routeId });
    assert.equal(stDis.error, true);
    assert.equal(stDis.code, 'ROUTE_DISABLED');
    await assert.rejects(client.submitTask({ routeId: routes[1].routeId, deviceId: r.deviceId, patterns: ['Demo.A.cls'] }), /停用|撤销/);
  });

  {
    assert.equal(relayOut.includes(routes[0].requesterToken), false);
    assert.equal(relayErr.includes(routes[0].requesterToken), false);
    assert.equal(relayOut.includes(markerA), false);
    assert.equal(relayErr.includes(markerA), false);
    // Check raw SQLite DB/WAL files contain no plaintext source markers, tokens or keys.
    for (const suffix of ['', '-wal']) {
      try {
        const fsSync = readFileSync(join(root, 'relay.sqlite3' + suffix));
        assert.equal(fsSync.includes(Buffer.from(markerA)), false, `marker leaked into sqlite${suffix}`);
        assert.equal(fsSync.includes(Buffer.from(markerB)), false, `markerB leaked into sqlite${suffix}`);
        assert.equal(fsSync.includes(Buffer.from(routes[0].requesterToken)), false, `token leaked into sqlite${suffix}`);
        assert.equal(fsSync.includes(Buffer.from(routes[0].routeKey)), false, `routeKey leaked into sqlite${suffix}`);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
  }
});
