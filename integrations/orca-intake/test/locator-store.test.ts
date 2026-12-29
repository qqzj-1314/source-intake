import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openState } from '../src/local.ts';
import { locatorStore } from '../src/locator-store.ts';
import { decodeSource } from '../src/locator-source.ts';
import type { Menu, Plan } from '../src/locator-types';
import type { Site } from '../src/review-types';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const site: Site = { hospital: '样本甲院', campus: '门诊部', version: '9.2' };
const scope = 'BOS-test/account-A';
const caseKey = sha('case-A');
const menu = (delta: Partial<Menu> = {}): Menu => ({
  ...site, id: 'M01', name: '统计', path: '门诊 / 查询', file: 'a/main.csp',
  params: '"&Model=2"', permission: '医生组', enabled: true, script: '', aliases: ['筛选'],
  ...delta,
});
const sample = (name = 'a/main.csp', value = 'query()') => decodeSource(name, Buffer.from(value));
function plan(catalog: string, change: Partial<Plan> = {}): Plan {
  const entry = 'a/main.csp';
  return {
    id: sha(catalog), at: '2026-12-24T05:00:00.000Z', reviewDigest: sha('approved'), revision: 1, catalog, site,
    query: { query: '筛选', params: 'Model=2', permission: '医生组', entry, menuId: 'M01', excluded: [], extras: [] },
    result: {
      regression: ['查询'], files: [{ file: entry, role: 'entry', purpose: 'fetch', line: 1, reason: '核实入口' }],
      entry, issues: [], candidates: [], firstRound: true, complete: false, links: [],
    },
    entry, files: [entry], reason: '测试首轮精确清单', development: ['A01'], ...change,
  };
}

async function fixture(t: TestContext) {
  const root = await realpath(tmpdir());
  const home = await mkdtemp(path.join(root, 'orca-sample-catalog-'));
  t.after(async () => {
    assert.equal(path.dirname(home), root);
    assert.ok(path.basename(home).startsWith('orca-sample-catalog-'));
    await rm(home, { recursive: true, force: true, maxRetries: 2 });
  });
  const make = (where = site, account = scope) => locatorStore(home, account, where);
  return { store: make(), make, home };
}

test('A17 same names and URLs preserve menu identities, parameters, script, aliases and raw evidence', async t => {
  const { make, store } = await fixture(t);
  const items = [menu(), menu({ id: 'M02', params: '&Model=1', script: 'redirectForUser()' }),
    menu({ id: 'M03', params: '', enabled: false, permission: '另一组' })];
  const record = await store.append({ menus: [...items].reverse() }, 0);
  assert.deepEqual(record.menus, items);
  assert.deepEqual(await make().append({ menus: items }, 0), record);
  assert.equal(record.revision, 1);
  await assert.rejects(store.append({ menus: [menu({ permission: '其他组' })] }, 1), /不同内容/);
  await assert.rejects(store.append({ menus: [menu(), menu({ params: 'changed' })], replace: true }, 1), /不同内容/);
  assert.deepEqual(await make().catalog(), record);
});

test('A17 invalid, unknown and cross-site fields cannot replace existing menus or execute getters', async t => {
  const { store } = await fixture(t);
  const current = await store.append({ menus: [menu()] }, 0);
  let executed = false;
  const invalid = Object.defineProperty(menu(), 'params', {
    enumerable: true, get() { executed = true; return 'not allowed'; },
  });
  for (const input of [
    invalid, { ...menu(), wrongField: 'unsafe' }, menu({ version: '9.1' }), menu({ hospital: '样本乙院' }),
    menu({ campus: '' }), menu({ file: '../outside.csp' }), menu({ file: 'page.csp?model=1' }),
    menu({ file: 'D:/local.csp' }), menu({ id: ' ' }), menu({ name: 'bad\0name' }), menu({ aliases: [''] }),
    { ...menu(), enabled: 'false' } as unknown as Menu,
  ]) await assert.rejects(store.append({ menus: [input], replace: true }, current.revision));
  assert.equal(executed, false);
  assert.deepEqual(await store.catalog(), current);
});

test('A18 merge independent same-basename files, reject identity conflicts, replace only the submitted collection', async t => {
  const { store } = await fixture(t);
  const initial = await store.append({ menus: [menu()], sources: [sample(), sample('b/main.csp', 'other')] }, 0);
  assert.equal(initial.sources.length, 2);
  const different = sample('A/Main.csp', 'changed');
  await assert.rejects(store.append({ sources: [different] }, 1), /不同内容/);
  await assert.rejects(store.append({ sources: [{ ...sample(), text: 'injected' }] }, 1), /摘要/);
  const second = await store.append({ sources: [different], replace: true }, 1);
  assert.deepEqual(second.sources, [different]);
  assert.deepEqual(second.menus, initial.menus);
  const next = await store.append({ menus: [menu({ file: 'b/main.csp' })], replace: true }, 2);
  assert.deepEqual(next.sources, second.sources);
  assert.equal(next.menus[0].file, 'b/main.csp');
  await assert.rejects(store.append({ menus: initial.menus, replace: true }, 1), /变更/);
  const restored = await store.append({ menus: initial.menus, replace: true }, 3);
  assert.notEqual(restored.digest, second.digest);
});

test('A19 reject oversize inputs, exceeding catalog budget and unauthorized resources in request', async t => {
  const { store } = await fixture(t);
  const wide = Array.from({ length: 180 }, (_, i) => menu({ id: 'row-' + i, script: 'x'.repeat(1200) }));
  await assert.rejects(store.append({ menus: wide }, 0), /菜单/);
  const opaque = (file: string) => ({ file, text: '', bytes: 16 * 1024 * 1024, sha256: sha(file), unknownEncoding: true });
  await assert.rejects(store.append({ sources: [opaque('A.js'), sample()] }, 0), /16 MiB/);
  const initial = await store.append({ menus: [menu({ file: 'report.raq' })], sources: [opaque('A.js')] }, 0);
  const second = await store.append({ sources: [opaque('B.js')] }, initial.revision);
  await assert.rejects(store.append({ sources: [sample()] }, 2), /32 MiB/);
  for (const name of ['report.raq', 'x.inc', 'web/demo.cls', '../x.cls', 'x/*', 'null?.csp', 'aux.js']) {
    const bad = plan(second.digest);
    bad.files = [name];
    bad.entry = bad.result.entry = bad.result.files[0].file = name;
    await assert.rejects(store.save(caseKey, bad, 0));
  }
  const tooBig = plan(second.digest);
  tooBig.result.issues.push('a'.repeat(190_000));
  await assert.rejects(store.save(caseKey, tooBig, 0), /190000/);
  assert.deepEqual(await store.history(caseKey), []);
});

test('A20 a plan and the catalog are isolated across account, hospital, campus and version', async t => {
  const { store, make } = await fixture(t);
  const saved = await store.append({ menus: [menu()], sources: [sample()] }, 0);
  const first = await store.save(caseKey, plan(saved.digest), 0);
  for (const other of [
    make({ ...site, campus: '' }), make({ ...site, hospital: '样本乙院' }),
    make({ ...site, version: '9.3' }), make(site, 'BOS-test/account-B'),
  ]) {
    assert.deepEqual((await other.catalog()).menus, []);
    assert.deepEqual((await other.catalog()).sources, []);
    assert.deepEqual(await other.history(caseKey), []);
    await assert.rejects(other.save(caseKey, first, 0));
  }
  assert.deepEqual(await store.history(sha('different')), []);
  assert.deepEqual(await make().history(caseKey), [first]);
});

test('A20 freeze is idempotent; refresh requires new authorization and preserves exact query/result JSON', async t => {
  const { store, make } = await fixture(t);
  const base = await store.catalog();
  const candidate = plan(base.digest);
  const first = await store.save(caseKey, candidate, 0);
  assert.deepEqual(await store.save(caseKey, candidate, 0), first);
  assert.deepEqual(await store.save(caseKey, { ...candidate, at: '2026-12-25T05:00:00.000Z' }, 0), first);
  await assert.rejects(store.save(caseKey, { ...candidate, reason: 'different' }, 0));
  const updated = await store.append({ sources: [sample('a/main.csp', 'script src="main.js"')] }, 0);
  await assert.rejects(store.save(caseKey, candidate, 0), /变更/);
  const next = plan(updated.digest, { revision: 2, previous: first.id });
  next.result.firstRound = false;
  next.result.files.push({ file: 'a/main.js', line: 1, role: 'dependency', purpose: 'fetch', reason: '脚本' });
  next.files.push('a/main.js');
  await assert.rejects(store.save(caseKey, { ...next, files: [next.entry] }, 1), /不一致/);
  await assert.rejects(store.save(caseKey, { ...next, previous: sha('stale') }, 1));
  await assert.rejects(store.save(caseKey, { ...next, query: { ...next.query, excluded: ['a/main.js'] } }, 1), /排除/);
  await store.save(caseKey, next, 1);
  const history = await make().history(caseKey);
  assert.deepEqual(history, [next, first]);
  assert.equal(JSON.stringify(history[0].query), JSON.stringify(next.query));
  assert.equal(JSON.stringify(history[0].result), JSON.stringify(next.result));
});

test('A17/A20 concurrent catalog writers and independent plan processes cannot lose a revision', async t => {
  const { home, store, make } = await fixture(t);
  const updates = await Promise.allSettled(['one', 'two'].map(id => make().append({ menus: [menu({ id })] }, 0)));
  assert.equal(updates.filter(r => r.status === 'fulfilled').length, 1);
  const latest = await store.catalog();
  assert.equal(latest.revision, 1);
  const module = new URL('../src/locator-store.ts', import.meta.url).href;
  const run = (reason: string) => {
    const command = [
      'import {locatorStore} from ' + JSON.stringify(module),
      'const store=locatorStore(' + [home, scope, site].map(s => JSON.stringify(s)).join(',') + ')',
      'const plan=' + JSON.stringify(plan(latest.digest, { reason, id: sha(reason) })),
      'try{await store.save(' + JSON.stringify(caseKey) + ',plan,0); console.log("saved")}' +
        'catch(e){if(!e.message.includes("变更"))throw e;console.log("stale")}',
    ].join(';');
    return promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', command],
      { windowsHide: true, timeout: 20_000 });
  };
  const results = await Promise.all([run('first'), run('second')]);
  assert.deepEqual(results.map(r => r.stdout.trim()).sort(), ['saved', 'stale']);
  assert.equal((await store.history(caseKey)).length, 1);
});

test('A20 damaged local indexes and plan snapshots fail closed', async t => {
  const { home, store } = await fixture(t);
  const current = await store.append({ menus: [menu()] }, 0);
  await store.save(caseKey, plan(current.digest), 0);
  const db = await openState(home);
  try { db.exec("UPDATE locator_catalogs SET body='{}'; UPDATE locator_plans SET body='{}'"); }
  finally { db.close(); }
  await assert.rejects(store.catalog(), /校验失败/);
  await assert.rejects(store.history(caseKey), /校验失败/);
  await assert.rejects(store.save(caseKey, plan(current.digest), 0), /校验失败/);
});
