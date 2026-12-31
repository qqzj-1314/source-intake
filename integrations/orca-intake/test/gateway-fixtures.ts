import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {sha} from '../src/archive-input.ts';
import {createGateway} from '../src/gateway.ts';
import {
  canonicalBindingRoot, deriveV2Key, loadProjectBindings, openV2, sealV2, type TaskStatus,
} from '../src/managed/remote-v2-client.mjs';
import type {GatewaySite, RemoteBinding, RemoteContext} from '../src/prepare-types';

export const file = 'csp/med/Demo.js';
export const guard = async () => {};
export function item(name: string, bytes = Buffer.from('let known = 1;')) {
  return {name, size: bytes.length, sha256: sha(bytes), data: bytes.toString('base64')};
}
export const code = (code: string) => (e: unknown) => (e as NodeJS.ErrnoException)?.code === code;

function identity(baseDir: string, side: 'a' | 'b') {
  const hospital = (side === 'a' ? '甲' : '乙') + '模拟医院';
  const campus = '东院区';
  const routeId = side.repeat(16);
  const deviceId = (side === 'a' ? '1' : '2').repeat(32);
  const routeKey = randomBytes(32);
  const token = randomBytes(32).toString('base64url');
  const profile = {version: 2, routeId, baseUrl: 'https://isolated-' + side + '.example.test/source-exchange/v2',
    requesterToken: token, routeKey: routeKey.toString('base64'), label: '隔离配对'};
  const site: GatewaySite = {hospital, campus, version: 'V1', baseDir,
    root: join(baseDir, hospital, '100001-' + side.repeat(12))};
  const route = {routeId, hospital: hospital + '原始登记名', standardName: hospital, campus,
    environment: side === 'a' ? '生产' : '测试', namespace: side === 'a' ? 'HIS' : 'OTHER',
    status: 'active', policySha256: side.repeat(64), disabled: false, label: '路由标签'};
  return {site, profile, token, routeKey, routeId, deviceId, route,
    devices: [{deviceId, name: '模拟设备', online: true, disabled: false}]};
}
type Identity = ReturnType<typeof identity>;
type Task = {pair: Identity; status: TaskStatus; cipher: Buffer; request: {patterns: string[]}};

// Adapted from desktop plugin/test/fixtures/managed-relay.mjs. Both sides
// authenticate independently, inspect real v2 request envelopes and issue
// encrypted, task-bound replies. This transport has no network fallback.
export async function fixture(t: TestContext, paired = true) {
  const dir = await mkdtemp(join(tmpdir(), 'orca-isolated-p2c-'));
  t.after(async () => rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));
  const configDir = join(dir, 'private', 'routes');
  const base = join(dir, 'archives');
  const a = identity(base, 'a'), b = identity(base, 'b');
  const profilePath = (pair: Identity) => join(configDir, pair.routeId + '.json');
  async function saveProfile(pair: Identity) {
    await mkdir(configDir, {recursive: true});
    await writeFile(profilePath(pair), JSON.stringify(pair.profile));
  }
  if (paired) await Promise.all([saveProfile(a), saveProfile(b)]);
  const bindings = () => loadProjectBindings({configDir});
  async function bindRow(root: string, routeId: string | null, updatedAt = Date.now()) {
    const records = await bindings();
    const k = canonicalBindingRoot(root);
    if (routeId) records[k] = {root, routeId, updatedAt};
    else delete records[k];
    await writeFile(join(dirname(configDir), 'project-routes.json'), JSON.stringify({version: 1, bindings: records}));
  }
  async function archive(site: GatewaySite) {
    await mkdir(site.root, {recursive: true});
    await writeFile(join(site.root, '需求说明.md'), '<!-- orca-intake:' + randomUUID() + ' -->\n# 需求说明\n');
  }

  const tasks = new Map<string, Task>();
  const events: string[] = [];
  const counts = {routes: 0, gets: 0, puts: 0, downloads: 0, acks: 0};
  const faults = {
    lostPut: false, ack: 'ok', routeError: 0, forgedPut: false,
    onRoute: async (_pair: Identity) => {}, onDownload: async (_task: Task) => {}, onPut: async (_task: Task) => {},
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
  function task(taskId: string) {
    const entry = tasks.get(taskId);
    assert.ok(entry, 'original task must exist');
    return entry;
  }
  function seal(taskId: string, overrides: Record<string, unknown> = {}) {
    const row = task(taskId), pair = row.pair;
    const {routeId, deviceId} = pair;
    const value = {version: 2, kind: 'result', routeId, deviceId, taskId, namespace: pair.route.namespace,
      ok: true, files: [item(file)], ...overrides};
    row.cipher = sealV2(deriveV2Key(pair.routeKey, 'res'), ['si-v2/res', routeId, deviceId, taskId].join('/'),
      Buffer.from(JSON.stringify(value)));
    Object.assign(row.status, {hasResult: true, resultSha256: sha(row.cipher), status: value.ok ? 'succeeded' : 'failed'});
    return row;
  }
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.cache, 'no-store');
    const pair = [a, b].find(p => String(input).startsWith(p.profile.baseUrl + '/'));
    assert.ok(pair);
    assert.ok(new Headers(init.headers).get('authorization') === 'Bearer ' + pair.token, 'isolated target credentials');
    const path = String(input).slice(pair.profile.baseUrl.length);
    const method = init.method ?? 'GET';
    if (path === '/route' && method === 'GET') {
      counts.routes++;
      if (faults.routeError) return json({error: 'INTERNAL', message: pair.token}, faults.routeError);
      const data = json({route: pair.route, devices: pair.devices, online: pair.devices.some(d => d.online)});
      await faults.onRoute(pair);
      return data;
    }
    const m = /^\/tasks\/([a-f0-9]{32})(\/result|\/ack)?$/.exec(path);
    assert.ok(m);
    const taskId = m[1];
    if (method === 'PUT' && !m[2]) {
      counts.puts++;
      events.push('PUT');
      assert.ok(!tasks.has(taskId));
      assert.ok(Buffer.isBuffer(init.body));
      const buffer = init.body, split = buffer.indexOf(10);
      const meta = JSON.parse(buffer.subarray(0, split).toString());
      assert.deepEqual(Object.keys(meta).sort(), ['deviceId','expiresAt','requestSha256']);
      const cipher = buffer.subarray(split + 1);
      assert.equal(sha(cipher), meta.requestSha256);
      assert.equal(meta.deviceId, pair.deviceId);
      const req = JSON.parse(openV2(cipher, deriveV2Key(pair.routeKey, 'req'),
        ['si-v2/req', pair.routeId, pair.deviceId, taskId].join('/')).toString());
      assert.deepEqual([req.version, req.kind, req.routeId, req.deviceId, req.taskId, req.namespace, req.expiresAt],
        [2, 'request', pair.routeId, pair.deviceId, taskId, pair.route.namespace, meta.expiresAt]);
      assert.ok(!buffer.includes(file));
      tasks.set(taskId, {pair, cipher: Buffer.alloc(0), request: req,
        status: {routeId: pair.routeId, deviceId: pair.deviceId, taskId, expiresAt: req.expiresAt,
          status: 'queued', hasResult: false}});
      await faults.onPut(task(taskId));
      if (faults.lostPut) throw Error('simulated disconnect ' + pair.token);
      return json({taskId: faults.forgedPut ? '0'.repeat(32) : taskId, status: 'queued', expiresAt: meta.expiresAt}, 201);
    }
    const row = tasks.get(taskId);
    if (!row || row.pair !== pair) return json({error: 'TASK_NOT_FOUND', message: pair.token}, 404);
    if (method === 'GET' && !m[2]) {
      counts.gets++;
      return json(row.status);
    }
    if (method === 'GET' && m[2] === '/result') {
      counts.downloads++;
      events.push('GET result');
      await faults.onDownload(row);
      return new Response(Uint8Array.from(row.cipher));
    }
    if (method === 'POST' && m[2] === '/ack') {
      counts.acks++;
      events.push('ACK');
      assert.equal(init.body, '{}');
      if (faults.ack === 'fail') return json({message: pair.token}, 500);
      if (faults.ack === 'ambiguous') return json({ok: true});
      if (faults.ack === 'forged') return json({status: 'confirmed', taskId: '0'.repeat(32)});
      Object.assign(row.status, {status: 'confirmed', hasResult: false, resultSha256: null});
      if (faults.ack === 'lost') throw Error('simulated lost ACK');
      return json({taskId, status: 'confirmed', duplicate: false});
    }
    throw Error('unexpected request');
  };

  const restart = () => createGateway({configDir, fetchImpl});
  const gateway = restart();
  async function bind(pair = a) {
    const [target] = await gateway.targets(pair.site);
    assert.ok(target);
    await archive(pair.site);
    return gateway.bind(pair.site, target, guard);
  }
  const contextPath = join(dir, 'record.json');
  async function record(context: RemoteContext) {
    await writeFile(contextPath, JSON.stringify(context), {flush: true});
    events.push('record');
  }
  async function recover(): Promise<RemoteContext> {
    return JSON.parse(await readFile(contextPath, 'utf8'));
  }
  async function submit(binding: RemoteBinding, names = [file]) {
    await gateway.submit(binding, names, record, guard);
    return recover();
  }
  return {dir, configDir, a, b, saveProfile, profilePath, bindings, bindRow, archive, tasks, task, events, counts,
    faults, seal, gateway, restart, bind, record, recover, submit, fetchImpl};
}
