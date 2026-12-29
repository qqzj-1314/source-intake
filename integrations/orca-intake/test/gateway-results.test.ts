import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from '../src/archive-input.ts';
import type {RemoteResult} from '../src/prepare-types';
import {code, file, fixture, guard, item} from './gateway-fixtures.ts';

test('authenticate the original task and request list before any poll, including queued and ACK-only status', async t => {
  const f = await fixture(t), binding = await f.bind(), ctx = await f.submit(binding);
  for (const change of [
    {taskId: 'f'.repeat(32)}, {deviceId: f.b.deviceId}, {routeId: f.b.routeId}, {namespace: 'OTHER'},
    {projectRoot: f.b.site.root}, {expiresAt: ctx.expiresAt + 1}, {patterns: ['csp/other.js']}, {proof: undefined},
  ]) {
    await assert.rejects(f.restart().poll(binding, {...ctx, ...change}, guard, false, guard), code('INVALID_RESULT'));
  }
  assert.equal(f.counts.gets, 0);
  const row = f.task(ctx.taskId), original = {...row.status};
  for (const change of [
    {taskId: 'f'.repeat(32)}, {deviceId: f.b.deviceId}, {routeId: f.b.routeId}, {namespace: 'OTHER'},
    {expiresAt: ctx.expiresAt + 1}, {hasResult: true}, {status: 'impossible'},
  ]) {
    row.status = {...original, ...change};
    for (const ackOnly of [false, true]) {
      await assert.rejects(f.restart().poll(binding, ctx, guard, ackOnly, guard), code('INVALID_RESULT'));
    }
  }
  row.status = {...original, status: 'expired'};
  assert.equal(await f.gateway.poll(binding, ctx, guard, false, guard), 'expired');
  assert.equal(await f.gateway.poll(binding, ctx, guard, true, guard), 'expired');
  row.status.status = 'cancelled';
  assert.equal(await f.gateway.poll(binding, ctx, guard, false, guard), 'failed');
  assert.deepEqual([f.counts.puts, f.counts.downloads, f.counts.acks], [1, 0, 0]);
});

test('reject forged source identity, bad cipher/file hashes, extra, duplicate, case-shifted or escaping names as a whole', async t => {
  const f = await fixture(t), binding = await f.bind(), ctx = await f.submit(binding, [file,'web.Demo.cls']);
  const valid = item(file);
  let calls = 0;
  const rejected = () => assert.rejects(f.gateway.poll(binding, ctx, async () => {calls++;}, false, guard),
    code('INVALID_RESULT'));
  for (const change of [
    {version: 1}, {taskId: '0'.repeat(32)}, {deviceId: f.b.deviceId}, {routeId: f.b.routeId},
    {namespace: 'OTHER'}, {namespace: ['HIS']}, {ok: false, files: [valid]}, {files: []},
    {files: [valid, item('med/Extra.js')]}, {files: [valid, valid]},
    {files: [item('/' + file)]}, {files: [item(file.toLowerCase())]}, {files: [item('../Demo.js')]},
    {files: [item('med\\Demo.js')]}, {files: [{...valid, sha256: '0'.repeat(64)}]},
    {files: [{...valid, size: valid.size + 1}]}, {files: [{...valid, data: valid.data + ' '}]},
  ]) {
    f.seal(ctx.taskId, change);
    await rejected();
  }
  f.seal(ctx.taskId).status.resultSha256 = 'f'.repeat(64);
  await rejected();
  const tampered = f.seal(ctx.taskId);
  tampered.cipher[0] ^= 1;
  tampered.status.resultSha256 = sha(tampered.cipher);
  await rejected();
  f.seal(ctx.taskId).status.status = 'failed';
  await rejected();
  assert.deepEqual([calls, f.counts.puts, f.counts.acks], [0, 1, 0]);
});

test('a verified proper subset remains partial, the failure receipt carries no remote text or leaked secrets', async t => {
  const f = await fixture(t), binding = await f.bind();
  const first = await f.submit(binding, [file, 'web.Demo.cls']);
  f.seal(first.taskId);
  const saved: RemoteResult[] = [];
  const persist = async (value: RemoteResult) => {saved.push(value); f.events.push('persist');};
  assert.equal(await f.gateway.poll(binding, first, persist, false, guard), 'confirmed');
  assert.deepEqual(saved[0].files.map(x => x.file), [file]);
  assert.deepEqual(first.patterns, [file, 'web.Demo.cls']);
  const second = await f.submit(binding, ['web.Demo.cls']);
  f.seal(second.taskId, {ok: false, files: [], errorCode: 'SCOPE_DENIED', error: f.a.token});
  assert.equal(await f.gateway.poll(binding, second, persist, false, guard), 'confirmed');
  assert.equal(saved[1].ok, false);
  assert.deepEqual(saved[1].files, []);
  assert.match(saved[1].issue ?? '', /范围/);
  assert.ok(!JSON.stringify(saved).includes(f.a.token));
  assert.deepEqual(f.events, [...Array(2)].flatMap(() => ['record', 'PUT', 'GET result', 'persist', 'ACK']));
});

test('disabled or revoked device cannot retrieve, offline device can reconcile already exported bytes', async t => {
  const f = await fixture(t), binding = await f.bind(), ctx = await f.submit(binding);
  f.seal(ctx.taskId);
  const poll = () => f.gateway.poll(binding, ctx, guard, false, guard);
  const device = f.a.devices[0];
  f.a.devices = [];
  await assert.rejects(poll(), code('TARGET_CHANGED'));
  f.a.devices = [device];
  device.disabled = true;
  await assert.rejects(poll(), code('TARGET_CHANGED'));
  device.disabled = false;
  f.a.route.namespace = 'OTHER';
  await assert.rejects(poll(), code('TARGET_CHANGED'));
  f.a.route.namespace = ctx.namespace;
  assert.equal(f.counts.downloads, 0);
  device.online = false;
  assert.equal(await poll(), 'confirmed');
  assert.deepEqual([f.counts.puts, f.counts.downloads, f.counts.acks], [1, 1, 1]);
});

test('a binding changed during transfer blocks persistence and ACK, even if the route ID stayed the same', async t => {
  const f = await fixture(t), binding = await f.bind(), ctx = await f.submit(binding);
  f.seal(ctx.taskId);
  f.faults.onDownload = async () => f.bindRow(binding.root, f.a.routeId, 123);
  let calls = 0;
  await assert.rejects(f.gateway.poll(binding, ctx, async () => {calls++;}, false, guard), code('TARGET_CHANGED'));
  assert.deepEqual([calls, f.counts.downloads, f.counts.acks], [0, 1, 0]);
});

test('persist failure prevents ACK, post-persistence drift or cancellation preserves an unknown receipt', async t => {
  const f = await fixture(t), binding = await f.bind(), ctx = await f.submit(binding);
  f.seal(ctx.taskId);
  const fail = async () => {throw Object.assign(Error(f.a.token), {code: 'ENOSPC'});};
  await assert.rejects(f.gateway.poll(binding, ctx, fail, false, guard), code('STORAGE'));
  const abort = new AbortController();
  assert.equal(await f.gateway.poll(binding, ctx, async () => abort.abort(), false, guard, abort.signal), 'unknown');
  assert.equal(f.counts.acks, 0);
  assert.equal(await f.restart().poll(binding, ctx, guard, true, guard), 'unknown');
  assert.equal(f.counts.downloads, 2);
  const g = await fixture(t), other = await g.bind(), task = await g.submit(other);
  g.seal(task.taskId);
  const move = async () => g.bindRow(other.site.baseDir, g.b.routeId);
  assert.equal(await g.gateway.poll(other, task, move, false, guard), 'unknown');
  assert.equal(g.counts.acks, 0);
  await assert.rejects(g.gateway.poll(other, task, guard, true, guard), code('TARGET_CHANGED'));
});

test('lost, ambiguous and forged ACKs never permit an extra fetch or a second PUT during reconciliation', async t => {
  const f = await fixture(t), binding = await f.bind();
  const modes = ['lost','ambiguous','forged','fail'];
  for (const mode of modes) {
    const ctx = await f.submit(binding);
    f.seal(ctx.taskId);
    f.faults.ack = mode;
    const request = f.gateway.poll(binding, ctx, async () => {f.events.push('persist');}, false, guard);
    await assert.rejects(f.gateway.poll(binding, ctx, guard, false, guard), code('BUSY'));
    assert.equal(await request, 'unknown');
    const status = await f.restart().poll(binding, ctx, async () => assert.fail(), true, guard);
    assert.equal(status, mode === 'lost' ? 'confirmed' : 'unknown');
  }
  assert.deepEqual(f.events, modes.flatMap(() => ['record','PUT','GET result','persist','ACK']));
});

test('a mismatched PUT receipt fails closed and a missing original task never triggers recreation', async t => {
  const f = await fixture(t), binding = await f.bind();
  f.faults.forgedPut = true;
  await assert.rejects(f.submit(binding), code('INVALID_RESULT'));
  const context = await f.recover();
  f.tasks.clear();
  await assert.rejects(f.restart().poll(binding, context, guard, false, guard), code('UNKNOWN'));
  assert.deepEqual(f.events, ['record', 'PUT']);
});
