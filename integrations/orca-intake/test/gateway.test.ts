import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {RemoteResult} from '../src/prepare-types';
import {canonicalBindingRoot} from '../src/managed/remote-v2-client.mjs';
import {code, file, fixture, guard, item} from './gateway-fixtures.ts';

test('no pairing, cancelled preview, invalid profiles and non-file credentials never reach a relay', async t => {
  const f = await fixture(t, false);
  assert.deepEqual(await f.gateway.targets(f.a.site), []);
  assert.equal(existsSync(f.configDir), false);
  assert.equal(existsSync(f.a.site.baseDir), false);
  await f.saveProfile(f.a);
  await assert.rejects(f.gateway.targets(f.a.site, AbortSignal.abort()), code('CANCELLED'));
  await mkdir(f.profilePath(f.b));
  await assert.rejects(f.gateway.targets(f.a.site), code('TARGET_CHANGED'));
  const g = await fixture(t, false);
  g.b.profile.baseUrl = 'http://invalid.example.test/source-exchange/v2';
  await g.saveProfile(g.b);
  await assert.rejects(g.gateway.targets(g.b.site), code('TARGET_CHANGED'));
  assert.equal(f.counts.routes + g.counts.routes + f.counts.puts + g.counts.puts, 0);
});

test('only exact standard hospital and campus match, preview never binds and hides remote messages', async t => {
  const f = await fixture(t), {a, gateway} = f;
  const [target] = await gateway.targets(a.site);
  assert.ok(target);
  assert.equal(target.hospital, a.site.hospital);
  assert.equal(target.deviceId, a.deviceId);
  assert.equal(existsSync(a.site.baseDir), false);
  assert.deepEqual(await f.bindings(), {});
  a.route.standardName += '分院';
  assert.deepEqual(await gateway.targets(a.site), []);
  a.route.standardName = a.site.hospital;
  a.route.campus = '西院区';
  assert.deepEqual(await gateway.targets(a.site), []);
  a.route.campus = '-';
  assert.match((await gateway.targets(a.site))[0].label, /核对/);
  a.route.campus = a.site.campus;
  a.route.label = a.token;
  a.devices[0].name = a.profile.routeKey;
  assert.deepEqual(await gateway.targets(a.site), [target]);
  a.devices[0].disabled = true;
  assert.deepEqual(await gateway.targets(a.site), []);
  a.devices[0].disabled = false;
  a.devices.push({...a.devices[0]});
  assert.deepEqual(await gateway.targets(a.site), []);
  a.devices.pop();
  a.route.status = 'revoked';
  assert.deepEqual(await gateway.targets(a.site), []);
  a.route.status = 'active';
  a.devices[0].online = false;
  assert.deepEqual(await gateway.targets(a.site), [{...target, online: false}]);
  f.faults.routeError = 503;
  await assert.rejects(gateway.targets(a.site), (e: Error) => code('UNKNOWN')(e) && !e.message.includes(a.token));
  assert.equal(f.counts.puts, 0);
});

test('preview can precede filing, bind requires the exact archive and never overwrites a concurrent binding', async t => {
  const f = await fixture(t), {a, gateway} = f, site = a.site;
  const [choice] = await gateway.targets(site);
  const bind = () => gateway.bind(site, choice, guard);
  await assert.rejects(bind(), code('TARGET_CHANGED'));
  await mkdir(site.root, {recursive: true});
  await assert.rejects(bind(), code('TARGET_CHANGED'));
  await f.archive(site);
  await assert.rejects(gateway.bind({...site, root: f.b.site.root}, choice, guard), code('TARGET_CHANGED'));
  await assert.rejects(gateway.bind({...site, baseDir: f.dir}, choice, guard), code('TARGET_CHANGED'));
  await assert.rejects(gateway.bind({...site, version: 'V2'}, choice, guard), code('TARGET_CHANGED'));
  await assert.rejects(gateway.bind(site, {...choice, namespace: 'OTHER'}, guard), code('TARGET_CHANGED'));
  await assert.rejects(gateway.bind(site, choice, async () => {throw Error('stale');}), code('TARGET_CHANGED'));
  assert.deepEqual(await f.bindings(), {});
  const results = await Promise.allSettled([bind(), f.restart().bind(site, choice, guard)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const [now] = await gateway.targets(site);
  assert.notEqual(choice.id, now.id);
  await assert.rejects(bind(), code('TARGET_CHANGED'));
  const before = await f.bindings();
  assert.deepEqual(Object.keys(before), [canonicalBindingRoot(site.root)]);
  const same = await f.restart().bind(site, now, guard);
  assert.equal(same.target.id, now.id);
  assert.deepEqual(await f.bindings(), before);
  await f.bindRow(site.root, f.b.routeId);
  assert.deepEqual(await gateway.targets(site), []);
  await assert.rejects(gateway.bind(site, now, guard), code('TARGET_CHANGED'));
  assert.equal((await f.bindings())[canonicalBindingRoot(site.root)].routeId, f.b.routeId);
});

test('both isolated 2.1 targets round-trip the same name with distinct original bytes and independent identities', async t => {
  const f = await fixture(t);
  const journal = join(dirname(f.configDir), 'remote-v2-pending-contexts.json');
  await writeFile(journal, 'manual-sentinel');
  const first = await f.bind(f.a), second = await f.bind(f.b);
  const firstContext = await f.submit(first);
  const secondContext = await f.submit(second);
  assert.notEqual(firstContext.taskId, secondContext.taskId);
  await assert.rejects(f.gateway.poll(second, firstContext, guard, false, guard), code('INVALID_RESULT'));
  const evidence: RemoteResult[] = [];
  for (const [binding, context, bytes] of [
    [first, firstContext, Buffer.from([0xd6, 0xd0, 0x0d, 0x0a])],
    [second, secondContext, Buffer.from('const other = true;\n')],
  ] as const) {
    assert.deepEqual(f.task(context.taskId).request.patterns, [file]);
    const content = item(file, bytes);
    f.seal(context.taskId, {files: [content]});
    const result = await f.restart().poll(binding, context, async value => {
      f.events.push('persist');
      evidence.push(value);
      assert.equal(value.ok, true);
      assert.deepEqual(value.files.map(x => x.file), [file]);
      assert.deepEqual(Buffer.from(value.files[0].data), bytes);
      assert.equal(value.files[0].sha256, content.sha256);
      assert.match(value.files[0].origin, /院端/);
      assert.ok(value.files[0].origin.includes(binding.target.deviceId.slice(-8)));
      assert.ok(value.files[0].origin.includes(context.taskId.slice(-8)));
    }, false, guard);
    assert.equal(result, 'confirmed');
    assert.equal(await f.restart().poll(binding, context, async () => assert.fail(), true, guard), 'confirmed');
  }
  assert.deepEqual(f.events, ['record','PUT','record','PUT','GET result','persist','ACK','GET result','persist','ACK']);
  assert.notEqual(evidence[0].files[0].sha256, evidence[1].files[0].sha256);
  const publicData = JSON.stringify({first, second, firstContext, secondContext, evidence});
  for (const pair of [f.a, f.b]) {
    assert.ok(!publicData.includes(pair.token));
    assert.ok(!publicData.includes(pair.profile.routeKey));
    assert.ok(!publicData.includes(pair.profile.baseUrl));
  }
  assert.equal(await readFile(journal, 'utf8'), 'manual-sentinel');
});

test('reject unsafe or incomplete names before network or record, allow single CLS and directory-qualified Web keys', async t => {
  const f = await fixture(t), binding = await f.bind();
  const routes = f.counts.routes;
  for (const names of [[], ['../x.js'], ['Demo.js'], ['/csp/med/Demo.js'], ['med/*'], ['med/x*'],
    ['med/CON.js'], ['.ssh/file.js'], ['med\\x.js'], ['med/X.cls'], ['med/other.js?x=1'],
    ['med/secret.txt'], ['med/' + '界'.repeat(70) + '.js'], [file, file.toUpperCase()], Array(501).fill(file)]) {
    await assert.rejects(f.submit(binding, names), (e: Error) => code('REQUEST_INVALID')(e) &&
      (names[0] !== 'Demo.js' || /目录/.test(e.message)));
  }
  assert.deepEqual([f.counts.routes, f.counts.puts, f.events.length], [routes, 0, 0]);
  const names = ['med/Demo.js','web.Demo.cls','csp/med/Demo.csp','med/style.css'];
  const ctx = await f.submit(binding, names);
  assert.deepEqual(f.task(ctx.taskId).request.patterns, names);
});

test('site, route, device, policy, parent, pairing and owner drift invalidate authorization before PUT', async t => {
  const f = await fixture(t), {a} = f, binding = await f.bind();
  const submit = () => f.submit(binding);
  for (const override of [
    {campus: '其他院区'}, {hospital: '异院'}, {standardName: '其他标准名'}, {routeId: f.b.routeId},
    {environment: '预演'}, {namespace: 'OTHER'}, {policySha256: 'd'.repeat(64)}, {disabled: true},
  ]) {
    const original = {...a.route};
    Object.assign(a.route, override);
    await assert.rejects(submit(), code('TARGET_CHANGED'));
    Object.assign(a.route, original);
  }
  for (const override of [{deviceId: f.b.deviceId}, {disabled: true}, {online: false}]) {
    const original = {...a.devices[0]};
    Object.assign(a.devices[0], override);
    await assert.rejects(submit(), code('online' in override ? 'DEVICE_OFFLINE' : 'TARGET_CHANGED'));
    Object.assign(a.devices[0], original);
  }
  for (const override of [{version: 'V2'}, {campus: '西院区'}, {root: f.b.site.root}, {baseDir: f.dir}]) {
    await assert.rejects(f.submit({...binding, site: {...binding.site, ...override}}), code('TARGET_CHANGED'));
  }
  for (const root of [a.site.baseDir, dirname(a.site.root)]) {
    await f.bindRow(root, a.routeId);
    await assert.rejects(submit(), code('TARGET_CHANGED'));
    await f.bindRow(root, f.b.routeId);
    await assert.rejects(submit(), code('TARGET_CHANGED'));
    await f.bindRow(root, null);
  }
  a.profile.requesterToken = f.b.token;
  await f.saveProfile(a);
  await assert.rejects(submit(), code('TARGET_CHANGED'));
  a.profile.requesterToken = a.token;
  await f.saveProfile(a);
  await f.archive(a.site);
  await assert.rejects(submit(), code('TARGET_CHANGED'));
  assert.equal(f.counts.puts, 0);
  assert.deepEqual(f.events, []);
});

test('recheck guard, owner and binding after durable recording and after the final network read', async t => {
  const f = await fixture(t), {gateway, a} = f, binding = await f.bind();
  let valid = true;
  await assert.rejects(gateway.submit(binding, [file], async () => {valid = false;},
    async () => {if (!valid) throw Error(a.token);}), code('TARGET_CHANGED'));
  await assert.rejects(gateway.submit(binding, [file], async () => {throw Error(a.token);}, guard),
    (e: Error) => code('UNKNOWN')(e) && !e.message.includes(a.token));
  await assert.rejects(gateway.submit(binding, [file], async ctx => {
    await f.record(ctx);
    a.route.policySha256 = f.b.route.policySha256;
  }, guard), code('TARGET_CHANGED'));
  a.route.policySha256 = binding.target.policy;
  const abort = new AbortController();
  await assert.rejects(gateway.submit(binding, [file], async () => abort.abort(), guard, abort.signal), code('CANCELLED'));
  await assert.rejects(gateway.submit(binding, [file], async ctx => {
    await f.record(ctx);
    f.faults.onRoute = async () => f.bindRow(a.site.root, a.routeId, 123);
  }, guard), code('TARGET_CHANGED'));
  assert.equal(f.counts.puts, 0);
});

test('one PUT for overlap and lost reply, restart only queries the recorded task, no blind resubmission', async t => {
  const f = await fixture(t), binding = await f.bind();
  f.faults.lostPut = true;
  const submit = f.submit(binding);
  await assert.rejects(f.submit(binding), code('BUSY'));
  await assert.rejects(submit, (e: Error) => code('UNKNOWN')(e) && !e.message.includes(f.a.token));
  const ctx = await f.recover();
  const status = () => f.restart().poll(binding, ctx, guard, false, guard);
  assert.equal(await status(), 'waiting');
  f.task(ctx.taskId).status.status = 'leased';
  assert.equal(await status(), 'waiting');
  f.seal(ctx.taskId);
  assert.equal(await status(), 'confirmed');
  assert.deepEqual(f.events, ['record','PUT','GET result','ACK']);
  assert.equal(f.counts.puts, 1);
});
