import assert from 'node:assert/strict';
import {access, mkdir, rename} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {createPullReader, pairedPolicy} from '../src/pull-reader.ts';
import type {RemoteResult} from '../src/prepare-types';
import {code, file, fixture, guard, item} from './gateway-fixtures.ts';

async function paired(t: TestContext) {
  const f = await fixture(t);
  const {a, b, configDir, fetchImpl} = f;
  a.route.policySha256 = b.route.policySha256 = pairedPolicy;
  // Exercise default sibling-directory discovery and a member-scoped URL.
  const team = join(f.dir, 'team-v1', 'routes');
  await mkdir(team, {recursive: true});
  b.profile.baseUrl += '/m/' + 'c'.repeat(32);
  await f.saveProfile(b);
  await rename(f.profilePath(b), join(team, basename(f.profilePath(b))));
  const restart = () => createPullReader({configDir, fetchImpl, waitMs: 0});
  const reader = restart();
  async function selected() {
    const {targets} = await reader.list(a.site);
    const choice = targets.find(x => x.matches);
    assert.ok(choice);
    return (await reader.select(a.site, choice.id)).binding;
  }
  function sanitized(value: unknown) {
    const text = JSON.stringify(value);
    for (const p of [a, b]) {
      for (const secret of [p.token, p.profile.routeKey, p.profile.baseUrl])
        assert.ok(!text.includes(secret), 'private profile data must stay in the worker');
    }
  }
  return {...f, team, reader, restart, selected, sanitized};
}

test('paired reads distinguish same-name personal and team devices without creating an archive or binding', async t => {
  const f = await paired(t);
  const {a, b, reader} = f;
  b.route.standardName = a.site.hospital;
  const list = await reader.list(a.site);
  assert.equal(list.unavailable, 0);
  assert.equal(list.targets.length, 2);
  assert.ok(list.targets.every(x => x.matches && x.online));
  const team = list.targets.find(x => x.label.includes('团队版'));
  const personal = list.targets.find(x => x.label.includes('个人版'));
  assert.ok(team && personal);
  assert.notEqual(team.id, personal.id);
  assert.match(team.label, /测试.*OTHER/);
  assert.match(personal.label, /生产.*HIS/);
  const {binding} = await reader.select(a.site, team.id);
  assert.equal(binding.target.deviceId, b.deviceId);
  const names = ['imedical/web/csp/Demo.csp', 'web.Example.cls'];
  await reader.submit(binding, names, f.record, guard);
  const ctx = await f.recover();
  assert.equal(f.task(ctx.taskId).pair, b);
  assert.deepEqual(f.task(ctx.taskId).request.patterns, names);
  assert.equal(await f.restart().poll(binding, ctx, guard, false, guard), 'waiting');
  f.seal(ctx.taskId, {files: names.map(name => item(name))});
  const saved: RemoteResult[] = [];
  assert.equal(await f.restart().poll(binding, ctx, async result => {
    f.events.push('persist');
    saved.push(result);
  }, false, guard), 'confirmed');
  assert.deepEqual(saved[0].files.map(x => x.file), names);
  assert.deepEqual(f.events, ['record', 'PUT', 'GET result', 'persist', 'ACK']);
  f.sanitized([list, binding, ctx, saved]);
  for (const dir of [dirname(f.configDir), dirname(f.team)])
    await assert.rejects(access(join(dir, 'project-routes.json')), code('ENOENT'));
  await assert.rejects(access(a.site.root), code('ENOENT'));
});

test('paired reads allow another hospital or campus while rejecting offline devices and incompatible policies', async t => {
  const {a, b, reader, counts} = await paired(t);
  const {targets} = await reader.list(a.site);
  assert.deepEqual(targets.map(x => x.matches), [true, false]);
  const other = await reader.select(a.site, targets[1].id);
  assert.equal(other.binding.target.hospital, b.site.hospital);
  assert.equal(other.binding.site.hospital, a.site.hospital);
  assert.equal(other.binding.target.deviceId, b.deviceId);
  b.route.standardName = a.site.hospital;
  b.route.campus = '西院区';
  const otherCampus = (await reader.list(a.site)).targets.find(x => !x.matches);
  assert.ok(otherCampus);
  assert.equal((await reader.select(a.site, otherCampus.id)).binding.target.deviceId, b.deviceId);
  await assert.rejects(reader.select(a.site, targets[1].id), code('TARGET_CHANGED'));
  a.devices[0].online = false;
  await assert.rejects(reader.select(a.site, targets[0].id), code('DEVICE_OFFLINE'));
  b.route.policySha256 = 'f'.repeat(64);
  a.route.status = 'disabled';
  assert.deepEqual((await reader.list(a.site)).targets, []);
  assert.equal(counts.puts, 0);
});

test('paired read allows a different parent route but rejects changes after selection', async t => {
  const f = await paired(t);
  const {a, b, reader} = f;
  const binding = await f.selected();
  const submit = () => reader.submit(binding, [file], f.record, guard);
  a.route.environment = '变更后';
  await assert.rejects(submit(), code('TARGET_CHANGED'));
  a.route.environment = binding.target.environment;
  await f.bindRow(a.site.baseDir, b.routeId);
  await assert.rejects(submit(), code('TARGET_CHANGED'));
  const rebound = await f.selected();
  assert.equal(rebound.target.routeId, a.routeId);
  assert.notEqual(rebound.signature, binding.signature);
  await f.bindRow(a.site.baseDir, null);
  await assert.rejects(reader.submit(binding, [file], async ctx => {
    await f.record(ctx);
    a.route.namespace = 'OTHER';
  }, guard), code('TARGET_CHANGED'));
  assert.equal(f.counts.puts, 0);
});

test('interrupted paired submission reconciles only its original task and rejects a changed device mid-download', async t => {
  const f = await paired(t), binding = await f.selected();
  f.faults.lostPut = true;
  await assert.rejects(f.reader.submit(binding, [file], f.record, guard), e => {
    f.sanitized(String(e));
    return code('UNKNOWN')(e);
  });
  const ctx = await f.recover();
  f.seal(ctx.taskId);
  f.faults.onDownload = async () => { f.a.devices[0].disabled = true; };
  const saved: RemoteResult[] = [];
  const poll = () => f.restart().poll(binding, ctx, async result => { saved.push(result); }, false, guard);
  await assert.rejects(poll(), code('TARGET_CHANGED'));
  assert.deepEqual([saved.length, f.counts.acks], [0, 0]);
  f.a.devices[0].disabled = false;
  f.faults.onDownload = guard;
  assert.equal(await poll(), 'confirmed');
  assert.deepEqual([saved.length, f.counts.puts, f.counts.acks], [1, 1, 1]);
});

test('forged paired replies never stage or ACK, and server error text is withheld', async t => {
  const f = await paired(t), binding = await f.selected();
  await f.reader.submit(binding, [file], f.record, guard);
  const ctx = await f.recover();
  const saved: RemoteResult[] = [];
  const poll = () => f.reader.poll(binding, ctx, async result => { saved.push(result); }, false, guard);
  for (const change of [{routeId: f.b.routeId}, {deviceId: f.b.deviceId}, {files: [item('csp/Other.js')]}]) {
    f.seal(ctx.taskId, change);
    await assert.rejects(poll(), code('INVALID_RESULT'));
  }
  assert.deepEqual([saved.length, f.counts.acks], [0, 0]);
  f.seal(ctx.taskId, {ok: false, files: [], errorCode: 'SCOPE_DENIED', error: f.a.token});
  assert.equal(await poll(), 'confirmed');
  assert.equal(saved[0].ok, false);
  assert.deepEqual(saved[0].files, []);
  f.faults.routeError = 500;
  const list = await f.reader.list(f.a.site);
  assert.equal(list.unavailable, 2);
  assert.deepEqual(list.targets, []);
  f.sanitized([list, saved]);
});
