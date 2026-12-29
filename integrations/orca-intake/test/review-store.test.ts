import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { reviewStore } from '../src/review-store.ts';
import { openState } from '../src/local.ts';
import type { KnowledgeEntry, Site, SpecVersion } from '../src/review-types';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const key = sha('BOS:test-only');
const site = { hospital: '合成医院', campus: '西院区', version: '9.2' };
const user = '复核甲';
const source = (change: Partial<KnowledgeEntry> = {}): KnowledgeEntry => ({
  key: 'cfg.query', revision: 1, ...site, kind: 'configuration', title: '筛选参数',
  source: '测试配置快照－第 3 节', checkedAt: '2025-04-01', validUntil: '2038-04-01',
  content: '筛选仅覆盖列表', retired: false, ...change,
});
const draft = (revision: number, entries: KnowledgeEntry[], where: Site = site): SpecVersion => ({
  revision, at: '2026-12-20T05:00:00.000Z', material: sha('材料'), digest: sha('规格' + revision),
  knowledge: sha(JSON.stringify(entries)),
  draft: {
    ...where, scope: revision > 1 ? '导出同步' : '只改列表', excluded: '', preserve: '可见范围不变',
    confirmedBy: user, reason: '合成测试需求变更', attachments: [], clauses: [{
      id: 'Q1', requirement: '按医生过滤', acceptance: '只显示匹配记录', route: 'pending', basis: '待查导出条件',
      verified: false, siteVersion: false, permission: false, setting: false,
      owner: '甲', next: '补充参数', rollback: '撤销本次改动',
    }],
  },
  assessment: {
    conclusion: 'pending', lines: [{ id: 'Q1', result: 'pending', issues: ['需要核实'], sources: [] }],
    issues: [], development: [], checklist: [], coordination: [],
    changes: revision > 1 ? ['只改列表 → 导出同步'] : [], recheck: revision > 1 ? ['Q1'] : [],
  },
});

async function fixture(t: TestContext) {
  const base = await realpath(tmpdir());
  const home = await mkdtemp(path.join(base, 'orca-review-store-'));
  t.after(async () => {
    assert.equal(path.dirname(home), base);
    assert.ok(path.basename(home).startsWith('orca-review-store-'));
    await rm(home, { recursive: true, force: true, maxRetries: 2 });
  });
  const make = (scope = 'BOS-1/test-only') => reviewStore(home, scope);
  return { home, make, store: make() };
}

test('A15 repeated imports preserve the original audit event and a stable catalog order', async t => {
  const { store, make } = await fixture(t);
  const z = await store.importEntry(source({ key: 'Z' }), user);
  const a = await store.importEntry(source({ key: 'A' }), user);
  const repeated = Object.fromEntries(Object.entries(a).reverse());
  assert.deepEqual(await make().importEntry(repeated, '另一人'), a);
  const current = await make().catalog(site);
  assert.deepEqual(current.entries, [a, z]);
  assert.deepEqual(current.events.map(event => [event.key, event.action, event.actor]),
    [['A', 'import', user], ['Z', 'import', user]]);
  assert.equal(JSON.stringify(current.entries), JSON.stringify((await store.catalog(site)).entries));
});

test('A13 same key on another account, version, hospital or campus never leaks into this site', async t => {
  const { make, store } = await fixture(t);
  await store.importEntry(source(), user);
  const other = make('BOS-2/another-account');
  assert.deepEqual(await other.catalog(site), { entries: [], events: [] });
  const variations = [{ campus: '东院区' }, { campus: '' }, { hospital: '合成医院乙' }, { version: '9.3' }];
  for (const [i, delta] of variations.entries()) {
    const target = { ...site, ...delta };
    assert.deepEqual(await store.catalog(target), { entries: [], events: [] });
    const item = await store.importEntry(source({ ...target, content: '其他' + i }), user);
    assert.deepEqual((await store.catalog(target)).entries, [item]);
  }
  assert.deepEqual((await store.catalog(site)).entries, [source()]);
  assert.deepEqual(await store.catalog({ ...site, version: '' }), { entries: [], events: [] });
  await assert.rejects(other.restore(site, source().key, 1, user), /历史修订/);
});

test('A15 malformed, stale or mismatched source cannot replace good evidence', async t => {
  const { store } = await fixture(t);
  const accepted = source({ revision: 5 });
  await store.importEntry(accepted, user);
  const before = await store.catalog(site);
  let called = false;
  const accessor = Object.defineProperty(source({ revision: 6 }), 'title', {
    enumerable: true, get() { called = true; return '不可访问'; },
  });
  await assert.rejects(store.importEntry(accessor, user));
  assert.equal(called, false);
  for (const bad of [
    null, [], 'a', { ...accepted, invalid: 'extra' }, source({ revision: 0 }),
    source({ revision: 2 }), source({ revision: 5, content: '同修订冲突' }),
    ...[
      { kind: 'unknown' }, { source: ' ' }, { source: 'javascript:bad()' }, { source: 'https://' },
      { source: 'https://someone:credential@secret.invalid/doc' }, { source: '包含\n换行' },
      { content: 'token=credential' }, { content: 'a\0b' }, { content: 'A'.repeat(32_769) },
      { content: ' ' }, { key: '  ' }, { checkedAt: '2025-02-29' },
      { checkedAt: '9999-04-01', validUntil: '9999-05-01' }, { validUntil: '2020-03-01' },
      { retired: 'false' }, { version: '' }, { hospital: '' }, { revision: 6.5 },
    ].map(change => ({ ...accepted, revision: 6, ...change })),
  ]) await assert.rejects(store.importEntry(bad, user));
  await assert.rejects(store.importEntry(source({ revision: 6 }), '  '), /核实人/);
  assert.deepEqual(await store.catalog(site), before);
});

test('A15 retirement remains visible but no active version resurfaces; restore appends history', async t => {
  const { store, make } = await fixture(t);
  const item = source({ validUntil: '2025-05-01' });
  await store.importEntry(item, user);
  await store.importEntry({ ...item, revision: 2, retired: true }, '资料维护者');
  const tombstone = await store.catalog(site);
  assert.equal(tombstone.entries.length, 1);
  assert.equal(tombstone.entries[0].retired, true);
  assert.equal(tombstone.entries.filter(item => !item.retired).length, 0);
  await assert.rejects(store.restore(site, item.key, 2, user), /历史修订/);
  await assert.rejects(store.restore(site, item.key, 1, ' '), /恢复人/);
  const restored = await store.restore(site, item.key, 1, '恢复乙');
  assert.deepEqual(restored, { ...item, revision: 3 });
  assert.deepEqual(await make().restore(site, item.key, 1, '恢复乙'), restored);
  const current = await make().catalog(site);
  assert.deepEqual(current.entries, [restored]);
  assert.deepEqual(current.events.map(e => [e.revision, e.action, e.from, e.actor]), [
    [3, 'restore', 1, '恢复乙'], [2, 'retire', undefined, '资料维护者'], [1, 'import', undefined, user],
  ]);
  await assert.rejects(store.importEntry({ ...item, revision: 2 }, user), /旧修订/);
});

test('A14 history preserves old business scope, ownership, rechecks and site changes newest first', async t => {
  const { make, store } = await fixture(t);
  const first = draft(1, []);
  await store.save(key, first, 0);
  const changed = draft(2, [], { ...site, campus: '东院区', version: '9.3' });
  await make().save(key, changed, 1);
  assert.deepEqual(await store.versions(key), [changed, first]);
  assert.deepEqual(await make('other').versions(key), []);
  assert.deepEqual(await store.versions(sha('another-case')), []);
  await assert.rejects(store.save(key, draft(3, [], { ...site, hospital: '不同医院' }), 2), /医院/);
  await assert.rejects(store.save(key, changed, 1), /规格已更新/);
  await assert.rejects(store.save(key, draft(4, []), 2), /规格已更新/);
  await assert.rejects(store.save(key, { ...draft(3, []), material: 'bad' }, 2), /摘要/);
  assert.deepEqual(await store.versions(key), [changed, first]);
});

test('A14 changing the evidence invalidates an old approval; restoring an earlier revision does not revive it', async t => {
  const { store, make } = await fixture(t);
  const original = source();
  await store.importEntry(original, user);
  const first = draft(1, (await store.catalog(site)).entries);
  await store.save(key, first, 0);
  const stale = draft(2, [original]);
  await make().importEntry({ ...original, retired: true, revision: 2 }, user);
  await assert.rejects(store.save(key, stale, 1), /资料已更新/);
  await make().restore(site, original.key, 1, user);
  await assert.rejects(store.save(key, stale, 1), /资料已更新/);
  assert.deepEqual(await store.versions(key), [first]);
  const current = draft(2, (await store.catalog(site)).entries);
  await make().importEntry(source({ campus: '另一院区' }), user);
  assert.deepEqual(await store.save(key, current, 1), current);
});

test('A14/A15 independent windows cannot overwrite an intervening save or duplicate an event', async t => {
  const { make, store } = await fixture(t);
  await Promise.all([store.importEntry(source(), user), make().importEntry(source(), '乙')]);
  assert.equal((await store.catalog(site)).events.length, 1);
  const updates = await Promise.allSettled(['甲', '乙'].map(content =>
    make().importEntry(source({ revision: 2, content }), user)));
  assert.equal(updates.filter(r => r.status === 'fulfilled').length, 1);
  const current = await store.catalog(site);
  assert.equal(current.events.length, 2);
  const attempts = await Promise.allSettled(['甲', '乙'].map(label =>
    make().save(key, { ...draft(1, current.entries), digest: sha(label) }, 0)));
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await store.versions(key)).length, 1);
});

test('A14 two independent processes cannot both commit revision one', async t => {
  const { home, store } = await fixture(t);
  await store.versions(key);
  const module = new URL('../src/review-store.ts', import.meta.url).href;
  const run = (identity: string) => {
    const script = [
      'import {reviewStore} from ' + JSON.stringify(module),
      'const store=reviewStore(' + JSON.stringify(home) + ',"BOS-1/test-only")',
      'const record=' + JSON.stringify({ ...draft(1, []), digest: sha(identity) }),
      'try { await store.save(' + JSON.stringify(key) + ', record, 0); console.log("saved") }' +
      'catch(e){if(!e.message.includes("规格已更新")) throw e; console.log("stale")}',
    ].join(';');
    return promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script],
      { windowsHide: true, timeout: 20_000 });
  };
  const records = await Promise.all([run('first'), run('second')]);
  assert.deepEqual(records.map(r => r.stdout.trim()).sort(), ['saved', 'stale']);
  assert.equal((await store.versions(key)).length, 1);
});

test('A14/A15 damaged underlying receipts and snapshots stop reads and stale saves', async t => {
  const { home, store } = await fixture(t);
  const current = await store.importEntry(source(), user);
  await store.save(key, draft(1, [current]), 0);
  const db = await openState(home);
  try { db.exec("UPDATE review_evidence SET receipt='{}'"); }
  finally { db.close(); }
  await assert.rejects(store.catalog(site), /校验失败/);
  await assert.rejects(store.save(key, draft(2, [current]), 1), /校验失败/);
  assert.equal((await store.versions(key)).length, 1);
  const broken = await openState(home);
  try { broken.exec("UPDATE review_specs SET body='{}'"); }
  finally { broken.close(); }
  await assert.rejects(store.versions(key), /校验失败/);
});
