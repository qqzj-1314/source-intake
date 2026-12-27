import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { fixture, createNative, waitFor, waitForPanelReady } from './helpers.mjs';
import { sealGrantForDevice, issuerPublicKeyFromPrivate } from '../remote-v2-admin.mjs';
import { PYTHON } from './helpers.mjs';

const projectRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const rsDir = join(projectRoot, 'integrations', 'remote-source');
const adminScript = join(projectRoot, 'scripts', 'provision-remote-v2-admin.mjs');

const POLICY = { version: 1, classes: ['Exact.One.cls'], packages: [], webDirs: ['/csp/app/'], maxFiles: 10, maxBytes: 1048576 };
const HEX16_RE = /^[0-9a-f]{16}$/;

async function freePort() {
  const srv = createNetServer();
  await new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', res); });
  const port = srv.address().port;
  await new Promise(res => srv.close(res));
  return port;
}

const BACKEND_PY = String.raw`
import json, signal, sys, threading, time
from pathlib import Path
import relay_v2, scope_v2, crypto_v2, secrets
from test_v2 import make_atelier

port, db_path, admin_token = int(sys.argv[1]), sys.argv[2], sys.argv[3]
docs_a = {"Exact.One.cls": "Class Exact.One\n{\n/// MARKER_SITE_A\n}\n".encode()}
docs_b = {"Exact.One.cls": "Class Exact.One\n{\n/// MARKER_SITE_B\n}\n".encode()}
at_a = make_atelier(docs_a, "local-only")
at_b = make_atelier(docs_b, "local-only")
for s in (at_a, at_b):
    threading.Thread(target=s.serve_forever, daemon=True).start()

srv = relay_v2.create(port, db_path, poll_min_interval=0.15)
srv.store.ensure_admin_identity(admin_token, "ops-bootstrap-test")
threading.Thread(target=srv.serve_forever, daemon=True).start()

# Pre-existing 2.0 route & enrolled device (tests 2.0 upgrade compatibility alongside 2.1 routes).
pol = scope_v2.validate_policy({"version": 1, "classes": ["Exact.One.cls"], "webDirs": [], "maxFiles": 10})
pdig = scope_v2.policy_sha256(pol)
c = srv.store.create_route("旧2.0医院", "本部", "生产", "HIS", "旧2.0路由", pdig, "legacy-op")
rk_legacy = crypto_v2.b64(secrets.token_bytes(32))
tick = srv.store.issue_ticket(c["routeId"], pdig, 600)
en = srv.store.enroll(tick["pairingToken"], {"deviceName": "旧2.0设备", "policySha256": pdig, "agentVersion": "2.0.0"})

def stop(*_):
    try:
        srv.shutdown()
    except Exception:
        pass
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
print(json.dumps({
    "ready": True, "baseUrl": f"http://127.0.0.1:{port}/source-exchange/v2",
    "atelierA": f"http://127.0.0.1:{at_a.server_port}",
    "atelierB": f"http://127.0.0.1:{at_b.server_port}",
    "dbPath": db_path, "adminToken": admin_token,
    "legacy": {"routeId": c["routeId"], "requesterToken": c["requesterToken"], "routeKey": rk_legacy, "deviceId": en["deviceId"]},
}), flush=True)
while True:
    time.sleep(1)
`;

async function startPythonBackend(root, adminToken) {
  await mkdir(root, { recursive: true });
  const port = await freePort();
  const dbPath = join(root, 'relay.sqlite3');
  const proc = spawn(PYTHON, ['-X', 'utf8', '-B', '-c', BACKEND_PY, String(port), dbPath, adminToken], {
    cwd: rsDir, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d.toString(); });
  const ready = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Python backend ready timeout: ' + stderr)), 20000);
    proc.stdout.on('data', chunk => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); }
      }
    });
    proc.once('exit', code => { clearTimeout(timer); reject(new Error(`backend exited ${code}: ${stderr}`)); });
  });
  return {
    ...ready, proc, stderrRef: () => stderr,
    async close() {
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
        await new Promise(r => { proc.once('exit', r); setTimeout(r, 3000); });
      }
    },
  };
}

class HospitalDriver {
  constructor(stateDir, baseUrl, issuerPk, extraArgs = []) {
    this.proc = spawn(PYTHON, [
      '-X', 'utf8', '-B', join(rsDir, 'sim_hospital_v21.py'),
      '--state-dir', stateDir, '--base-url', baseUrl, '--issuer-pk', issuerPk, ...extraArgs,
    ], { cwd: rsDir, stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = '';
    this.lines = [];
    this.waiters = [];
    this.stderr = '';
    this.proc.stdout.on('data', chunk => {
      this.buf += chunk.toString();
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        const w = this.waiters.shift();
        if (w) { clearTimeout(w.timer); w.resolve(obj); }
        else this.lines.push(obj);
      }
    });
    this.proc.stderr.on('data', d => { this.stderr += d.toString(); });
    this.proc.on('exit', code => {
      while (this.waiters.length) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.reject(new Error(`driver exited ${code}: ${this.stderr}`));
      }
    });
  }

  call(obj, timeoutMs = 20000) {
    if (this.lines.length) {
      const next = Promise.resolve(this.lines.shift());
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
      return next;
    }
    const next = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex(w => w.timer === timer);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`driver timeout ${JSON.stringify(obj).slice(0, 80)} stderr=${this.stderr}`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return next;
  }

  async pollUntilActivated(timeoutMs = 20000) {
    const start = Date.now();
    for (;;) {
      const r = await this.call({ cmd: 'poll' });
      if (r.ok && r.result?.activated) return r.result;
      if (r.result && ['rejected', 'expired', 'cancelled'].includes(r.result.status)) return r.result;
      if (Date.now() - start > timeoutMs) throw new Error('pollUntilActivated timeout: ' + JSON.stringify(r));
      await new Promise(r2 => setTimeout(r2, 250));
    }
  }

  async close() {
    if (this.proc.exitCode === null) {
      try { this.proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n'); } catch { /* ignore */ }
      await new Promise(res => {
        const t = setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch {} res(); }, 6000);
        this.proc.once('exit', () => { clearTimeout(t); res(); });
      });
    }
  }
}

function submitSpec(hospital, environment, atelierUrl, extra = {}) {
  return {
    cmd: 'submit', hospital, campus: '本部', environment, namespace: 'HIS',
    atelierUrl, user: 'demo', password: 'local-only', policy: POLICY, autoService: false, ...extra,
  };
}

async function invokeOk(call, name, args = {}) {
  const r = await call(name, args);
  assert.equal(r.isError, undefined, `${name} failed: ${r.content?.[0]?.text}`);
  return r.structuredContent;
}

async function invokeErr(call, name, args = {}) {
  const r = await call(name, args);
  assert.ok(r.isError, `${name} should have failed`);
  return r.content?.[0]?.text || '';
}

async function trackV2(call, routeId, taskId) {
  for (let i = 0; i < 20; i++) {
    const res = await invokeOk(call, 'panel_remote_v2_wait', { routeId, taskId, waitSeconds: 5 });
    if (res.done) return res;
  }
  throw new Error('trackV2 did not finish');
}

async function getRequesterTokenFromProfile(configDir, routeId) {
  const obj = JSON.parse(await readFile(join(configDir, `${routeId}.json`), 'utf8'));
  return { requesterToken: obj.requesterToken, routeKey: obj.routeKey, baseUrl: obj.baseUrl };
}

test('unconfigured admin: no token accepted from panel, admin tools app-only and strict schemas', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'si21-admin-unconf-'));
  const routesDir = join(dir, 'routes');
  await mkdir(routesDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call, client } = await fixture(t, {
    server: {
      remoteV2: { configDir: routesDir, allowTestBaseUrl: true },
      remoteV2Admin: { configDir: routesDir, adminConfigPath: join(dir, 'admin.json') },
    },
  });
  const { tools } = await client.listTools();
  const adminTools = ['panel_remote_v2_admin_overview', 'panel_remote_v2_admin_approve', 'panel_remote_v2_admin_reject',
    'panel_remote_v2_admin_set_status', 'panel_remote_v2_bind_project', 'panel_remote_v2_get_binding'];
  for (const name of adminTools) {
    const tool = tools.find(x => x.name === name);
    assert.ok(tool, name + ' exists');
    assert.deepEqual(tool._meta.ui.visibility, ['app'], name + ' app-only');
  }
  const ov = await invokeOk(call, 'panel_remote_v2_admin_overview', {});
  assert.equal(ov.configured, false);
  assert.ok(JSON.stringify(ov).includes('admin.json'));

  // Passing adminToken into frontend tool input is rejected by strict schema (never accepted from frontend).
  const msg = await invokeErr(call, 'panel_remote_v2_admin_approve', {
    appId: 'a'.repeat(24), verificationCode: 'ABCD-1234', confirmedOnSite: true, adminToken: 'try-to-inject-token',
  });
  assert.ok(msg.length > 0);
  const msg2 = await invokeErr(call, 'panel_remote_v2_admin_approve', {
    appId: 'a'.repeat(24), verificationCode: 'ABCD-1234', confirmedOnSite: true,
  });
  assert.match(msg2, /管理身份|admin\.json/);
});

test('JS sealGrantForDevice decrypts in Python crypto_v2 with AAD & signature binding', () => {
  const xkp = spawnSync(PYTHON, ['-X', 'utf8', '-c', 'import crypto_v2, json; kp=crypto_v2.gen_device_keypair(); print(json.dumps({"xPriv":crypto_v2.b64(kp["xPriv"]), "devicePk":crypto_v2.b64(kp["xPub"])}))'], { cwd: rsDir, encoding: 'utf8' });
  assert.equal(xkp.status, 0, xkp.stderr);
  const { xPriv, devicePk } = JSON.parse(xkp.stdout);
  const issuer = { issuerPrivateKey: Buffer.alloc(32, 7).toString('base64') };
  issuer.issuerPublicKey = issuerPublicKeyFromPrivate(issuer.issuerPrivateKey);
  const aad = 'si-v21/grant/app123/rid/did/pol/approval1';
  const grant = sealGrantForDevice({
    devicePkB64: devicePk, issuerPrivateKeyB64: issuer.issuerPrivateKey, aad,
    payload: { kind: 'si-v21-grant', routeKey: Buffer.alloc(32, 3).toString('base64'), hello: '中文' },
  });
  const py = `import sys, json, crypto_v2
g = json.loads(sys.argv[1])
out = crypto_v2.open_grant_envelope(g, crypto_v2.unb64(sys.argv[2], 32), g["aad"], sys.argv[3])
print(json.dumps(out, ensure_ascii=False))`;
  const r = spawnSync(PYTHON, ['-X', 'utf8', '-c', py, JSON.stringify(grant), xPriv, issuer.issuerPublicKey], { cwd: rsDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).hello, '中文');
  assert.throws(() => sealGrantForDevice({ devicePkB64: devicePk, issuerPrivateKeyB64: Buffer.alloc(31).toString('base64'), aad, payload: {} }));
});

test('full 2.1 loopback E2E: apply -> review -> auto pair -> auto online -> pull -> source list, reject, auth, replace, isolation', { skip: process.platform !== 'win32' && 'Hospital credential storage requires Windows DPAPI' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'si21-e2e-'));
  const routesDir = join(dir, 'routes');
  await mkdir(routesDir, { recursive: true });
  const backend = await startPythonBackend(dir, randomBytes(32).toString('base64url'));
  t.after(async () => {
    await drvA?.close().catch(() => {});
    await drvRej?.close().catch(() => {});
    await drvA2?.close().catch(() => {});
    await backend.close().catch(() => {});
  });

  const adminJsonPath = join(dir, 'admin-home', 'admin.json');
  const presetOutPath = join(dir, 'preset-v21.json');
  // Real server-side CLI add-admin -> stdout JSON piped directly to local --token-stdin (SSH secure pipe pattern).
  const addAdm = spawnSync(PYTHON, ['-X', 'utf8', '-B', join(rsDir, 'admin_v2.py'), '--db', backend.dbPath, 'add-admin', '--label', 'ops-main'], {
    cwd: rsDir, encoding: 'utf8',
  });
  assert.equal(addAdm.status, 0, addAdm.stderr);
  const adminToken = JSON.parse(addAdm.stdout).adminToken;
  // Simulate PowerShell garbling non-ASCII fields in surrounding JSON: token regex fallback must still recover exact token.
  const garbledInput = '{"ok": true, "note": "broken"quote", "adminToken": "' + JSON.parse(addAdm.stdout).adminToken + '", "tail": "x"}';
  const prov = spawnSync(process.execPath, [adminScript, '--token-stdin', '--base-url', backend.baseUrl, '--out', adminJsonPath, '--preset-out', presetOutPath], {
    input: garbledInput, encoding: 'utf8',
  });
  assert.equal(prov.status, 0, prov.stderr);
  const provOut = JSON.parse(prov.stdout);
  assert.equal(prov.stdout.includes(adminToken), false, 'provisioning script never prints adminToken');
  const presetOnDisk = JSON.parse(await readFile(presetOutPath, 'utf8'));
  assert.deepEqual(presetOnDisk, provOut.hospitalPresetJson);
  assert.equal(JSON.stringify(presetOnDisk).includes(adminToken), false);
  assert.equal('issuerPrivateKey' in presetOnDisk, false);
  const adminOnDisk = JSON.parse(await readFile(adminJsonPath, 'utf8'));
  assert.equal(provOut.issuerPublicKey, issuerPublicKeyFromPrivate(adminOnDisk.issuerPrivateKey));
  assert.equal(provOut.hospitalPresetJson.baseUrl, backend.baseUrl);
  assert.equal(provOut.hospitalPresetJson.issuerPublicKey, provOut.issuerPublicKey);
  assert.equal(Object.keys(provOut.hospitalPresetJson).includes('adminToken'), false);

  const issuerPublicKey = provOut.issuerPublicKey;
  let drvA = null;
  let drvRej = null;
  let drvA2 = null;
  drvA = new HospitalDriver(join(dir, 'hospA'), backend.baseUrl, issuerPublicKey);
  drvRej = new HospitalDriver(join(dir, 'hospRej'), backend.baseUrl, issuerPublicKey);
  t.after(async () => {
    await drvA?.close().catch(() => {});
    await drvRej?.close().catch(() => {});
    await drvA2?.close().catch(() => {});
    await backend.close().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  // Pre-existing 2.0 route JSON on plugin workstation (upgrade scenario).
  await writeFile(join(routesDir, backend.legacy.routeId + '.json'), JSON.stringify({
    version: 2, baseUrl: backend.baseUrl, routeId: backend.legacy.routeId,
    requesterToken: backend.legacy.requesterToken, routeKey: backend.legacy.routeKey, label: '旧2.0路由',
  }), 'utf8');

  const { call } = await fixture(t, {
    server: {
      remoteV2: { configDir: routesDir, allowTestBaseUrl: true, pollIntervalMs: 100, tempDir: join(dir, 'staged') },
      remoteV2Admin: { configDir: routesDir, adminConfigPath: adminJsonPath, allowTestBaseUrl: true },
    },
    beforeCleanup: async () => {
      await drvA.close();
      await drvRej.close();
      if (drvA2) await drvA2.close();
      await backend.close();
    },
  });

  // Initial status shows legacy 2.0 route intact.
  const st0 = await invokeOk(call, 'panel_remote_v2_status', {});
  assert.ok(st0.routes.some(r => r.routeId === backend.legacy.routeId), '2.0 legacy route still listed');
  assert.equal(st0.configured, true);

  // Submit hospital A (生产) and hospital B (rejected path) and a wrong-name-env test later.
  const subA = await drvA.call(submitSpec('同名医院', '生产', backend.atelierA, { deviceName: '院A终端' }));
  assert.equal(subA.ok, true, JSON.stringify(subA));
  assert.ok(subA.result.verificationCode.includes('-'));

  // Web shared panel session can call admin overview via HTTP RPC (proves plugin + Web share page/tools).
  const { startWeb } = await import('../web-server.mjs');
  const web = await startWeb({
    port: 0,
    python: PYTHON,
    remoteV2: { configDir: routesDir, allowTestBaseUrl: true, pollIntervalMs: 100, tempDir: join(dir, 'staged-web') },
    remoteV2Admin: { configDir: routesDir, adminConfigPath: adminJsonPath, allowTestBaseUrl: true },
  });
  try {
    const webUrl = new URL(web.url);
    const origin = webUrl.origin;
    const token = webUrl.hash.slice(1);
    const sRes = await fetch(origin + '/session', { method: 'POST', headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(sRes.status, 201);
    const { session } = await sRes.json();
    const rpc = await fetch(origin + '/rpc', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, name: 'panel_remote_v2_admin_overview', arguments: {} }),
    });
    assert.equal(rpc.status, 200);
    const rpcBody = await rpc.json();
    assert.equal(rpcBody.structuredContent.pendingCount, 1);
    assert.ok(!JSON.stringify(rpcBody).includes(adminToken));
  } finally {
    await web.close();
  }

  const ov1 = await invokeOk(call, 'panel_remote_v2_admin_overview', {});
  assert.equal(ov1.pendingCount, 1);
  assert.ok(!JSON.stringify(ov1).includes(adminToken));
  assert.ok(!JSON.stringify(ov1).includes(adminOnDisk.issuerPrivateKey));

  // Wrong verification code rejected & audited on server; confirmedOnSite=false rejected by schema.
  const wrongCode = await invokeErr(call, 'panel_remote_v2_admin_approve', {
    appId: subA.result.appId, verificationCode: 'ZZZZ-9999', confirmedOnSite: true,
  });
  assert.match(wrongCode, /核验码/);
  await invokeErr(call, 'panel_remote_v2_admin_approve', {
    appId: subA.result.appId, verificationCode: subA.result.verificationCode, confirmedOnSite: false,
  });

  // Approve hospital A with standardName + project binding.
  const projA = join(dir, 'project-a');
  await mkdir(projA, { recursive: true });
  const apA = await invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: subA.result.appId, verificationCode: subA.result.verificationCode, confirmedOnSite: true,
    standardName: '标准名甲医院', projectRoot: projA, reason: '现场核对通过',
  });
  assert.equal(apA.ok, true);
  assert.match(apA.routeId, HEX16_RE);
  assert.ok(!JSON.stringify(apA).includes(adminToken));
  assert.equal(apA.reusedRoute, false);

  // Hospital A auto-pairs & starts foreground agent without second click.
  const activeA = await drvA.pollUntilActivated();
  assert.equal(activeA.standardName, '标准名甲医院');
  assert.equal(activeA.routeId, apA.routeId);

  // Route profile on disk holds routeKey/requesterToken, but server SQLite DB must NEVER contain routeKey or tokens plaintext.
  const profA = await getRequesterTokenFromProfile(routesDir, apA.routeId);
  const dbRaw = await readFile(backend.dbPath);
  assert.equal(dbRaw.includes(Buffer.from(profA.routeKey, 'utf8')), false, 'routeKey plaintext must not be on relay DB');
  assert.equal(dbRaw.includes(Buffer.from(profA.requesterToken, 'utf8')), false, 'requesterToken plaintext must not be on relay DB');
  assert.equal(dbRaw.includes(Buffer.from('local-only', 'utf8')), false, 'DB password must not be on relay DB');
  assert.equal(dbRaw.includes(Buffer.from(backend.atelierA, 'utf8')), false, 'Atelier URL must not be on relay DB');

  // Wait online via panel status, then submit task with projectRoot and receive verified source into stage.
  await waitFor(async () => {
    const s = await invokeOk(call, 'panel_remote_v2_status', { routeId: apA.routeId });
    return s.online === true;
  }, 'route A online', { timeoutMs: 15000, intervalMs: 200 });

  const subTaskA = await invokeOk(call, 'panel_remote_v2_submit', {
    routeId: apA.routeId, deviceId: apA.deviceId, patterns: ['Exact.One.cls'], projectRoot: projA,
  });
  const resA = await trackV2(call, apA.routeId, subTaskA.taskId);
  assert.equal(resA.ok, true, resA.error);
  assert.equal(resA.confirmed, true);
  assert.equal(resA.items.length, 1);
  assert.match(resA.items[0].name, /Exact\.One\.cls/);
  assert.ok(resA.items[0].stage_id, 'staged item has stage_id for import list');
  assert.ok(Buffer.from(await readFile(resA.items[0].path)).includes(Buffer.from('MARKER_SITE_A')), 'source comes from site A database');

  // Cross-requester task isolation on relay: routeB requesterToken cannot read routeA task (404).
  // Create hospital A2 (same hospital name, 测试 env) -> separate routeId and routeKey.
  const drvB = new HospitalDriver(join(dir, 'hospB'), backend.baseUrl, issuerPublicKey);
  t.after(() => drvB.close());
  const subB = await drvB.call(submitSpec('同名医院', '测试', backend.atelierB));
  assert.equal(subB.ok, true);
  const apB = await invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: subB.result.appId, verificationCode: subB.result.verificationCode, confirmedOnSite: true,
  });
  assert.notEqual(apB.routeId, apA.routeId, 'same hospital different environment gets distinct routeId');
  const profB = await getRequesterTokenFromProfile(routesDir, apB.routeId);
  assert.notEqual(profB.routeKey, profA.routeKey, 'different routes have independent routeKeys');

  // Explicit uncompleted reissue recovery BEFORE hospital completes activation: preserves routeKey and profile.
  const uncompletedReissue = await invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: subB.result.appId, verificationCode: subB.result.verificationCode, confirmedOnSite: true,
    reissue: true, routeId: apB.routeId,
  });
  assert.equal(uncompletedReissue.ok, true);
  const profBAfterReissue = await getRequesterTokenFromProfile(routesDir, apB.routeId);
  assert.equal(profBAfterReissue.routeKey, profB.routeKey, 'uncompleted reissue never loses routeKey');
  assert.equal(profBAfterReissue.requesterToken, profB.requesterToken, 'reused requesterToken preserved');

  const crossGet = await fetch(`${backend.baseUrl}/tasks/${subTaskA.taskId}`, { headers: { Authorization: 'Bearer ' + profB.requesterToken } });
  assert.equal(crossGet.status, 404, 'cross-route task read returns 404');

  await drvB.pollUntilActivated();
  const projB = join(dir, 'project-b');
  await mkdir(projB, { recursive: true });
  await invokeOk(call, 'panel_remote_v2_bind_project', { root: projB, routeId: apB.routeId });

  // Cross-hospital project submit blocked by binding: projB bound to routeB, submitting to routeA rejected locally.
  const crossSubMsg = await invokeErr(call, 'panel_remote_v2_submit', {
    routeId: apA.routeId, deviceId: apA.deviceId, patterns: ['Exact.One.cls'], projectRoot: projB,
  });
  assert.match(crossSubMsg, /绑定路由|串院/);
  const subTaskB = await invokeOk(call, 'panel_remote_v2_submit', {
    routeId: apB.routeId, deviceId: apB.deviceId, patterns: ['Exact.One.cls'], projectRoot: projB,
  });
  const resB = await trackV2(call, apB.routeId, subTaskB.taskId);
  assert.equal(resB.ok, true);
  assert.ok(Buffer.from(await readFile(resB.items[0].path)).includes(Buffer.from('MARKER_SITE_B')), 'env B task reads site B source, not site A');

  // Rejection path: hospital Rej rejected with reason -> poll gets reason, no credentials, no route added.
  const subR = await drvRej.call(submitSpec('拒绝医院', '生产', backend.atelierA));
  await invokeErr(call, 'panel_remote_v2_admin_reject', { appId: subR.result.appId, reason: '' });
  const rejRes = await invokeOk(call, 'panel_remote_v2_admin_reject', { appId: subR.result.appId, reason: '现场无人确认命名空间' });
  assert.equal(rejRes.status, 'rejected');
  const rPoll = await drvRej.call({ cmd: 'poll' });
  assert.equal(rPoll.result.status, 'rejected');
  assert.equal(rPoll.result.reason, '现场无人确认命名空间');
  await assert.rejects(readFile(join(dir, 'hospRej', 'user-credential.bin')));

  // New device explicit replacement on route A: new device keypair replaces old device A, revoking old permission.
  const oldDevIdA = apA.deviceId;
  drvA2 = new HospitalDriver(join(dir, 'hospA-replacement'), backend.baseUrl, issuerPublicKey);
  const subA2 = await drvA2.call(submitSpec('同名医院', '生产', backend.atelierA));
  assert.equal(subA2.ok, true);
  // Cross-route replace guard: replaceDeviceId from route B rejected when approving A2.
  const crossReplaceMsg = await invokeErr(call, 'panel_remote_v2_admin_approve', {
    appId: subA2.result.appId, verificationCode: subA2.result.verificationCode, confirmedOnSite: true,
    routeId: apA.routeId, replaceDeviceId: apB.deviceId,
  });
  assert.match(crossReplaceMsg, /不一致|替换/);

  const apA2 = await invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: subA2.result.appId, verificationCode: subA2.result.verificationCode, confirmedOnSite: true,
    routeId: apA.routeId, replaceDeviceId: oldDevIdA, projectRoot: projA,
  });
  assert.equal(apA2.routeId, apA.routeId, 'reused route for replacement');
  assert.notEqual(apA2.deviceId, oldDevIdA, 'replacement creates explicit new device identity');
  const profA2 = await getRequesterTokenFromProfile(routesDir, apA.routeId);
  assert.equal(profA2.routeKey, profA.routeKey, 'routeKey preserved when reusing route');

  await drvA2.pollUntilActivated();
  // Old device A token is now invalid (revoked) and old hospital agent stops working.
  await waitFor(async () => {
    const st = await drvA.call({ cmd: 'agent_status' });
    return st.agent?.state === 'disabled' || st.agent?.online === false;
  }, 'old replaced device agent loses permission', { timeoutMs: 15000, intervalMs: 300 });

  const ovEnd = await invokeOk(call, 'panel_remote_v2_admin_overview', {});
  const routeAInOv = ovEnd.routes.find(r => r.routeId === apA.routeId);
  assert.ok(routeAInOv.devices.some(d => d.deviceId === oldDevIdA && d.revoked), 'old device shown revoked in admin overview');
  assert.ok(routeAInOv.devices.some(d => d.deviceId === apA2.deviceId && !d.revoked), 'new device active');
  // Other route B untouched by replacement.
  assert.equal(ovEnd.routes.find(r => r.routeId === apB.routeId).status, 'active');

  // Repeat click on COMPLETED app: plain repeat is idempotent (no rotation), explicit reissue on completed is refused.
  const repeat = await invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: subA2.result.appId, verificationCode: subA2.result.verificationCode, confirmedOnSite: true,
    routeId: apA.routeId, projectRoot: projA,
  });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.alreadyApproved, true);
  assert.equal(repeat.idempotentRepeat, true);
  const profAAfterRepeat = await getRequesterTokenFromProfile(routesDir, apA.routeId);
  assert.equal(profAAfterRepeat.routeKey, profA.routeKey, 'repeat approval never loses routeKey');
  assert.equal(profAAfterRepeat.requesterToken, profA.requesterToken, 'repeat approval never rotates requesterToken on completed');
  const completedReissueMsg = await invokeErr(call, 'panel_remote_v2_admin_approve', {
    appId: subA2.result.appId, verificationCode: subA2.result.verificationCode, confirmedOnSite: true, reissue: true,
  });
  assert.match(completedReissueMsg, /已完成/);

  // Concurrent approvals of the SAME pending app via MCP serialize cleanly: one route, one routeKey, all succeed without leaks.
  const drvConc = new HospitalDriver(join(dir, 'hospConc'), backend.baseUrl, issuerPublicKey);
  t.after(() => drvConc.close());
  const subC = await drvConc.call(submitSpec('并发插件医院', '生产', backend.atelierA));
  assert.equal(subC.ok, true);
  const concResults = await Promise.all([1, 2, 3].map(() => invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: subC.result.appId, verificationCode: subC.result.verificationCode, confirmedOnSite: true,
  })));
  assert.ok(concResults.every(r => r.ok && r.routeId === concResults[0].routeId));
  assert.equal(concResults[0].alreadyApproved === false, true);
  assert.ok(concResults.slice(1).every(r => r.idempotentRepeat === true), 'second/third concurrent calls are idempotent repeats');
  const profConc = await getRequesterTokenFromProfile(routesDir, concResults[0].routeId);
  const activeOut = await drvConc.pollUntilActivated();
  assert.equal(activeOut.routeId, concResults[0].routeId);
  assert.ok(!JSON.stringify(concResults).includes(profConc.routeKey) && !JSON.stringify(concResults).includes(profConc.requesterToken));
  const dbAfterConc = await readFile(backend.dbPath);
  assert.equal(dbAfterConc.includes(Buffer.from(profConc.requesterToken, 'utf8')), false, 'requesterToken never written plaintext to DB/WAL');

  // Audit preserved and contains original hospital & standard name alias, with no plaintext secrets.
  const auditPy = spawnSync(PYTHON, ['-X', 'utf8', '-c',
    `import sys, json, relay_v2
s = relay_v2.Store(sys.argv[1], poll_min_interval=0)
print(json.dumps(s.audit_query(limit=2000), ensure_ascii=False))`, backend.dbPath], { cwd: rsDir, encoding: 'utf8' });
  const audit = JSON.parse(auditPy.stdout);
  const auditStr = JSON.stringify(audit);
  assert.ok(auditStr.includes('标准名甲医院') || auditStr.includes('"ops-node"'));
  assert.ok(auditStr.includes('application.rejected'));
  assert.ok(auditStr.includes('replaced'));
  assert.ok(!auditStr.includes(profA.requesterToken) && !auditStr.includes(adminToken));
});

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

function walkNodes(root) {
  const out = [root];
  for (const c of root.children || []) out.push(...walkNodes(c));
  return out;
}

test('panel hospital management page approves via DOM, refreshes pull list, auto-selects route on project switch and enters source list', { skip: process.platform !== 'win32' && 'Hospital credential storage requires Windows DPAPI' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'si21-panel-vm-'));
  const routesDir = join(dir, 'routes');
  await mkdir(routesDir, { recursive: true });
  const adminToken = randomBytes(32).toString('base64url');
  const backend = await startPythonBackend(dir, adminToken);
  const issuerPriv = randomBytes(32).toString('base64');
  // Write admin.json directly using issuerPrivateKey valid raw32 base64 -> derive pubkey via module helper.
  const adminJsonPath = join(dir, 'admin.json');
  await writeFile(adminJsonPath, JSON.stringify({ version: 1, baseUrl: backend.baseUrl, adminToken, issuerPrivateKey: issuerPriv }), 'utf8');
  const issuerPk = issuerPublicKeyFromPrivate(issuerPriv);
  const drv1 = new HospitalDriver(join(dir, 'h1'), backend.baseUrl, issuerPk);
  const drv2 = new HospitalDriver(join(dir, 'h2'), backend.baseUrl, issuerPk);

  t.after(async () => {
    await drv1.close();
    await drv2.close();
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  });

  const current = await fixture(t, {
    native: createNative(),
    server: {
      remoteV2: { configDir: routesDir, allowTestBaseUrl: true, pollIntervalMs: 100, tempDir: join(dir, 'staged') },
      remoteV2Admin: { configDir: routesDir, adminConfigPath: adminJsonPath, allowTestBaseUrl: true },
    },
  });
  const { call } = current;

  const sub1 = await drv1.call(submitSpec('面板医院甲', '生产', backend.atelierA));
  assert.equal(sub1.ok, true);

  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  const elements = new Map();
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new FakeElement('div', match[1]));
  elements.get('conflict').value = 'skip';
  const document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement(tag); },
    addEventListener() {},
  };
  const window = {
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    sourceIntakeHost: {
      call(name, args = {}) {
        return call(name, args).then(r => {
          if (r.isError) throw new Error(r.content?.[0]?.text || '工具错误');
          return r.structuredContent;
        });
      },
      onClose() {},
    },
  };
  vm.runInNewContext(source, { window, document, Intl, Date, Math, JSON, console, setTimeout, clearTimeout });
  await waitForPanelReady(elements);

  // Open hospital management tab from tab menu (in ＋ menu, not in default open tabs).
  const menuItem = walkNodes(elements.get('tab-menu')).find(n => n.getAttribute('data-menu-tab') === 'hospitals');
  assert.ok(menuItem, '医院管理 exists in tab menu');
  await menuItem.emit('click');
  assert.equal(elements.get('tab-panel-hospitals').hidden, false);

  await waitFor(() => elements.get('hospital-admin-apps').children.length >= 1, 'pending card rendered', { timeoutMs: 15000 });
  const card = elements.get('hospital-admin-apps').children[0];
  const nodes = walkNodes(card);
  const codeInput = nodes.find(n => n.tagName === 'INPUT' && n.type !== 'checkbox');
  const onsiteBox = nodes.find(n => n.tagName === 'INPUT' && n.type === 'checkbox');
  assert.ok(codeInput && onsiteBox, 'code input & onsite checkbox rendered');
  const replaceSel = nodes.find(n => n.tagName === 'SELECT' && walkNodes(n).some(o => o.textContent?.includes('不替换旧设备')));
  assert.ok(replaceSel && replaceSel.value === '', 'replacement selector defaults to explicit none');
  assert.equal(codeInput.value, '', 'code input starts empty (must be typed, not pre-filled)');
  const approveBtn = nodes.find(n => n.tagName === 'BUTTON' && n.textContent === '通过并自动配对');
  // Clicking approve without explicit onsite confirmation or code must NOT approve.
  await approveBtn.emit('click');
  assert.equal((await invokeOk(call, 'panel_remote_v2_admin_overview', {})).pendingCount, 1, 'no approval without explicit onsite checkbox');

  codeInput.value = sub1.result.verificationCode;
  onsiteBox.checked = true;
  // Set standardName input (second text-like input after code).
  const textInputs = nodes.filter(n => n.tagName === 'INPUT' && n.type !== 'checkbox');
  textInputs[1].value = '标准面板医院甲';
  await approveBtn.emit('click');

  // Route auto-written & pull list refreshed in background without manual route JSON copying.
  await waitFor(() => elements.get('remote-v2-hint').textContent.includes('1 个 v2 路由配置'), 'pull route list refreshed', { timeoutMs: 15000 });
  const routeId1 = elements.get('remote-v2-route').value;
  assert.ok(HEX16_RE.test(routeId1), 'selected routeId set in pull dropdown: ' + elements.get('hospital-admin-status').textContent);
  assert.match(elements.get('hospital-admin-status').textContent, /配对成功|自动/);

  await drv1.pollUntilActivated();

  // Second route for same hospital name different env approved via MCP to test project auto-selection.
  const sub2 = await drv2.call(submitSpec('面板医院甲', '测试', backend.atelierB));
  const ap2 = await invokeOk(call, 'panel_remote_v2_admin_approve', {
    appId: sub2.result.appId, verificationCode: sub2.result.verificationCode, confirmedOnSite: true,
  });
  assert.notEqual(ap2.routeId, routeId1);

  const projA = join(dir, 'projA');
  const projB = join(dir, 'projB');
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });
  // Bind route1 to projA and route2 to projB via panel bind button then MCP.
  await invokeOk(call, 'panel_remote_v2_bind_project', { root: projA, routeId: routeId1 });
  await invokeOk(call, 'panel_remote_v2_bind_project', { root: projB, routeId: ap2.routeId });

  // ap2 was approved directly over MCP above; refresh pull list so panel sees the second route profile.
  await elements.get('remote-v2-refresh-routes').emit('click');
  await waitFor(() => elements.get('remote-v2-hint').textContent.includes('2 个 v2 路由配置'), 'second route in pull list', { timeoutMs: 10000 });

  await drv2.pollUntilActivated();

  // Switch project to projB -> auto selects route2; switch to projA -> auto selects route1.
  const rootEl = elements.get('root');
  rootEl.value = projB;
  await rootEl.emit('change');
  await waitFor(() => elements.get('remote-v2-route').value === ap2.routeId, 'project B auto selects route B', { timeoutMs: 10000 });
  rootEl.value = projA;
  await rootEl.emit('change');
  await waitFor(() => elements.get('remote-v2-route').value === routeId1, 'project A auto selects route A', { timeoutMs: 10000 });
  assert.ok(elements.get('remote-v2-binding-hint').textContent.includes('绑定'));

  // Pull source from route1 via panel UI -> enters source list -> preview ready without writing business project.
  const patEl = elements.get('remote-v2-patterns');
  patEl.value = 'Exact.One.cls';
  await patEl.emit('input');
  await elements.get('remote-v2-submit').emit('click');
  await waitFor(() => elements.get('source-list').children.length >= 1, 'v2 source entered pending import list', { timeoutMs: 20000 });
  assert.equal(elements.get('source-list').children.length, 1);
  const businessFilesBefore = (await import('node:fs/promises')).readdir(projA);
  assert.deepEqual(await businessFilesBefore, [], 'business project untouched before preview/import');
  await elements.get('preview').emit('click');
  await waitFor(() => elements.get('preview-summary').textContent.includes('可导入'), 'preview ready', { timeoutMs: 15000 });

  // Completed applications in history are read-only (no repeat approve/reissue buttons rendered).
  await elements.get('hospital-admin-refresh').emit('click');
  await waitFor(() => walkNodes(elements.get('hospital-admin-history')).some(n => n.textContent.includes('已完成上线')), 'completed history read-only note', { timeoutMs: 10000 });
  const histButtons = walkNodes(elements.get('hospital-admin-history')).filter(n => n.tagName === 'BUTTON');
  assert.equal(histButtons.length, 0, 'completed history cards never offer reissue buttons');

  // DOM never contains admin token, issuer private key, routeKey or requesterToken.
  const prof = await getRequesterTokenFromProfile(routesDir, routeId1);
  const allDom = walkNodes(elements.get('tab-panels')).map(n => `${n.textContent}\n${n.value}`).join('\n')
    + [...elements.values()].map(e => `${e.textContent}\n${e.value}`).join('\n');
  assert.ok(!allDom.includes(adminToken), 'adminToken never in DOM');
  assert.ok(!allDom.includes(issuerPriv), 'issuerPrivateKey never in DOM');
  assert.ok(!allDom.includes(prof.routeKey), 'routeKey never in DOM');
  assert.ok(!allDom.includes(prof.requesterToken), 'requesterToken never in DOM');
});
