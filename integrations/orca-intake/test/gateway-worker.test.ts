import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {sha} from '../src/archive-input.ts';
import {setupRig} from './prepare-rig.ts';
import {js, more} from './prepare-cases.ts';
import {fixture, item} from './gateway-fixtures.ts';

// Retain the actual Worker, private DB, gateway, protocol and Python importer.
// Only the external relay, input material and host IDE are simulated.
async function setup(t: TestContext) {
  const rig = await setupRig(t);
  const relay = await fixture(t);
  Object.assign(relay.a.route, {standardName: rig.menu.hospital, campus: rig.menu.campus});
  rig.deps.gateway = relay.gateway;
  rig.attach();
  relay.faults.onPut = async task => {
    const files = task.request.patterns.map(name => item(name, Buffer.from(rig.source.get(name)!)));
    relay.seal(task.status.taskId, {files});
  };
  return {rig, relay};
}

test('isolated Worker to managed v2 round trip preserves the raw bytes across a lost ACK and restart', async t => {
  const {rig, relay} = await setup(t);
  relay.faults.ack = 'lost';
  const request = await rig.authorize();
  const current = await request.start();
  const batch = current.batches[0];
  assert.equal(batch.ack, 'unknown', JSON.stringify(current.batches));
  assert.ok(batch.canPoll && !current.ready);
  assert.equal(batch.items[0].sha256, sha(rig.source.get(js)!));
  assert.deepEqual(relay.events, ['PUT', 'GET result', 'ACK']);
  rig.deps.gateway = relay.restart();
  await rig.restart();
  const restored = await rig.prep(current.handle, 'prepareResume', {batch: batch.id});
  assert.equal(restored.batches[0].task, batch.task);
  assert.equal(restored.batches[0].ack, 'confirmed', JSON.stringify(restored.batches));
  assert.ok(restored.ready && restored.root);
  assert.deepEqual(await readFile(join(restored.root, 'frontend', js)), Buffer.from(rig.source.get(js)!));
  assert.deepEqual(rig.state.opens, ['frontend/' + js]);
  assert.deepEqual(relay.events, ['PUT', 'GET result', 'ACK']);
});

test('isolated Worker discovers a new reference, waits for approval and requests exactly that file once', async t => {
  const {rig, relay} = await setup(t);
  const request = await rig.authorize();
  rig.source.set(js, 'window.open("Clock.js");');
  const first = await request.start();
  const initial = first.batches[0];
  assert.deepEqual(initial.discovered, [more], JSON.stringify(first.batches));
  assert.equal(first.ready, false);
  assert.equal(relay.counts.puts, 1);
  const next = await rig.prep(first.handle, 'prepareSupplement', {batch: initial.id, files: [more], confirmed: true});
  assert.ok(next.ready, JSON.stringify(next.batches));
  assert.deepEqual([...relay.tasks.values()].map(task => task.request.patterns), [[js], [more]]);
  assert.equal(next.batches[0].parent, initial.id);
  assert.notEqual(next.batches[0].items[0].origin, next.batches[1].items[0].origin);
  assert.equal(relay.counts.acks, 2);
});
