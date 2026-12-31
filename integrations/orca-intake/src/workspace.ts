import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

type Kind = 'worktree' | 'folder';
type HostRow = { id: string; path: string; hostId: string | null; kind: Kind };
type Address = { environment: string; worktree: string };
type CliRow = Partial<HostRow> & { address?: Address | null };
type Page = { worktrees: CliRow[]; truncated: boolean; totalCount?: number;
  hostScope?: { omittedHostIds?: string[] } };
export type WorkspaceHost = {
  host: { call: (method: 'workspace.list' | 'workspace.open' | 'editor.open', params: Record<string, string>) => Promise<unknown> };
};
export type WorkspaceOptions = {
  register?: boolean;
  host?: WorkspaceHost;
  /** CLI test seam. Production uses execFile, never a shell. */
  cli?: (args: string[]) => Promise<unknown>;
};
export type Workspace = {
  id: string; path: string; kind: Kind; added: boolean;
  /** Only supplied in CLI mode. Copied from worktree ps, never constructed. */
  selector?: string;
};
const exec = promisify(execFile);
const MAX_BYTES = 8 * 1024 * 1024;
const windows = process.platform === 'win32';
const matchKey = (value: string) => windows ? path.resolve(value).toLowerCase() : path.resolve(value);
const identical = (a: string, b: string) => matchKey(a) === matchKey(b);
const isLocalPath = (name: unknown): name is string => typeof name === 'string' &&
  !/[\x00-\x1f]/.test(name) && (windows ? /^[a-z]:[\\/]/i.test(name) : /^\/(?!\/)/.test(name));
const validId = (id: unknown): id is string => typeof id === 'string' &&
  !!id.trim() && !/[\x00-\x1f]/.test(id);

function validPart(s: string): boolean {
  return s.length > 0 && !/[\x00-\x1f<>:"|?*]|[. ]$/.test(s) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s) && s.toLowerCase() !== '.git';
}

async function approvedRoot(input: string): Promise<string> {
  if (!isLocalPath(input)) throw new Error('工作区须为本机绝对目录。');
  const parts = input.slice(path.parse(input).root.length).replace(/[\\/]+$/, '').split(/[\\/]/);
  if (!parts.every(validPart)) throw new Error('不能使用磁盘根目录、相对路径段或特殊路径。');
  const root = await realpath(input).catch(() => '');
  const state = await lstat(input).catch(() => null);
  if (!root || !state?.isDirectory() || state.isSymbolicLink() ||
      !isLocalPath(root) || (windows && !identical(input, root))) {
    throw new Error('工作区目录不可用或经过链接重定向，请核实实际路径。');
  }
  return root;
}

/** A file may be opened only beneath the selected root, without links or Windows ADS. */
export async function workspaceFile(root: string, relativePath: string) {
  const dir = await approvedRoot(root);
  const parts = typeof relativePath === 'string' ? relativePath.split(/[\\/]/) : [];
  if (!parts.length || !parts.every(validPart)) throw new Error('文件路径必须是本单目录内的安全相对路径。');
  let absolute = dir;
  for (const [index, part] of parts.entries()) {
    absolute = path.join(absolute, part);
    const state = await lstat(absolute).catch(() => null);
    if (!state || state.isSymbolicLink() ||
        !(index === parts.length - 1 ? state.isFile() : state.isDirectory())) {
      throw new Error('目标文件不存在或路径包含链接，请确认后再打开。');
    }
  }
  const actual = await realpath(absolute).catch(() => '');
  if (!actual || !identical(absolute, actual)) throw new Error('文件路径已重定向，请核实后再打开。');
  return { root: dir, relative: parts.join('/'), absolute: actual };
}

function localEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(?:IMEDWAY_|BOS_|GIT_|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$|ORCA_(?!USER_DATA_DIR$))/i.test(k)));
}

async function executable(program: 'git' | 'orca') {
  if (!windows) return program === 'orca' && process.platform === 'linux' ? 'orca-ide' : program;
  const env = process.env;
  // Node workers may expose only upper-case environment keys on Windows.
  const pf=env.ProgramFiles || env.PROGRAMFILES || env.ProgramW6432 || env.PROGRAMW6432 || path.join(path.parse(process.execPath).root, 'Program Files');
  const choices = program === 'orca' ?
    (env.ORCA_CLI_COMMAND ? [env.ORCA_CLI_COMMAND] : [
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
      env.ProgramFiles && path.join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe'),
    ]) : [
      path.join(pf, 'Git', 'cmd', 'git.exe'),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'),
    ];
  for (const item of choices) {
    if (!item || !isLocalPath(item) || path.basename(item).toLowerCase() !== program + '.exe') continue;
    const file = await lstat(item).catch(() => null);
    if (file?.isFile() && !file.isSymbolicLink()) return item;
  }
  throw new Error('未找到可信的本机 ' + program + ' 程序。');
}

export async function callOrca(opts: WorkspaceOptions, args: string[], phase: string): Promise<unknown> {
  const argv = [...args, '--environment', 'local', '--json'];
  let response: unknown;
  try {
    if (opts.cli) response = await opts.cli(argv);
    else {
      const cli = await executable('orca');
      const { stdout } = await exec(cli, argv, {
        cwd: tmpdir(), env: localEnv(), encoding: 'utf8', windowsHide: true,
        timeout: args[0] === 'agent' && args[1] === 'launch' ? 45_000 :
          args[0] === 'repo' || args[0] === 'agent' && args[1] === 'installed' ? 30_000 : 15_000,
        maxBuffer: MAX_BYTES,
      });
      response = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    }
  } catch {
    throw new Error('Orca ' + phase + '未取得可靠回执，请核对本机应用状态。');
  }
  const envelope = response as { ok?: boolean; result?: unknown } | null;
  if (envelope?.ok !== true || !envelope.result || typeof envelope.result !== 'object') {
    throw new Error('Orca ' + phase + '回执不完整，请核对本机工作区。');
  }
  return envelope.result;
}

const multiple = () => new Error('同一路径匹配多个本机工作区，请在 Orca 中核对登记。');
const incomplete = () => new Error('本机工作区清单不完整，无法确认唯一目标。');
const notLocal = () => new Error('工作区归属或路径无法核实，已停止打开。');
function rowAt(row: CliRow, dir: string) {
  return isLocalPath(row?.path) && identical(row.path, dir);
}

async function discoverCli(dir: string, opts: WorkspaceOptions): Promise<Workspace | undefined> {
  const ps = ['worktree', 'ps'];
  let page = await callOrca(opts, ps, '读取工作区') as Page;
  if (page.truncated && Number.isSafeInteger(page.totalCount) && page.totalCount! > 0 && page.totalCount! <= 10000) {
    page = await callOrca(opts, [...ps, '--limit', String(page.totalCount)], '补全工作区') as Page;
  }
  if (page.truncated !== false || !Array.isArray(page.worktrees) ||
      page.hostScope?.omittedHostIds?.includes('local')) throw incomplete();
  const hits = page.worktrees.filter(row => rowAt(row, dir) &&
    (row.hostId === 'local' || row.hostId == null));
  if (hits.length > 1) throw multiple();
  if (!hits.length) return;
  const first = hits[0];
  const selector = first.address?.worktree;
  if (first.address?.environment !== 'local' || !validId(selector) ||
      (first.hostId !== 'local' && !selector.startsWith('folder:'))) throw notLocal();
  const receipt = await callOrca(opts, ['worktree', 'show', '--worktree', selector], '核对工作区') as
    { worktree?: CliRow };
  const row = receipt.worktree;
  if (!row || !rowAt(row, dir) || row.hostId !== first.hostId ||
      row.address?.environment !== 'local' || row.address.worktree !== selector ||
      (first.id && row.id && first.id !== row.id)) throw notLocal();
  const kind = row.kind ?? (selector.startsWith('folder:') ? 'folder' : 'worktree');
  if (kind !== 'folder' && kind !== 'worktree') throw notLocal();
  return { id: validId(row.id) ? row.id : selector, path: dir, kind, selector, added: false };
}

async function discover(dir: string, opts: WorkspaceOptions): Promise<Workspace | undefined> {
  if (!opts.host) return discoverCli(dir, opts);
  const page = await opts.host.host.call('workspace.list', {}).catch(() => null) as
    { workspaces: HostRow[]; truncated: boolean } | null;
  if (!page || page.truncated !== false || !Array.isArray(page.workspaces)) throw incomplete();
  // A project group can have a null host. In that case require a separate local CLI receipt.
  const hits = page.workspaces.filter(row => rowAt(row, dir) &&
    (row.hostId === 'local' || row.hostId == null));
  if (hits.length > 1) throw multiple();
  if (!hits.length) return;
  const row = hits[0];
  if (!validId(row.id) || (row.kind !== 'worktree' && row.kind !== 'folder') ||
      page.workspaces.some(other => other !== row && other?.id === row.id)) throw notLocal();
  if (row.hostId !== 'local') {
    if (row.hostId !== null || row.kind !== 'folder') throw notLocal();
    const checked = await discoverCli(dir, opts);
    if (!checked || checked.kind !== 'folder') throw notLocal();
  }
  return { id: row.id, kind: row.kind, path: dir, added: false };
}

async function isRepo(dir: string): Promise<boolean> {
  const marker = await lstat(path.join(dir, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法核对 Git 目录状态。');
  });
  if (!marker) return false;
  if (marker.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile())) {
    throw new Error('不支持的 Git 元数据路径。');
  }
  return true;
}

export async function locateWorkspace(root: string, options: WorkspaceOptions = {}): Promise<Workspace> {
  const dir = await approvedRoot(root);
  const existing = await discover(dir, options);
  if (existing) return existing;
  if (options.register !== true) throw new Error('本机尚未登记该目录，请选择项目或先登记。');
  const kind = await isRepo(dir) ? 'git' : 'folder';
  if (kind === 'git' && !(await exactGitRoot(dir))) throw new Error('Git 项目根目录未通过核实。');
  await approvedRoot(dir);
  // Never retry an uncertain add. On the next explicit action list the workspaces first.
  await callOrca(options, ['repo', 'add', '--kind', kind, '--path', dir], '登记项目');
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    const found = await discover(dir, options);
    if (found) return { ...found, added: true };
  }
  throw new Error('项目已登记，工作区尚未同步。请稍后核对原登记。');
}

export async function openWorkspaceFile(root: string, relativePath: string, options: WorkspaceOptions = {}) {
  const file = await workspaceFile(root, relativePath);
  const target = await locateWorkspace(file.root, options);
  if (options.host) {
    const opened = await options.host.host.call('workspace.open', { workspaceId: target.id }).catch(() => null) as
      { opened: boolean } | null;
    if (opened?.opened !== true) throw new Error('工作区未确认打开，请从 Orca 项目列表定位。');
    const confirmed = await discover(file.root, options);
    if (confirmed?.id !== target.id) throw notLocal();
    await workspaceFile(file.root, file.relative);
    const shown = await options.host.host.call('editor.open', { workspaceId: target.id, path: file.relative }).catch(() => null) as
      { opened: boolean } | null;
    if (shown?.opened !== true) throw new Error('工作区已打开，文件未能打开，请从文件树选择。');
  } else {
    if (!target.selector) throw notLocal();
    await workspaceFile(file.root, file.relative);
    await callOrca(options, ['file', 'open', '--path', file.relative, '--worktree', target.selector, '--focus'], '打开文件');
  }
  return target;
}

// Plumbing commands read raw bytes. Do not invoke a diff driver, smudge filter, hook or lazy fetch.
async function git(dir: string, args: string[]) {
  const { stdout } = await exec(await executable('git'), [
    '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-C', dir, ...args,
  ], {
    cwd: tmpdir(), env: { ...localEnv(), GIT_TERMINAL_PROMPT: '0' },
    windowsHide: true, encoding: 'buffer', timeout: 10_000, maxBuffer: MAX_BYTES,
  });
  return stdout;
}

async function exactGitRoot(dir: string) {
  const top = await git(dir, ['rev-parse', '--show-toplevel']).catch((err: NodeJS.ErrnoException) => {
    if(err.message.startsWith('未找到可信')) throw err;
    return null;
  });
  const raw = top?.toString('utf8').replace(/[\r\n]+$/, '');
  return isLocalPath(raw) && identical(raw, dir);
}

export type Baseline = {
  mode: 'git' | 'original'; reason: string; tracked: boolean; modified: boolean; staged: boolean;
  headSha256?: string;
};

/**
 * Run on arrival, before editing. If Git cannot prove the baseline, retain the
 * supplied original instead. Any unverified state must not be treated as clean.
 */
export async function inspectGitBaseline(
  root: string, relativePath: string, expectedSha256?: string,
): Promise<Baseline> {
  const file = await workspaceFile(root, relativePath);
  const state: Baseline = { mode: 'original', reason: '非 Git 目录', tracked: false, modified: false, staged: false };
  if (!await isRepo(file.root)) return state;
  try {
    if (!await exactGitRoot(file.root)) return { ...state, reason: '无法核对 Git 仓库根目录' };
    const [indexRaw, headRaw] = await Promise.all([
      git(file.root, ['ls-files', '-z', '--stage', '--', file.relative]),
      git(file.root, ['ls-tree', '-z', 'HEAD', '--', file.relative]).catch(() => null),
    ]);
    const index = indexRaw.toString('utf8').split('\0').filter(Boolean);
    const head = headRaw?.toString('utf8').split('\0').filter(Boolean) ?? [];
    if (!index.length && !head.length) return { ...state, reason: '文件未跟踪' };
    state.tracked = true;
    const indexed = index[0]?.match(/^(100[67][45][45]) ([0-9a-f]{40,64}) 0\t(.+)$/);
    const original = head[0]?.match(/^(100[67][45][45]) blob ([0-9a-f]{40,64})\t(.+)$/);
    if (index.length !== 1 || head.length !== 1 || !indexed || !original ||
        indexed[3] !== file.relative || original[3] !== file.relative) {
      return { ...state, reason: '索引存在新增、删除、冲突或未确认状态', staged: true, modified: true };
    }
    state.staged = indexed[1] !== original[1] || indexed[2] !== original[2];
    const blob = await git(file.root, ['cat-file', 'blob', original[2]]);
    state.headSha256 = createHash('sha256').update(blob).digest('hex');
    const size = (await lstat(file.absolute)).size;
    state.modified = blob.length !== size || !blob.equals(await readFile(file.absolute));
    if (state.staged) return { ...state, reason: '该文件已有暂存修改' };
    if (state.modified) return { ...state, reason: '工作副本与 Git 原始字节不同' };
    if (typeof expectedSha256 !== 'string' || state.headSha256 !== expectedSha256.toLowerCase()) {
      return { ...state, reason: 'Git 基线与本单原版尚未核对一致' };
    }
    return { ...state, mode: 'git', reason: '已跟踪且原版、索引和工作副本字节一致' };
  } catch {
    return { ...state, reason: '无法安全核对 Git 字节，请使用本单原版' };
  }
}
