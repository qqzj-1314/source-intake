import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  locateWorkspace, openWorkspaceFile, workspaceFile, inspectGitBaseline,
  type WorkspaceHost,
} from '../src/workspace.ts';

const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const ok = (result: unknown) => ({ ok: true, result });
const relative = '前端/明细 表.js';
const base = 'let body = "示例";\n';

async function fixture(t: TestContext) {
  const temp = await realpath(tmpdir());
  const folder = await mkdtemp(path.join(temp, 'orca-workspace-fixture-'));
  t.after(async () => {
    assert.equal(path.dirname(folder), temp);
    assert.ok(path.basename(folder).startsWith('orca-workspace-fixture-'));
    await rm(folder, { recursive: true, force: true });
  });
  const a = path.join(folder, '甲院', '同一标题');
  const b = path.join(folder, '乙院', '同一标题');
  for (const dir of [a, b]) {
    await mkdir(path.join(dir, '前端'), { recursive: true });
    await writeFile(path.join(dir, relative), base);
  }
  return { a, b, folder };
}

type Row = { id: string; kind: 'folder' | 'worktree'; path: string; hostId: string | null };
const row = (p: string, id = 'host-id', hostId: string | null = 'local'): Row =>
  ({ id, kind: 'folder', path: p, hostId });

function worker(rows: () => Row[], opts: { truncated?: boolean; failAt?: string } = {}) {
  const calls: [string, Record<string, string>][] = [];
  const host: WorkspaceHost = { host: { async call(method, params) {
    calls.push([method, params]);
    if (method === 'workspace.list') return { workspaces: rows(), truncated: opts.truncated ?? false };
    assert.ok(['editor.open', 'workspace.open'].includes(method));
    return { opened: method !== opts.failAt };
  } } };
  return { host, calls };
}

const cliRow = (dir: string, selector = 'folder:42') => ({
  ...row(dir, '42'), address: { environment: 'local', worktree: selector },
});

test('A02 opens only the exact local directory, independently of duplicate titles, remote and parent entries', async t => {
  const { a, b, folder } = await fixture(t);
  const { host, calls } = worker(() => [row(a, 'remote', 'ssh:other'), row(b, 'another'), row(folder, 'parent'), row(a)]);
  const hit = await openWorkspaceFile(a, relative.replace('/', '\\'), { host, register: true });
  assert.deepEqual(hit, { id: 'host-id', kind: 'folder', path: a, added: false });
  assert.deepEqual(calls, [
    ['workspace.list', {}],
    ['workspace.open', { workspaceId: 'host-id' }],
    ['workspace.list', {}],
    ['editor.open', { workspaceId: 'host-id', path: relative }],
  ]);
});

test('A02 no fallback by project title, same prefix or remote host', async t => {
  const { a, b } = await fixture(t);
  const { host, calls } = worker(() => [row(a, 'remote', 'runtime:abc'), row(b, 'other'), row(a + '2', 'prefix')]);
  await assert.rejects(openWorkspaceFile(a, relative, { host }), /尚未登记/);
  assert.equal(calls.length, 1);
});

test('A02 fail closed for duplicate local matches, duplicate IDs and missing controls', async t => {
  const { a, b } = await fixture(t);
  for (const rows of [[row(a), row(a, 'another')], [row(a), row(b)], [row(a, '')]]) {
    const { host, calls } = worker(() => rows);
    await assert.rejects(openWorkspaceFile(a, relative, { host }), /多个|归属/);
    assert.equal(calls.length, 1);
  }
  const { host, calls } = worker(() => [row(a)], { truncated: true });
  await assert.rejects(openWorkspaceFile(a, relative, { host, register: true }), /清单不完整/);
  assert.equal(calls.length, 1);
});

test('A02 explicit local registration only, re-list after add and reuse on the next request', async t => {
  const { a } = await fixture(t);
  const current: Row[] = [];
  const { host } = worker(() => current);
  const commands: string[][] = [];
  async function cli(args: string[]) {
    commands.push(args);
    current.push(row(a));
    return ok({ registered: true });
  }
  assert.equal((await locateWorkspace(a, { host, register: true, cli })).added, true);
  assert.equal((await locateWorkspace(a, { host, register: true, cli })).added, false);
  assert.deepEqual(commands, [['repo', 'add', '--kind', 'folder', '--path', a, '--environment', 'local', '--json']]);
});

test('A02 refused or unknown registration does not retry and does not expose CLI secrets', async t => {
  const { a } = await fixture(t);
  for (const reply of [new Error('gateway-secret'), { ok: false, error: 'secret' }, { ok: true }]) {
    let added = 0;
    const { host, calls } = worker(() => []);
    const cli = async () => { added++; if (reply instanceof Error) throw reply; return reply; };
    await assert.rejects(openWorkspaceFile(a, relative, { host, register: true, cli }), e =>
      e instanceof Error && e.message.includes('登记') && !e.message.includes('secret'));
    assert.equal(added, 1);
    assert.equal(calls.length, 1);
  }
});

test('A02 CLI uses returned address, repeats only truncated read and checks show receipt', async t => {
  const { a } = await fixture(t);
  const item = cliRow(a);
  const commands: string[][] = [];
  async function cli(args: string[]) {
    commands.push(args);
    if (commands.length === 1) return ok({ worktrees: [item], truncated: true, totalCount: 50 });
    if (commands.length === 2) return ok({ worktrees: [item], truncated: false });
    if (commands.length === 3) return ok({ worktree: item });
    return ok({ opened: true });
  }
  const out = await openWorkspaceFile(a, relative, { cli });
  assert.equal(out.selector, 'folder:42');
  const suffix = ['--environment', 'local', '--json'];
  assert.deepEqual(commands, [
    ['worktree', 'ps', ...suffix], ['worktree', 'ps', '--limit', '50', ...suffix],
    ['worktree', 'show', '--worktree', 'folder:42', ...suffix],
    ['file', 'open', '--path', relative, '--worktree', 'folder:42', '--focus', ...suffix],
  ]);
});

test('A02 CLI rejects truncation, omitted local scope, missing address, remote address and changed show path', async t => {
  const { a, b } = await fixture(t);
  for (const info of [
    { worktrees: [cliRow(a)], truncated: true },
    { worktrees: [cliRow(a)], hostScope: { omittedHostIds: ['local'] } },
    { worktrees: [{ ...cliRow(a), address: null }] },
    { worktrees: [{ ...cliRow(a), address: { ...cliRow(a).address, environment: 'remote' } }] },
    { worktrees: [cliRow(a)] },
  ]) {
    const cli = async (args: string[]) => {
      assert.equal(args[0], 'worktree');
      if (args[1] === 'show') return ok({ worktree: cliRow(b) });
      return ok({ truncated: false, ...info });
    };
    await assert.rejects(openWorkspaceFile(a, relative, { cli, register: true }), /不完整|核实/);
  }
});

test('A02 local project group with missing host ID needs a corroborating local folder address', async t => {
  const { a } = await fixture(t);
  const { host } = worker(() => [row(a, 'project-group', null)]);
  const cli = async (args: string[]) => args[1] === 'show' ? ok({ worktree: cliRow(a) }) :
    ok({ worktrees: [cliRow(a)], truncated: false });
  assert.equal((await locateWorkspace(a, { host, cli })).id, 'project-group');
  await assert.rejects(locateWorkspace(a, { host, cli: async () => ok({ worktrees: [], truncated: false }) }), /归属/);
});

test('A02 changed target after workspace.open or rejected host receipt never reports file success', async t => {
  const { a, b } = await fixture(t);
  let requests = 0;
  const { host, calls } = worker(() => [row(requests++ ? b : a)]);
  await assert.rejects(openWorkspaceFile(a, relative, { host }), /归属/);
  assert.ok(!calls.some(([method]) => method === 'editor.open'));
  for (const failAt of ['workspace.open', 'editor.open']) {
    const env = worker(() => [row(a)], { failAt });
    await assert.rejects(openWorkspaceFile(a, relative, env), /未确认|未能打开/);
    assert.equal(env.calls.at(-1)?.[0], failAt);
  }
});

test('A02 reject unsafe file paths before any host action, including junction escapes', async t => {
  const { a, b } = await fixture(t);
  const { host, calls } = worker(() => [row(a)]);
  const junction = path.join(a, 'redirect');
  await symlink(b, junction, process.platform === 'win32' ? 'junction' : 'dir');
  for (const bad of ['/abs', '..\\test', 'a/../b', 'C:foo', 'a:b', 'con.js', 'a./b', 'a/.git/config',
    'redirect/' + relative, 'missing', '.', '', '\\\\server\\share\\x', '前端', path.join(b, relative)]) {
    await assert.rejects(openWorkspaceFile(a, bad, { host }));
  }
  await assert.rejects(workspaceFile(junction, relative), /链接/);
  await assert.rejects(workspaceFile('relative', relative), /绝对/);
  assert.equal(calls.length, 0);
});

/** Create a disposable Git fixture. The application's code has no write command.
 * The fixture does not read or inherit Git config, hooks or signing settings. */
async function gitFixture(t: TestContext) {
  const { a, b, folder } = await fixture(t);
  const nocfg = path.join(folder, 'no-config');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  function git(...args: string[]) {
    return execFileSync('git', [
      '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + nocfg,
      '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture',
      ...args,
    ], { cwd: a, windowsHide: true, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nocfg } });
  }
  git('init', '--quiet', '--template=');
  git('add', '--', relative);
  git('commit', '--quiet', '-m', 'fixture');
  const file = path.join(a, relative);
  const index = path.join(a, '.git', 'index');
  const summary = async () => ({
    head: git('rev-parse', 'HEAD').toString().trim(), index: digest(await readFile(index)),
    body: digest(await readFile(file)),
  });
  return { a, b, file, git, summary };
}

test('A02 register only a verified Git root as git, preserving HEAD, index and working file', async t => {
  const { a, summary } = await gitFixture(t);
  const before = await summary();
  const rows: Row[] = [];
  const { host } = worker(() => rows);
  const commands: string[][] = [];
  const target = await openWorkspaceFile(a, relative, { host, register: true, cli: async args => {
    commands.push(args);
    rows.push({ ...row(a), kind: 'worktree' });
    return ok({});
  } });
  assert.equal(target.kind, 'worktree');
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(0, 6), ['repo', 'add', '--kind', 'git', '--path', a]);
  assert.deepEqual(await summary(), before);
});

test('A04 verify committed bytes and choose original for files with no proof or existing edits', async t => {
  const { a, b, file, git, summary } = await gitFixture(t);
  const before = await summary();
  const initial = await inspectGitBaseline(a, relative, digest(base));
  assert.equal(initial.mode, 'git', initial.reason);
  assert.equal(initial.headSha256, digest(base));
  assert.equal(initial.modified, false);
  assert.equal(initial.staged, false);
  assert.equal((await inspectGitBaseline(a, relative)).mode, 'original');
  assert.equal((await inspectGitBaseline(a, relative, digest('wrong'))).mode, 'original');
  assert.equal((await inspectGitBaseline(b, relative, digest(base))).mode, 'original');
  await writeFile(path.join(a, 'new.js'), base);
  const untracked = await inspectGitBaseline(a, 'new.js', digest(base));
  assert.equal(untracked.mode, 'original');
  assert.equal(untracked.tracked, false);
  assert.deepEqual(await summary(), before);
  await writeFile(file, base.replace('\n', '\r\n'));
  const dirtyBefore = await summary();
  const dirty = await inspectGitBaseline(a, relative, digest(base));
  assert.equal(dirty.mode, 'original');
  assert.equal(dirty.modified, true);
  assert.equal(dirty.staged, false);
  assert.deepEqual(await summary(), dirtyBefore);
  git('add', '--', relative);
  await writeFile(file, base);
  const stagedBefore = await summary();
  const staged = await inspectGitBaseline(a, relative, digest(base));
  assert.equal(staged.mode, 'original');
  assert.equal(staged.staged, true);
  assert.deepEqual(await summary(), stagedBefore);
});
