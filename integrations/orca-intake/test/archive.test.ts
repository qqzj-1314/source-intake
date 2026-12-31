import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, readdir, realpath, rm, appendFile, link } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { Attachment, CaseInfo, Profile } from '../src/case-types';
import { createArchive } from '../src/archive.ts';
import { hasMarker } from '../src/archive-disk.ts';
import { openState } from '../src/local.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const row = (n = '100001', change: Partial<CaseInfo> = {}): CaseInfo => ({
  number: n, title: '查询支持筛选', hospital: '样例测试院', source: 'BOS',
  summary: '正文只保存在本机私有目录。', raw: '{"private":"sensitive-source"}',
  acceptor: '甲', group: '业务一组', linked: [], attachments: [], ...change,
});
const file = (id = 'att1', sourceNumber = '100001', patch: Partial<Attachment> = {}): Attachment => ({
  id, sourceNumber, name: '同名附件.doc', state: 'pending', critical: true, ...patch,
});
const withAttachment = () => row('100001', { attachments: [file()] });

async function fixture(t: TestContext) {
  const temp = await realpath(tmpdir());
  const base = await mkdtemp(path.join(temp, 'orca-archive-fixture-'));
  t.after(async () => {
    assert.equal(path.dirname(base), temp);
    assert.ok(path.basename(base).startsWith('orca-archive-fixture-'));
    await rm(base, { recursive: true, force: true, maxRetries: 2 });
  });
  const home = path.join(base, '私有档案');
  const baseDir = path.join(base, '工作区');
  const newStore = (options: Partial<Profile> = {}) => createArchive(home, {
    scope: 'BOS-1/account-A', acceptor: '甲', baseDir, ...options,
  });
  return { home, baseDir, newStore, archive: newStore() };
}

test('A07 archive queries never make project directories', async t => {
  const { baseDir, archive } = await fixture(t);
  assert.deepEqual(await archive.list(), []);
  assert.equal(await archive.suggest('未知'), '');
  await assert.rejects(archive.get('missing'), /找不到/);
  assert.equal(existsSync(baseDir), false);
});

test('按来源与账号定位，列表限制只影响最近记录，命中档案仍校验内容', async t => {
  const { archive, newStore, home } = await fixture(t);
  const bos = await archive.file(row());
  const manual = await archive.file(row('100001', { source: 'manual', title: '同号手工单' }));
  assert.deepEqual(await archive.list('active', 1), [manual]);
  assert.deepEqual(await archive.matching('BOS', ['100001', '100001', 'other']), new Map([['100001', bos]]));
  assert.deepEqual(await archive.matching('manual', ['100001']), new Map([['100001', manual]]));
  assert.equal((await newStore({scope:'BOS-1/account-B'}).matching('BOS', ['100001'])).size, 0);
  const db = await openState(home);
  try {
    db.prepare("UPDATE intake_archives SET info_hash='corrupt' WHERE id=?").run(manual.id);
  } finally { db.close(); }
  assert.equal((await archive.matching('BOS', ['100001'])).get('100001')?.id, bos.id);
  await assert.rejects(archive.matching('manual', ['100001']), /校验失败/);
});

test('项目归属只认完整首行，支持原始标记、LF 与 CRLF', async t => {
  const {home} = await fixture(t);
  await mkdir(home);
  const file = path.join(home, '需求说明.md');
  const marker = '<!-- orca-intake:entry -->';
  for (const suffix of ['', '\n正文', '\r\n' + 'A'.repeat(256 * 1024), 'x\n', '\r', ' \r\n']) {
    await writeFile(file, marker + suffix);
    assert.equal(hasMarker(file,'entry'), !suffix || /^\r?\n/.test(suffix));
  }
});

test('A08 two windows, double clicks, title changes and restart keep one archive and entry', async t => {
  const { home, archive, newStore } = await fixture(t);
  const result = await Promise.all([archive, newStore(), archive, newStore()].map(s =>
    s.file(row(), { expectedVersion: 0 })));
  for (const item of result) assert.deepEqual(item, result[0]);
  const first = result[0];
  const next = await newStore().file(row('100001', { title: '新标题', updatedAt: '2026-12-29' }));
  assert.equal(next.id, first.id);
  assert.equal(next.root, first.root);
  assert.equal(next.version, 1);
  assert.equal(next.fingerprint, first.fingerprint);
  assert.equal((await newStore().get(first.id)).info.title, '新标题');
  assert.equal((await archive.list()).length, 1);
  assert.deepEqual((await readdir(first.root)).sort(), ['requirements','补充说明.md','需求说明.md'].sort());
  const content = await readFile(path.join(first.root, '需求说明.md'), 'utf8');
  assert.match(content, /样例测试院[\s\S]*新标题[\s\S]*业务一组[\s\S]*sensitive-source/);
  const db = await openState(home);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM intake_versions').get()!.n, 1);
    const operations = db.prepare('SELECT * FROM intake_operations').all();
    assert.equal(operations.length, 5);
    assert.equal(operations.filter(v => v.stage === 'complete').length, 5);
    assert.doesNotMatch(JSON.stringify(operations), /敏感|正文|sensitive-source|样例测试院/);
  } finally { db.close(); }
});

test('A08 更新主单及关联单的 BOS 状态保留到本地，不生成新的材料版本', async t => {
  const { archive, newStore } = await fixture(t);
  const first = await archive.file(row('100001', { linked: [row('100002')] }));
  assert.equal(first.info.bosStatus, undefined);
  const next = await archive.file(row('100001', {
    bosStatus: ' 分配 ', linked: [row('100002', { bosStatus: '活动' })],
  }));
  assert.equal(next.version, first.version);
  assert.equal(next.fingerprint, first.fingerprint);
  const { info } = await newStore().get(first.id);
  assert.equal(info.bosStatus, '分配');
  assert.equal(info.linked[0].bosStatus, '活动');
  const manual = await archive.file(row('100003', { source: 'manual', bosStatus: '活动' }), { projectName: '手工查询筛选' });
  assert.equal(manual.info.bosStatus, undefined);
});

test('A08 separate hospitals, accounts and BOS instances; group aliases are scoped and opt-in', async t => {
  const { archive, newStore } = await fixture(t);
  const first = await archive.file(withAttachment(), { files: { att1: Buffer.from('secret') } });
  assert.equal(await archive.suggest('业务一组'), '');
  await archive.file(first.info, { remember: true });
  assert.equal(await newStore().suggest('  业务一组  '), first.info.hospital);
  assert.equal(path.basename(first.root), first.info.title);
  await assert.rejects(archive.file(row('100002', { group: '另一院区' }), { remember: true }), /项目名称/);
  assert.equal(await archive.suggest('另一院区'), '');
  const sibling = await archive.file(row('100002', { group: '另一院区' }), { remember: true, projectName: '筛选项目分院' });
  assert.notEqual(first.root, sibling.root);
  assert.equal(path.dirname(first.root), path.dirname(sibling.root));
  assert.equal(await archive.suggest('另一院区'), first.info.hospital);
  await assert.rejects(archive.file(row('100001', { hospital: '另一院' })), /另一家医院/);
  await assert.rejects(archive.file(row('100003', { hospital: '另一院' }), { remember: true }), /发起组/);
  await assert.rejects(archive.file(row('100004', { linked: [row('100005', { hospital: '另一院' })] })), /关联单医院/);
  for (const scope of ['BOS-1/account-B', 'BOS-2/account-A']) {
    const other = newStore({ scope });
    assert.deepEqual(await other.list(), []);
    assert.equal(await other.suggest('业务一组'), '');
    await assert.rejects(other.get(first.id), /找不到/);
    await assert.rejects(other.readAttachment(first.id, 1, 'att1'), /找不到/);
    await assert.rejects(other.file(row()), /项目名称/);
    const item = await other.file(row(), { projectName: '查询筛选 ' + scope.replace('/', ' ') });
    assert.notEqual(item.root, first.root);
    assert.notEqual(item.id, first.id);
  }
  assert.equal((await archive.list()).length, 2);
});

test('A08 stale concurrent edits cannot silently replace the current material version', async t => {
  const { archive, newStore } = await fixture(t);
  const item = await archive.file(row());
  const results = await Promise.allSettled(['甲', '乙'].map(summary =>
    newStore().file(row('100001', { summary }), { expectedVersion: item.version })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await archive.get(item.id)).version, 2);
  assert.equal((await archive.get(item.id, 1)).info.summary, row().summary);
  await assert.rejects(archive.file(row(), { expectedVersion: 1 }), /版本已更新/);
});

test('A09 linked records preserve same-name attachments, exact source and historical bytes', async t => {
  const { archive } = await fixture(t);
  const input = row('100001', { attachments: [file()], linked: [
    row('100002', { hospital: '', attachments: [file('att2', '100002')], raw: 'private-linked' }),
  ] });
  const first = await archive.file(input, { files: { att1: Buffer.from('first'), att2: Buffer.from('second') } });
  assert.equal(first.info.attachments[0].state, 'stored');
  assert.equal(first.info.linked[0].attachments[0].sourceNumber, '100002');
  assert.equal(first.info.linked[0].hospital, first.info.hospital);
  assert.equal(first.info.linked[0].raw, 'private-linked');
  assert.equal(first.info.attachments[0].sha256, hash('first'));
  assert.equal(first.info.linked[0].attachments[0].sha256, hash('second'));
  const second = await archive.file(input, { files: { att1: Buffer.from('new'), att2: Buffer.from('second') } });
  assert.equal(second.version, 2);
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.equal(second.root, first.root);
  const read = async (version: number, id: string) => Buffer.from(await archive.readAttachment(first.id, version, id)).toString();
  assert.equal(await read(1, 'att1'), 'first');
  assert.equal(await read(2, 'att1'), 'new');
  assert.equal(await read(2, 'att2'), 'second');
  await assert.rejects(read(2, 'unknown'), /原件/);
  await assert.rejects(read(3, 'att1'), /找不到/);
  const approved = structuredClone(second.info);
  approved.attachments[0].state = 'verified';
  const verified = await archive.file(approved, { expectedVersion: 2 });
  assert.equal(verified.version, 3);
  assert.equal((await archive.get(first.id, 2)).info.attachments[0].state, 'stored');
});

test('A09 failed/pending attachments cannot be read or counted as verified', async t => {
  const { archive } = await fixture(t);
  const entry = await archive.file(row('100001', { attachments: [
    file(), file('missing', '100001', { state: 'failed', text: 'do not trust', sha256: hash('unverified') }),
  ] }));
  assert.deepEqual(entry.info.attachments.map(f => f.state), ['pending', 'failed']);
  assert.equal(entry.info.attachments[1].sha256, undefined);
  assert.equal(entry.info.attachments[1].text, undefined);
  await assert.rejects(archive.readAttachment(entry.id, 1, 'missing'), /没有该附件/);
});

test('A09 reject undeclared bytes, duplicate IDs, mismatched hashes and unbound digest reuse', async t => {
  const { archive, baseDir } = await fixture(t);
  await assert.rejects(archive.file(row(), { files: { extra: Buffer.from('x') } }), /未在清单/);
  await assert.rejects(archive.file(row('100001', { attachments: [file(), file()] })), /重复/);
  await assert.rejects(archive.file(row('100001', { attachments: [file('x', 'wrong')] })), /来源/);
  await assert.rejects(archive.file(withAttachment(), { files: { att1: new Uint8Array(0) } }), /不能为空/);
  const falsified = withAttachment();
  falsified.attachments[0].sha256 = hash('expected');
  await assert.rejects(archive.file(falsified, { files: { att1: Buffer.from('wrong') } }), /摘要/);
  assert.equal(existsSync(baseDir), false);
  const item = await archive.file(withAttachment(), { files: { att1: Buffer.from('secret') } });
  await assert.rejects(archive.file(row('100002', { attachments: [
    file('att1', '100002', { state: 'verified', sha256: item.info.attachments[0].sha256 }),
  ] })), /原始字节/);
  assert.equal((await archive.list()).length, 1);
});

test('A09 corrupt attachment originals are rejected, including after restart', async t => {
  const { archive, home, newStore } = await fixture(t);
  const item = await archive.file(withAttachment(), { files: { att1: Buffer.from('original') } });
  const db = await openState(home);
  try { db.prepare('UPDATE intake_originals SET body=?').run(Buffer.from('not original')); }
  finally { db.close(); }
  await assert.rejects(newStore().get(item.id), /校验/);
  await assert.rejects(newStore().readAttachment(item.id, item.version, 'att1'), /校验/);
});

test('A10 link a manual archive explicitly, keep old version and recover the same edited worktree', async t => {
  const { archive, newStore } = await fixture(t);
  const manual = row('手工-101', { source: 'manual', attachments: [file('m', '手工-101')] });
  const saved = await archive.file(manual, { files: { m: Buffer.from('by hand') } });
  const note = path.join(saved.root, '需求说明.md');
  await appendFile(note, '\n用户补充说明');
  const before = await readFile(note);
  await assert.rejects(archive.file(row('100001', { hospital: '异院' }), { linkId: saved.id }), /医院/);
  await assert.rejects(newStore({ scope: 'other' }).file(row(), { linkId: saved.id }), /找不到/);
  assert.deepEqual(await readFile(note), before);
  assert.deepEqual((await archive.get(saved.id)).info, saved.info);
  const linked = await archive.file(row(), { linkId: saved.id, expectedVersion: 1 });
  assert.equal(linked.id, saved.id);
  assert.equal(linked.version, 2);
  assert.equal(linked.root, saved.root);
  assert.ok((await readFile(note,'utf8')).endsWith('用户补充说明'));
  assert.equal((await archive.get(saved.id, 1)).info.source, 'manual');
  assert.equal(Buffer.from(await archive.readAttachment(linked.id, 1, 'm')).toString(), 'by hand');
  assert.deepEqual(await newStore().file(row(), { linkId: saved.id, expectedVersion: 1 }), linked);
  await assert.rejects(archive.file(manual), /已关联/);
  await assert.rejects(archive.file(row('100002'), { linkId: saved.id }), /已关联/);
  assert.deepEqual(await newStore().list(), [linked]);
  assert.equal((await archive.matching('manual', [manual.number])).size, 0);
  assert.equal((await archive.matching('BOS', [linked.info.number])).get(linked.info.number)?.id, linked.id);
});

test('A10 conflict preview and cancellation leave an old directory untouched and prevent duplicate BOS binding', async t => {
  const { archive, baseDir } = await fixture(t);
  const old = path.join(baseDir, '旧档');
  await mkdir(old, { recursive: true });
  const previous = path.join(old, '原件.txt');
  await writeFile(previous, 'old');
  const snapshot = await readFile(previous);
  const manual = await archive.file(row('old', { source: 'manual' }));
  await assert.rejects(archive.file(row()), /项目名称/);
  const bos = await archive.file(row(), { projectName: '查询筛选正式版' });
  const preview = await archive.get(manual.id);
  assert.equal(preview.info.source, 'manual');
  assert.deepEqual(await readFile(previous), snapshot);
  await assert.rejects(archive.file(row(), { linkId: manual.id }), /已有其他档案/);
  assert.equal((await archive.get(manual.id)).version, 1);
  assert.deepEqual(await archive.get(bos.id), bos);
  assert.deepEqual(await readFile(previous), snapshot);
});

test('A08 unknown or nested directories, hardlink substitution and stale ownership are blocked', async t => {
  const { archive, baseDir, newStore } = await fixture(t);
  const item = await archive.file(row());
  const doc = path.join(item.root, '需求说明.md');
  const copy = path.join(baseDir, 'external-copy.md');
  await link(doc, copy);
  const saved = await readFile(doc);
  await assert.rejects(archive.file(row()), /归属变化/);
  assert.deepEqual(await readFile(doc), saved);
  await assert.rejects(newStore({ baseDir: item.root }).file(row('100002')), /嵌套/);
  assert.deepEqual((await readdir(item.root)).sort(), ['requirements','补充说明.md','需求说明.md'].sort());
});

test('A08 interrupted reservation is recoverable, no archive is published before its marker exists', async t => {
  const { archive, baseDir, home, newStore } = await fixture(t);
  await mkdir(baseDir);
  const parent = path.join(baseDir, row().hospital);
  await writeFile(parent, 'conflict');
  await assert.rejects(archive.file(row()));
  assert.deepEqual(await archive.list(), []);
  assert.equal(await readFile(parent, 'utf8'), 'conflict');
  const db = await openState(home);
  let ownership;
  try {
    ownership = db.prepare('SELECT id,root,version FROM intake_archives').get()!;
    assert.equal(ownership.version, 0);
    assert.equal(db.prepare('SELECT outcome FROM intake_operations').get()!.outcome, 'failed');
  } finally { db.close(); }
  await rm(parent);
  const recovered = await newStore().file(row());
  assert.equal(recovered.id, ownership.id);
  assert.equal(recovered.root, ownership.root);
  assert.equal(recovered.version, 1);
  assert.deepEqual((await readdir(recovered.root)).sort(), ['requirements','补充说明.md','需求说明.md'].sort());
});

test('A08 independent Node processes claiming one directory converge on one archive', async t => {
  const { archive, home, baseDir } = await fixture(t);
  const archiveUrl = new URL('../src/archive.ts', import.meta.url).href;
  const content = [
    'import { createArchive } from ' + JSON.stringify(archiveUrl),
    'const archive = createArchive(' + JSON.stringify(home) + ',' +
      JSON.stringify({ scope: 'BOS-1/account-A', acceptor: '甲', baseDir }) + ')',
    'const r = await archive.file(' + JSON.stringify(row()) + ',{expectedVersion:0})',
    'console.log(r.id)',
  ].join(';');
  const run = () => promisify(execFile)(process.execPath, [
    '--experimental-strip-types', '--input-type=module', '-e', content,
  ], { windowsHide: true, timeout: 15_000 });
  const writers = await Promise.all([run(), run(), run()]);
  const saved = await archive.list();
  assert.equal(saved.length, 1);
  for (const w of writers) assert.equal(w.stdout.trim(), saved[0].id);
  assert.deepEqual((await readdir(saved[0].root)).sort(), ['requirements','补充说明.md','需求说明.md'].sort());
});

test('A09 archived bytes survive a repeated unselected preview; changed raw HTML invalidates the evidence', async t => {
  const { archive } = await fixture(t);
  const input = withAttachment();
  const first = await archive.file(input, { files: { att1: Buffer.from('secret') } });
  const unchanged = await archive.file(input, { expectedVersion: 1 });
  assert.deepEqual(unchanged, first);
  const changed = await archive.file({ ...input, raw: '<img src="another-attachment">' });
  assert.equal(changed.version, 2);
  assert.equal(changed.info.attachments[0].state, 'pending');
  assert.equal(Buffer.from(await archive.readAttachment(first.id, 1, 'att1')).toString(), 'secret');
  await assert.rejects(archive.readAttachment(first.id, 2, 'att1'), /没有该附件/);
});

test('A08 changed ownership marker prevents opening a replacement folder', async t => {
  const { archive } = await fixture(t);
  const first = await archive.file(row());
  const doc = path.join(first.root, '需求说明.md');
  await writeFile(doc, 'foreign archive');
  await assert.rejects(archive.get(first.id), /归属变化/);
  await assert.rejects(archive.file(row()), /归属变化/);
  assert.equal(await readFile(doc, 'utf8'), 'foreign archive');
  assert.equal((await archive.get(first.id, 1)).info.number, row().number);
});
