import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEngine } from '../src/engine.ts';
import { readLocalFiles } from '../src/locator-source.ts';
import { createImporter } from '../src/importer.ts';
import { advance, loadIntent, verifyEvidence } from '../src/importer-ledger.ts';
import { required } from '../src/importer-files.ts';
import type { RawSource } from '../src/prepare-types';

const scriptName = 'skill/source-intake/scripts/source_intake.py';
const engine = createEngine({ script: path.resolve(existsSync(scriptName) ? scriptName : '../../' + scriptName) });
const op = () => randomBytes(32).toString('hex');
const allow = async () => {};
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const raw = (file: string, content: string | Buffer, origin = '隔离测试样本'): RawSource => {
  const data = Buffer.from(content);
  return { file, origin, data, sha256: sha(data) };
};
async function fixture(t: TestContext) {
  const base = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(base, 'orca-import-preview-'));
  t.after(async () => {
    assert.equal(path.dirname(dir), base);
    assert.ok(path.basename(dir).startsWith('orca-import-preview-'));
    assert.equal(await realpath(dir), dir);
    assert.ok(!(await lstat(dir)).isSymbolicLink());
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(dir, '模拟医院');
  const home = path.join(dir, '私有资料');
  const baseDir = path.join(root, '.source-intake', 'batches');
  await mkdir(root);
  return { dir, root, home, baseDir, importer: createImporter(home, engine) };
}

test('A25 只读原生选择保留相对关系、真实本机来源和全部字节，取消选择不读取', async t => {
  const { dir, root, importer } = await fixture(t);
  const a = path.join(dir, 'A', '题目.csp');
  const b = path.join(dir, 'B', '题目.csp');
  for (const f of [a, b]) await mkdir(path.dirname(f));
  const bytes = Buffer.from('\ufeff' + '中文\r\n'.repeat(270_000));
  await writeFile(a, bytes);
  await writeFile(b, '另一个文件');
  assert.deepEqual(await readLocalFiles([]), []);
  const selection = await readLocalFiles([a, b, a]);
  assert.deepEqual(selection.map(i => i.file), ['A/题目.csp', 'B/题目.csp']);
  assert.equal(selection[0].origin, a);
  assert.deepEqual(selection[0].data, bytes);
  assert.equal(selection[0].sha256, sha(bytes));
  const preview = await importer.preview(root, op(), selection);
  assert.deepEqual(preview.items.map(i => i.target), ['frontend/A/题目.csp', 'frontend/B/题目.csp']);
  await writeFile(a, '已被外部改动');
  await assert.rejects(importer.apply(preview, allow), /变化/);
  assert.deepEqual(await readdir(root), []);
});

test('A26-A27 真实引擎保留 UTF8 BOM、GB18030、换行与原件，整批撤销只移动新文件', async t => {
  const { root, home, importer, baseDir } = await fixture(t);
  const files = [
    raw('csp/med/首页.csp', '\ufeff<!-- 中文 -->\r\n第二行\r\n'),
    raw('scripts/med/中文.js', Buffer.from('2f2fd6d0cec40d0a', 'hex')),
    raw('main.css', 'p{ color: red; }\n'),
    raw('web.mod.Patient.cls', 'Class web.mod.Patient Extends %RegisteredObject\n{\n}\n'),
  ];
  const same = path.join(root, 'frontend/scripts/dhcnewpro/dhcemc/css/main.css');
  await mkdir(path.dirname(same), { recursive: true });
  await writeFile(same, files[2].data);
  const initial = await importer.preview(root, op(), files);
  const prepared = JSON.parse(JSON.stringify(initial)) as typeof initial;
  assert.deepEqual(prepared.items.map(i => i.encoding), ['UTF-8 BOM', 'GB18030', 'UTF-8', 'UTF-8']);
  assert.deepEqual(prepared.items.map(i => i.target), ['frontend/csp/med/首页.csp', 'frontend/scripts/med/中文.js',
    'frontend/scripts/dhcnewpro/dhcemc/css/main.css', 'backend/web/mod/web.mod.Patient.cls']);
  assert.deepEqual(prepared.items.map(i => i.state), ['ready', 'ready', 'identical', 'ready']);
  assert.equal(await importer.reconcile(prepared), undefined);
  let guards = 0;
  const applied = await importer.apply(prepared, async () => { guards++; });
  assert.equal(guards, 1);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(applied.items.map(i => i.state), ['written', 'written', 'identical', 'written']);
  const again = createImporter(home, engine);
  assert.deepEqual(await again.reconcile(prepared), applied);
  await assert.rejects(again.apply(prepared, allow), /重复/);
  const manifestPath = path.join(baseDir, applied.batchId!, 'manifest.json');
  const manifest = await readFile(manifestPath, 'utf8');
  for (const [i, src] of files.entries()) {
    assert.deepEqual(await again.original(applied, src.file), src.data);
    assert.deepEqual(await again.current(applied, src.file), src.data);
    const snapshot = JSON.parse(manifest).items[i].source.snapshot;
    assert.deepEqual(await readFile(path.join(path.dirname(manifestPath), snapshot)), src.data);
  }
  const reverted = await again.revert(applied, allow);
  assert.equal(reverted.status, 'reverted', reverted.issue);
  assert.deepEqual(await again.reconcile(prepared), reverted);
  assert.deepEqual(await again.revert(applied, allow), reverted);
  assert.deepEqual(reverted.items.map(i => i.state), ['reverted', 'reverted', 'identical', 'reverted']);
  for (const [i, src] of files.entries()) {
    assert.deepEqual(await again.original(reverted, src.file), src.data);
    if (i !== 2) await assert.rejects(lstat(path.join(root, applied.items[i].target!)), { code: 'ENOENT' });
  }
  assert.deepEqual(await readFile(same), files[2].data);
  assert.equal(await readFile(manifestPath, 'utf8'), manifest);
  assert.deepEqual(await readdir(baseDir), [applied.batchId]);
});

test('院端混合编码保留原件，按 UTF-8 工作副本判同、恢复与撤销，超过预览长度也不截断', async t => {
  const { root, home, importer } = await fixture(t);
  const gb = Buffer.from('2f2fd6d0cec40d0a', 'hex');
  const big = Buffer.alloc(1024 * 1024 + 1, 0x61);
  const utf8 = Buffer.from('//中文\r\n');
  const files = [
    raw('csp/page.csp', gb),
    raw('scripts/long.js', Buffer.concat([big, gb])),
    raw('scripts/other.js', Buffer.from('\ufeff//中文\r\n', 'utf16le')),
    raw('scripts/bom.css', '\ufeff/* 中文 */\n'),
  ].map(src => ({ ...src, hospital: true as const }));
  const same = path.join(root, 'frontend/csp/page.csp');
  await mkdir(path.dirname(same), { recursive: true });
  await writeFile(same, utf8);
  const prepared = await importer.preview(root, op(), files);
  assert.deepEqual(prepared.items.map(x => x.state), ['identical', 'ready', 'ready', 'ready']);
  assert.deepEqual(prepared.items.map(x => x.encoding), ['GB18030', 'GB18030', 'UTF-16 LE', 'UTF-8 BOM']);
  const expected = [utf8, Buffer.concat([big, utf8]), utf8, files[3].data];
  const applied = await importer.apply(prepared, allow);
  assert.equal(applied.status, 'applied', applied.issue);
  const again = createImporter(home, engine);
  assert.deepEqual(await again.reconcile(prepared), applied);
  for (const [i, file] of files.entries()) {
    assert.equal(applied.items[i].sha256, sha(file.data));
    assert.deepEqual(await again.original(applied, file.file), file.data);
    assert.deepEqual(await again.current(applied, file.file), expected[i]);
    assert.equal(applied.items[i].working?.sha256, i === 3 ? undefined : sha(expected[i]));
  }
  const reverted = await again.revert(applied, allow);
  assert.equal(reverted.status, 'reverted', reverted.issue);
  assert.deepEqual(await again.reconcile(prepared), reverted);
  assert.deepEqual(await readFile(same), utf8);
  assert.deepEqual(await again.original(reverted, files[1].file), files[1].data);
});

test('转码后有编辑时拒绝撤销，新的院端导入也不会覆盖已改副本', async t => {
  const { root, importer } = await fixture(t);
  const src = { ...raw('csp/page.csp', Buffer.from('2f2fd6d0cec40d0a', 'hex')), hospital: true as const };
  const applied = await importer.apply(await importer.preview(root, op(), [src]), allow);
  const file = path.join(root, applied.items[0].target!);
  await writeFile(file, '//本地\r\n');
  await assert.rejects(importer.revert(applied, allow), /无法安全撤销/);
  assert.equal((await importer.preview(root, op(), [src])).items[0].state, 'conflict');
  assert.equal(await readFile(file, 'utf8'), '//本地\r\n');
});

test('旧批次只认可有凭据的原文件原地转码，保留旧回执并拒绝冒用修复记录', async t => {
  const { root, home, importer } = await fixture(t);
  const file = raw('csp/page.csp', Buffer.from('2f2fd6d0cec40d0a', 'hex'), '院端 · 测试');
  const prepared = await importer.preview(root, op(), [file]);
  const applied = await importer.apply(prepared, allow);
  const old = await loadIntent(home, prepared.operation);
  const location = path.join(root, applied.items[0].target!);
  const record = async () => {
    const { data, sha256, stamp } = await required(location);
    return { ...old, utf8Upgrade: { 0: { sha256, stamp, bytes: data.length } } };
  };
  await writeFile(location, '//改动\r\n');
  await assert.rejects(verifyEvidence(await record()), /核对/);
  await writeFile(location, '//中文\r\n');
  await assert.rejects(importer.revert(applied, allow), /无法安全撤销/);
  const repaired = await record();
  assert.deepEqual(await verifyEvidence(repaired), old.proof);
  await advance(home, repaired, old);
  const again = createImporter(home, engine);
  assert.deepEqual(await again.reconcile(prepared), applied);
  assert.equal((await again.revert(applied, allow)).status, 'reverted');
  assert.deepEqual(await again.original(applied, file.file), file.data);
});

test('A26 整批阻断未知编码、错误类名、已有修改和同目标歧义，不进入 apply', async t => {
  const { root, dir, importer } = await fixture(t);
  const existing = path.join(root, 'frontend/csp/old.csp');
  await mkdir(path.dirname(existing), { recursive: true });
  await writeFile(existing, '本地修改');
  const preview = await importer.preview(root, op(), [
    raw('bad.js', Buffer.from('efbbbf80', 'hex')), raw('hidden.css', Buffer.from([0xff])),
    raw('old.csp', '旧版'), raw('web.A.cls', 'Class other.A\n{}'), raw('A.cls', 'Class web.A\n{}'),
    raw('csp/dup.js', 'a'), raw('frontend/csp/dup.js', 'b'), raw('ready.js', 'ok'),
  ]);
  assert.deepEqual(preview.items.map(i => i.state),
    ['unknown','unknown','conflict','conflict','conflict','conflict','conflict','ready']);
  const result = await importer.apply(preview, async () => { assert.fail('blocked before guard'); });
  assert.equal(result.status, 'blocked');
  assert.equal(await readFile(existing, 'utf8'), '本地修改');
  assert.deepEqual(await readdir(root), ['frontend']);
  assert.deepEqual(await readdir(path.dirname(existing)), ['old.csp']);
  const local = path.join(dir, 'A.cls');
  await writeFile(local, 'Class web.A\n{}');
  const localPlan = await importer.preview(root, op(), await readLocalFiles([local]));
  assert.equal(localPlan.items[0].state, 'ready');
  assert.equal(localPlan.items[0].target, 'backend/web/A.cls');
});

test('A26 拒绝越界键、伪摘要、过期授权、伪造计划和预览后改变的来源与目标', async t => {
  const { root, importer } = await fixture(t);
  for (const file of ['../bad.js','C:/evil.js','scripts/CON.js','恶意?.css','.git/evil.csp','a.js:stream','/root.js']) {
    await assert.rejects(importer.preview(root, op(), [raw(file, 'x')]));
  }
  const src = raw('a.js', 'initial');
  await assert.rejects(importer.preview(root, '../bad', [src]));
  await assert.rejects(importer.preview(root, op(), [{ ...src, sha256: op() }]), /摘要/);
  await assert.rejects(importer.preview(root, op(), [src, src]), /重复/);
  await assert.rejects(importer.preview(root, op(), Array(41).fill(src)), /40/);
  const prepared = await importer.preview(root, op(), [src]);
  const forged = structuredClone(prepared);
  forged.items[0].target = '../bad.js';
  await assert.rejects(importer.apply(forged, allow), /变化/);
  await assert.rejects(importer.apply(prepared, async () => { throw Error('授权已失效'); }), /失效/);
  await writeFile(prepared.plan!.items[0].source_path!, 'changed');
  await assert.rejects(importer.apply(prepared, allow), /变化/);
  assert.deepEqual(await readdir(root), []);
  const second = await importer.preview(root, op(), [src]);
  const file = path.join(root, second.items[0].target!);
  await assert.rejects(importer.apply(second, async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '新的本地内容');
  }), /变化/);
  assert.equal(await readFile(file, 'utf8'), '新的本地内容');
  assert.deepEqual(await readdir(root), ['frontend']);
});

test('A26 Python 上次预览后、调用应用前出现目标，真实 expected-plan 拒绝覆盖', async t => {
  const { root, home, baseDir } = await fixture(t);
  const importer = createImporter(home, {
    ...engine,
    async apply(input, plan) {
      const target = plan.items[0].target_path!;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, '后续修改');
      return engine.apply(input, plan);
    },
  });
  const plan = await importer.preview(root, op(), [raw('demo.csp', '测试')]);
  await assert.rejects(importer.apply(plan, allow), /变化/);
  assert.equal(await readFile(path.join(root, plan.items[0].target!), 'utf8'), '后续修改');
  assert.ok(!existsSync(baseDir));
  assert.equal((await importer.reconcile(plan))?.status, 'partial');
});

test('A27 中断仅有同摘要目标不是成功证据，不能重放或擅自撤销', async t => {
  const { home, root, importer } = await fixture(t);
  const src = raw('new.js', 'work');
  const first = createImporter(home, {
    ...engine,
    async apply(_, plan) {
      const file = plan.items[0].target_path!;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, src.data);
      throw Error('模拟进程中断');
    },
  });
  const prepared = await first.preview(root, op(), [src, raw('other.js', 'more')]);
  await assert.rejects(first.apply(prepared, allow), /进程中断/);
  const result = await importer.reconcile(prepared);
  assert.equal(result?.status, 'partial');
  await assert.rejects(importer.apply(prepared, allow), /重复/);
  await assert.rejects(importer.revert(result!, allow));
  assert.deepEqual(await readFile(path.join(root, prepared.items[0].target!)), src.data);
  assert.ok(!existsSync(path.join(root, prepared.items[1].target!)));
});

test('A27 Python 已完成、回执丢失，重启仅核实本批，拒绝伪造回执及篡改后的批次', async t => {
  const { home, root, importer, baseDir } = await fixture(t);
  const other = await importer.preview(root, op(), [raw('other.js', '其他')]);
  await importer.apply(other, allow);
  const first = createImporter(home, {
    ...engine,
    async apply(request, plan) {
      await engine.apply(request, plan);
      throw Error('模拟回执丢失');
    },
  });
  const src = raw('new.js', 'new');
  const prepared = await first.preview(root, op(), [src]);
  await assert.rejects(first.apply(prepared, allow), /丢失/);
  const resumed = await importer.reconcile(prepared);
  assert.equal(resumed?.status, 'applied');
  assert.equal((await readdir(baseDir)).length, 2);
  assert.deepEqual(await importer.reconcile(prepared), resumed);
  const fake = structuredClone(resumed!);
  fake.items[0].target = '../unrelated.js';
  await assert.rejects(importer.current(fake, src.file), /变化/);
  await assert.rejects(importer.original(resumed!, '../outside.js'), /清单/);
  await assert.rejects(importer.revert(fake, allow), /变化/);
  const pathToManifest = path.join(baseDir, resumed!.batchId!, 'manifest.json');
  const manifest = JSON.parse(await readFile(pathToManifest, 'utf8'));
  manifest.items[0].status = 'skipped-same';
  await writeFile(pathToManifest, JSON.stringify(manifest));
  assert.equal((await importer.reconcile(prepared))?.status, 'partial');
  await assert.rejects(importer.revert(resumed!, allow), /变化/);
  assert.deepEqual(await importer.current(resumed!, src.file), src.data);
  assert.deepEqual(await importer.original(resumed!, src.file), src.data);
  assert.equal((await readdir(baseDir)).length, 2);
});

test('A27 撤销前逐项核验，在任一文件被编辑或替换时全批保留', async t => {
  const { root, importer } = await fixture(t);
  const sources = [raw('one.csp', '一'), raw('two.js', '二')];
  const prepared = await importer.preview(root, op(), sources);
  const result = await importer.apply(prepared, allow);
  const target = path.join(root, result.items[1].target!);
  await assert.rejects(importer.revert(result, async () => { throw Error('撤销授权失效'); }), /失效/);
  await assert.rejects(importer.revert(result, async () => {
    await writeFile(target, '已经修改');
  }), /变化/);
  assert.deepEqual(await importer.current(result, 'one.csp'), sources[0].data);
  assert.equal(await readFile(target, 'utf8'), '已经修改');
  assert.deepEqual(await importer.original(result, 'two.js'), sources[1].data);
  await rename(target, target + '.preserved');
  await writeFile(target, sources[1].data);
  await assert.rejects(importer.revert(result, allow), /变化/);
  assert.deepEqual(await importer.current(result, 'one.csp'), sources[0].data);
  assert.deepEqual(await importer.current(result, 'two.js'), sources[1].data);
});

test('A27 同一操作并发双击只有一次调用原引擎', async t => {
  const { root, home, baseDir } = await fixture(t);
  let count = 0;
  const importer = createImporter(home, {
    ...engine,
    async apply(request, plan) { count++; return engine.apply(request, plan); },
  });
  const prepared = await importer.preview(root, op(), [raw('a.js', 'a')]);
  const results = await Promise.allSettled([importer.apply(prepared, allow), importer.apply(prepared, allow)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(count, 1);
  assert.equal((await readdir(baseDir)).length, 1);
});

test('A26 阻止目录链接、硬链接和重新建立的同名工作区', async t => {
  const { root, dir, importer } = await fixture(t);
  const other = path.join(dir, '外部');
  await mkdir(other);
  const source = path.join(other, 'source.js');
  await writeFile(source, '不能更改');
  await symlink(other, path.join(root, 'frontend'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(importer.preview(root, op(), [raw('a.js', 'a')]), /链接/);
  const root2 = path.join(dir, '普通目录');
  await mkdir(path.join(root2, 'frontend/csp'), { recursive: true });
  await link(source, path.join(root2, 'frontend/csp/file.csp'));
  await assert.rejects(importer.preview(root2, op(), [raw('file.csp', 'b')]), /链接/);
  const prepared = await importer.preview(root2, op(), [raw('a.js', 'a')]);
  await rename(root2, root2 + '-old');
  await mkdir(root2);
  await assert.rejects(importer.apply(prepared, allow), /变化/);
  assert.deepEqual(await readdir(root2), []);
  assert.equal(await readFile(source, 'utf8'), '不能更改');
});

test('A27 工作区路径大小写兼容，暂存丢失只从已核验快照找原版，绝不拿现状顶替', async t => {
  const { root, importer, baseDir } = await fixture(t);
  const real = path.join(root, 'WorkCase');
  await mkdir(real);
  const supplied = process.platform === 'win32' ? path.join(root, 'workcase') : real;
  const src = raw('csp/med/Demo.js', '\ufeff中文\r\n');
  const prepared = await importer.preview(supplied, op(), [src]);
  const receipt = await importer.apply(prepared, allow);
  assert.equal(receipt.root, supplied);
  assert.equal(receipt.items[0].target, 'frontend/csp/med/Demo.js');
  const slot = prepared.plan!.items[0].source_path!;
  await rename(slot, slot + '.test');
  await writeFile(path.join(real, receipt.items[0].target!), '已改文字');
  assert.deepEqual(await importer.original(receipt, src.file), src.data);
  const batch = path.join(real, path.relative(root, baseDir), receipt.batchId!);
  const manifest = JSON.parse(await readFile(path.join(batch, 'manifest.json'), 'utf8'));
  await writeFile(path.join(batch, manifest.items[0].source.snapshot), '错误');
  await assert.rejects(importer.original(receipt, src.file), /无法核实/);
  assert.equal(Buffer.from(await importer.current(receipt, src.file)).toString(), '已改文字');
});
