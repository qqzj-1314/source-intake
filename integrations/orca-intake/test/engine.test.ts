import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createEngine, EngineError, textDiff } from '../src/engine.ts';

const enginePath = 'skill/source-intake/scripts/source_intake.py';
const script = resolve(existsSync(enginePath) ? enginePath : '../../' + enginePath);
const engine = createEngine({ script });
const run = promisify(execFile);

async function fixture(t: TestContext) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'orca-engine-合成 '));
  t.after(async () => {
    assert.equal(await realpath(dir), dir);
    assert.equal(dirname(dir), parent);
    assert.ok(basename(dir).startsWith('orca-engine-合成 '));
    assert.equal((await lstat(dir)).isSymbolicLink(), false);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

test('A03 自检运行真实引擎，核对原版和冲突，隔离文件全部收回', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, '保留.txt'), '不动');
  const result = await engine.selfTest(dir);
  assert.equal(result.ok, true, result.detail);
  assert.match(result.detail, /Python 3\.\d+\.\d+ · 导入引擎/);
  assert.deepEqual(await readdir(dir), ['保留.txt']);
  assert.equal(await readFile(join(dir, '保留.txt'), 'utf8'), '不动');
});

test('A03 指定运行环境不可用不绕过，无详细路径、文件和 stderr 泄露', async t => {
  const dir = await fixture(t);
  const unavailable = createEngine({ script, python: join(dir, 'missing-python.exe') });
  const msg = await unavailable.selfTest(dir);
  assert.equal(msg.ok, false);
  assert.match(msg.detail, /Python/);
  assert.ok(!msg.detail.includes(dir));
  const missing = createEngine({ script: join(dir, 'missing-engine.py') });
  const output = await missing.selfTest(dir);
  assert.equal(output.ok, false);
  assert.ok(!output.detail.includes(dir));
  assert.deepEqual(await readdir(dir), []);
});

test('A03 缺计划、修改需求、替换源文件和修改计划都不能写入', async t => {
  const dir = await fixture(t);
  const root = join(dir, '试验 项目');
  const source = join(dir, 'a.js');
  await writeFile(source, '// 初始版本');
  const request = { root, sources: [{ path: source }], requirement: { title: '初版' } };
  const plan = await engine.plan(request);
  const mismatch = { name: 'EngineError', type: 'PlanMismatchError' };
  await assert.rejects(engine.apply(request, null as never), mismatch);
  await assert.rejects(engine.apply({ ...request, requirement: { title: '二版' } }, plan), mismatch);
  const modified = structuredClone(plan);
  modified.items[0].original_sha256 = null;
  await assert.rejects(engine.apply(request, modified), mismatch);
  await writeFile(source, '// 更新版本');
  await assert.rejects(engine.apply(request, plan), mismatch);
  assert.equal(existsSync(root), false);
});

test('A03 重复来源整批拦截，能区分进程退出码和业务状态', async t => {
  const dir = await fixture(t);
  const request = { root: join(dir, 'project'), sources: [
    { filename: 'duplicate.js', text: '// a' }, { filename: 'DUPLICATE.js', text: '// b' },
  ] };
  const preview = await engine.plan(request);
  assert.equal(preview.summary.conflict, 2);
  await assert.rejects(engine.apply(request, preview), e =>
    e instanceof EngineError && e.exitCode === 1 && e.payload?.status === 'blocked');
  assert.equal(existsSync(request.root), false);
});

test('A03 预览自动分配的工作包名在应用时保留，JSON 回读仍可核验', async t => {
  const dir = await fixture(t);
  const request = { root: join(dir, '工程'), sources: [], work_package: { enabled: true } };
  const preview = await engine.plan(request);
  const result = await engine.apply(request, JSON.parse(JSON.stringify(preview)));
  assert.equal(result.status, 'completed');
  assert.equal((result.work_package as { name: string }).name, preview.work_package.name);
  assert.deepEqual(request.work_package, { enabled: true });
});

test('A04 普通目录和 Git 未跟踪文件同样按原版比对，无暂存、提交或覆盖', async t => {
  const dir = await fixture(t);
  const target = join(dir, 'demo.js');
  const baseline = '// 既有改动\nlet a = 0;\nreturn a;';
  const candidate = '// 既有改动\nlet a = 1;\nreturn a;';
  await writeFile(target, candidate);
  const expected = [
    { kind: 'same', before: 1, after: 1, text: '// 既有改动' },
    { kind: 'remove', before: 2, after: null, text: 'let a = 0;' },
    { kind: 'add', before: null, after: 2, text: 'let a = 1;' },
    { kind: 'same', before: 3, after: 3, text: 'return a;' },
  ];
  assert.deepEqual(textDiff(baseline, await readFile(target, 'utf8')), expected);
  const git = async (...args: string[]) =>
    (await run('git', ['-C', dir, ...args], { windowsHide: true, encoding: 'utf8' })).stdout;
  await git('init', '--quiet');
  const status = await git('status', '--porcelain');
  assert.match(status, /\?\? demo\.js/);
  assert.deepEqual(textDiff(baseline, await readFile(target, 'utf8')), expected);
  assert.equal(await git('status', '--porcelain'), status);
  assert.equal(await git('ls-files'), '');
  assert.equal(await readFile(target, 'utf8'), candidate);
});

test('A04 空输入、行首插入、尾部删除、CRLF 和缺少末尾换行清晰可辨', () => {
  assert.deepEqual(textDiff('', ''), []);
  assert.deepEqual(textDiff('', '第一行'), [{ kind: 'add', before: null, after: 1, text: '第一行' }]);
  assert.deepEqual(textDiff('旧\n尾\n', '头\n旧\n').map(r => [r.kind, r.before, r.after]), [
    ['add', null, 1], ['same', 1, 2], ['remove', 2, null],
  ]);
  assert.deepEqual(textDiff('x\r\n', 'x\n').map(r => r.text), ['x  〔CRLF〕', 'x  〔LF〕']);
  assert.deepEqual(textDiff('x\n', 'x').map(r => r.text), ['x  〔LF〕', 'x  〔无换行〕']);
});

test('A04 大文件有上界，长文件只改一行仍能定位，不伪报相同', () => {
  assert.equal(textDiff('x'.repeat(1024 * 1024 + 1), '')[0].kind, 'limit');
  assert.equal(textDiff('\n'.repeat(4001), '')[0].kind, 'limit');
  assert.equal(textDiff('a\n'.repeat(1600), 'b\n'.repeat(1600))[0].kind, 'limit');
  const head = 'a\n'.repeat(1800);
  const tail = 'z\n'.repeat(1800);
  const changes = textDiff(head + 'old\n' + tail, head + 'new\n' + tail).filter(r => r.kind !== 'same');
  assert.equal(changes.length, 2);
  assert.equal(changes[0].before, 1801);
  assert.equal(changes[1].after, 1801);
});
