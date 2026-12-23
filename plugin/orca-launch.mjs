import { execFile } from 'node:child_process';
import { access, constants, lstat, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const LOCAL = 'local';
const AGENT = 'codex';
const LARGE_LIMIT = '10000';
const PS_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 15_000;
const SHOW_TIMEOUT_MS = 15_000;
const ADD_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const ACCEPTED_DELIVERIES = new Set(['journaled', 'handed-to-terminal']);
const SENSITIVE_ENV_PREFIXES = ['ORCA_', 'IMEDWAY_', 'BOS_'];

function makeError(message, { code, uncertain = false } = {}) {
  const error = new Error(message);
  if (code) error.code = code;
  if (uncertain) error.uncertain = true;
  return error;
}

function incompleteLaunchError() {
  return makeError('已尝试启动 Orca 会话，但回执不完整，请先核对工作区与会话，不要重复启动。', {
    code: 'ORCA_LAUNCH_UNKNOWN',
    uncertain: true,
  });
}

function sanitizeEnv(source) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SENSITIVE_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) continue;
    env[key] = value;
  }
  return env;
}

function envValue(env, name, caseInsensitive) {
  if (!caseInsensitive) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

async function isExecutableFile(file, platform) {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    if (platform !== 'win32') await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveOrcaPath(options, platform, pathApi) {
  if (options.orcaPath !== undefined) {
    if (typeof options.orcaPath !== 'string' || !pathApi.isAbsolute(options.orcaPath)
        || !(await isExecutableFile(options.orcaPath, platform))) {
      throw makeError('未找到可用的 Orca CLI 路径。', { code: 'ORCA_NOT_FOUND' });
    }
    return options.orcaPath;
  }
  const env = options.env || process.env;
  const caseInsensitive = platform === 'win32';
  const candidates = [];
  if (platform === 'win32') {
    const localAppData = envValue(env, 'LOCALAPPDATA', true);
    if (localAppData) {
      candidates.push(pathApi.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
    }
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
      const dir = envValue(env, key, true);
      if (dir) candidates.push(pathApi.join(dir, 'Orca', 'resources', 'bin', 'orca.exe'));
    }
    const pathList = envValue(env, 'PATH', true) || '';
    for (const raw of String(pathList).split(';')) {
      const dir = raw.trim().replace(/^"+|"+$/g, '');
      if (!dir || !pathApi.isAbsolute(dir)) continue;
      candidates.push(pathApi.join(dir, 'orca.exe'));
    }
  } else {
    const pathList = envValue(env, 'PATH', caseInsensitive) || '';
    for (const raw of String(pathList).split(':')) {
      const dir = raw.trim();
      if (!dir || !pathApi.isAbsolute(dir)) continue;
      candidates.push(pathApi.join(dir, platform === 'linux' ? 'orca-ide' : 'orca'));
    }
  }
  for (const candidate of new Set(candidates)) {
    if (await isExecutableFile(candidate, platform)) return candidate;
  }
  throw makeError(platform === 'win32' ? '未找到 Orca CLI（orca.exe）。' : '未找到 Orca CLI。', {
    code: 'ORCA_NOT_FOUND',
  });
}

function defaultRunner(execFileImpl = execFile) {
  return (file, args, execOptions) => new Promise((resolvePromise, rejectPromise) => {
    execFileImpl(file, args, execOptions, (error, stdout, stderr) => {
      const textOut = typeof stdout === 'string' ? stdout : '';
      const textErr = typeof stderr === 'string' ? stderr : '';
      if (error) {
        rejectPromise(Object.assign(new Error('Orca CLI 执行失败'), {
          code: error.code,
          killed: Boolean(error.killed),
          signal: error.signal,
          stdout: textOut,
          stderr: textErr,
        }));
        return;
      }
      resolvePromise({ stdout: textOut, stderr: textErr });
    });
  });
}

function normalizeExecFailure(error) {
  const asText = value => (typeof value === 'string' ? value
    : Buffer.isBuffer(value) ? value.toString('utf8') : '');
  return {
    code: error?.code ?? null,
    killed: Boolean(error?.killed),
    signal: error?.signal ?? null,
    stdout: asText(error?.stdout),
    stderr: asText(error?.stderr),
  };
}

async function execOrca(ctx, args, timeoutMs) {
  try {
    const result = await ctx.run(ctx.orcaFile, args, {
      cwd: ctx.cwd,
      env: ctx.env,
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf8',
      windowsHide: true,
    });
    return {
      stdout: typeof result?.stdout === 'string' ? result.stdout : String(result?.stdout ?? ''),
      stderr: typeof result?.stderr === 'string' ? result.stderr : String(result?.stderr ?? ''),
    };
  } catch (error) {
    throw normalizeExecFailure(error);
  }
}

function parseJson(text) {
  const trimmed = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function responseErrorCode(response) {
  const code = response?.error?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(code) ? code : '';
}

function isSpawnFailure(failure) {
  return failure.code === 'ENOENT' || failure.code === 'EACCES' || failure.code === 'EPERM';
}

function discoveryFailure(failure, phase) {
  if (isSpawnFailure(failure)) {
    return makeError(`无法执行 Orca CLI（${phase}）。`, { code: 'ORCA_EXEC_FAILED' });
  }
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return makeError(`Orca ${phase}输出超出限额。`, { code: 'ORCA_OUTPUT_LIMIT' });
  }
  if (failure.killed || failure.signal) {
    return makeError(`Orca ${phase}超时或中断。`, { code: 'ORCA_TIMEOUT' });
  }
  return makeError(`Orca ${phase}执行失败。`, { code: 'ORCA_EXEC_FAILED' });
}

async function callJson(ctx, args, timeoutMs, phase) {
  let output;
  try {
    output = await execOrca(ctx, args, timeoutMs);
  } catch (failure) {
    if (!failure.killed && !failure.signal && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      const parsed = parseJson(failure.stdout);
      if (parsed) return parsed;
    }
    throw discoveryFailure(failure, phase);
  }
  const json = parseJson(output.stdout);
  if (!json) throw makeError(`Orca ${phase}返回了无法解析的结果。`, { code: 'ORCA_BAD_RESPONSE' });
  return json;
}

function pathKey(value, pathApi, platform) {
  let normalized = pathApi.normalize(value);
  const root = pathApi.parse(normalized).root;
  while (normalized.length > root.length && /[\\/]/.test(normalized.at(-1))) {
    normalized = normalized.slice(0, -1);
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function samePath(ctx, left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  if (pathKey(left, ctx.pathApi, ctx.platform) === pathKey(right, ctx.pathApi, ctx.platform)) return true;
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)]);
    return pathKey(realLeft, ctx.pathApi, ctx.platform) === pathKey(realRight, ctx.pathApi, ctx.platform);
  } catch {
    return false;
  }
}

async function fetchPs(ctx, args) {
  const json = await callJson(ctx, args, PS_TIMEOUT_MS, '工作区列表');
  if (json.ok !== true || !Array.isArray(json.result?.worktrees)) {
    const code = responseErrorCode(json);
    throw makeError(`Orca 工作区列表获取失败${code ? `（${code}）` : ''}。`, { code: 'ORCA_PS_FAILED' });
  }
  return json.result;
}

async function fetchList(ctx, args) {
  const json = await callJson(ctx, args, LIST_TIMEOUT_MS, '工作区清单');
  if (json.ok !== true || !Array.isArray(json.result?.worktrees)) {
    const code = responseErrorCode(json);
    throw makeError(`Orca 工作区清单获取失败${code ? `（${code}）` : ''}。`, { code: 'ORCA_LIST_FAILED' });
  }
  return json.result;
}

async function matchPs(ctx, worktrees) {
  const selectors = new Map();
  for (const entry of worktrees) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.hostId !== LOCAL) continue;
    if (!entry.address || entry.address.environment !== LOCAL) continue;
    const selector = entry.address.worktree;
    if (typeof selector !== 'string' || !selector) continue;
    if (selectors.has(selector)) continue;
    if (!(await samePath(ctx, entry.path, ctx.root))) continue;
    selectors.set(selector, entry);
  }
  return [...selectors.keys()];
}

async function matchList(ctx, worktrees) {
  const selectors = new Map();
  for (const entry of worktrees) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.hostId !== LOCAL) continue;
    if (typeof entry.id !== 'string' || !entry.id) continue;
    const selector = `id:${entry.id}`;
    if (selectors.has(selector)) continue;
    if (!(await samePath(ctx, entry.path, ctx.root))) continue;
    selectors.set(selector, entry);
  }
  return [...selectors.keys()];
}

async function verifyWorktree(ctx, worktree) {
  if (!worktree || typeof worktree !== 'object' || worktree.hostId !== LOCAL) {
    throw makeError('Orca 工作区不在本机或回执不完整。', { code: 'ORCA_WORKTREE_UNVERIFIED' });
  }
  const address = worktree.address;
  if (!address || address.environment !== LOCAL
      || typeof address.worktree !== 'string' || !address.worktree) {
    throw makeError('Orca 工作区选择器不完整。', { code: 'ORCA_WORKTREE_UNVERIFIED' });
  }
  if (!(await samePath(ctx, worktree.path, ctx.root))) {
    throw makeError('Orca 工作区路径与目标不一致。', { code: 'ORCA_WORKTREE_MISMATCH' });
  }
  return { selector: address.worktree, path: worktree.path };
}

async function showWorktree(ctx, selector) {
  const json = await callJson(ctx,
    ['worktree', 'show', '--environment', LOCAL, '--worktree', selector, '--json'],
    SHOW_TIMEOUT_MS, '工作区核实');
  if (json.ok !== true) {
    const code = responseErrorCode(json);
    throw makeError(`Orca 工作区核实失败${code ? `（${code}）` : ''}。`, { code: 'ORCA_WORKTREE_UNVERIFIED' });
  }
  return verifyWorktree(ctx, json.result?.worktree);
}

async function showWorktreeByPath(ctx) {
  const json = await callJson(ctx,
    ['worktree', 'show', '--environment', LOCAL, '--worktree', `path:${ctx.root}`, '--json'],
    SHOW_TIMEOUT_MS, '工作区核实');
  if (json.ok === false) {
    const code = responseErrorCode(json);
    if (code === 'selector_not_found') return null;
    throw makeError(`Orca 工作区查询失败${code ? `（${code}）` : ''}。`, { code: 'ORCA_WORKTREE_UNVERIFIED' });
  }
  if (json.ok !== true) {
    throw makeError('Orca 工作区查询返回不完整。', { code: 'ORCA_WORKTREE_UNVERIFIED' });
  }
  return verifyWorktree(ctx, json.result?.worktree);
}

function conflictError() {
  return makeError('匹配到多个 Orca 工作区，请在 Orca 中确认后再发送。', { code: 'ORCA_WORKTREE_CONFLICT' });
}

async function findRegisteredWorktree(ctx) {
  const psBaseArgs = ['worktree', 'ps', '--environment', LOCAL, '--json'];
  let page = await fetchPs(ctx, psBaseArgs);
  if (page.truncated === true) {
    page = await fetchPs(ctx, [...psBaseArgs, '--limit', LARGE_LIMIT]);
    if (page.truncated === true) throw incompleteListError();
  }
  const matches = await matchPs(ctx, page.worktrees);
  if (matches.length > 1) throw conflictError();
  if (matches.length === 1) return showWorktree(ctx, matches[0]);

  const listBaseArgs = ['worktree', 'list', '--environment', LOCAL, '--json'];
  let listPage = await fetchList(ctx, listBaseArgs);
  if (listPage.truncated === true) {
    listPage = await fetchList(ctx, [...listBaseArgs, '--limit', LARGE_LIMIT]);
    if (listPage.truncated === true) throw incompleteListError();
  }
  const listMatches = await matchList(ctx, listPage.worktrees);
  if (listMatches.length > 1) throw conflictError();
  if (listMatches.length === 1) return showWorktree(ctx, listMatches[0]);

  return showWorktreeByPath(ctx);
}

function incompleteListError() {
  return makeError('Orca 工作区清单不完整，无法确认路径唯一，已停止发送。', { code: 'ORCA_LIST_INCOMPLETE' });
}

async function detectRepoKind(ctx) {
  try {
    await lstat(ctx.pathApi.join(ctx.root, '.git'));
    return 'git';
  } catch (error) {
    if (error.code !== 'ENOENT') throw makeError('无法确认项目的 Git 状态，请检查目录权限。', { code: 'ORCA_ROOT_UNAVAILABLE' });
    return 'folder';
  }
}

async function addRepo(ctx) {
  const kind = await detectRepoKind(ctx);
  const args = ['repo', 'add', '--kind', kind, '--environment', LOCAL, '--path', ctx.root, '--json'];
  let output = null;
  let json = null;
  try {
    output = await execOrca(ctx, args, ADD_TIMEOUT_MS);
  } catch (failure) {
    if (!failure.killed && !failure.signal && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      const parsed = parseJson(failure.stdout);
      if (parsed && parsed.ok === false) json = parsed;
    }
    if (!json) throw discoveryFailure(failure, '项目登记');
  }
  if (!json) {
    json = parseJson(output?.stdout);
    if (!json) throw makeError('Orca 项目登记返回无法解析。', { code: 'ORCA_REPO_ADD_FAILED' });
  }
  if (json.ok === true) return;
  const code = responseErrorCode(json);
  if (/exist|conflict|duplicate|already|registered/i.test(code)) {
    throw makeError(`Orca 项目登记冲突${code ? `（${code}）` : ''}：请在 Orca 中核对该路径的现有登记。`, {
      code: 'ORCA_REPO_CONFLICT',
    });
  }
  throw makeError(`Orca 项目登记失败${code ? `（${code}）` : ''}。`, { code: 'ORCA_REPO_ADD_FAILED' });
}

function launchRefusalError(json) {
  const code = responseErrorCode(json);
  const uncertain = /unknown|unconfirmed|uncertain|timeout/i.test(code);
  return makeError(
    `Orca 启动未成功${code ? `（${code}）` : ''}${uncertain ? '，请先核对工作区与会话，不要重复启动' : ''}。`,
    { code: uncertain ? 'ORCA_LAUNCH_UNKNOWN' : 'ORCA_LAUNCH_FAILED', uncertain },
  );
}

async function launchAgent(ctx, selector, prompt, added) {
  const args = ['agent', 'launch', '--environment', LOCAL, '--agent', AGENT,
    '--worktree', selector, '--prompt', prompt, '--json'];
  let output;
  try {
    output = await execOrca(ctx, args, LAUNCH_TIMEOUT_MS);
  } catch (failure) {
    if (isSpawnFailure(failure)) {
      throw makeError('无法执行 Orca CLI（启动会话）。', { code: 'ORCA_EXEC_FAILED' });
    }
    if (!failure.killed && !failure.signal && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      const json = parseJson(failure.stdout);
      if (json && json.ok === false) throw launchRefusalError(json);
    }
    throw makeError('已尝试启动 Orca 会话，但结果不明确，请先核对工作区与会话，不要重复启动。', {
      code: 'ORCA_LAUNCH_UNKNOWN',
      uncertain: true,
    });
  }
  const json = parseJson(output.stdout);
  if (!json) throw incompleteLaunchError();
  if (json.ok !== true) {
    if (json.ok === false) throw launchRefusalError(json);
    throw incompleteLaunchError();
  }
  const result = json.result;
  if (!result || typeof result !== 'object') throw incompleteLaunchError();
  const wrapped = result.launch && typeof result.launch === 'object' ? result.launch : null;
  const delivery = wrapped?.prompt?.outcome ?? result.prompt?.outcome;
  const outcome = wrapped?.outcome ?? result.outcome;
  if (!ACCEPTED_DELIVERIES.has(delivery)) throw incompleteLaunchError();
  if (!outcome || typeof outcome !== 'object') throw incompleteLaunchError();
  let sessionId = '';
  if (outcome.kind === 'structured') {
    if (typeof outcome.sessionId === 'string') sessionId = outcome.sessionId;
  } else if (outcome.kind === 'terminal') {
    if (typeof outcome.handle === 'string') sessionId = outcome.handle;
  }
  if (!sessionId) throw incompleteLaunchError();
  return { session_id: sessionId, worktree: selector, mode: outcome.kind, delivery, added };
}

export async function launchOrca({ root, prompt } = {}, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeError('提示词不能为空。', { code: 'EINVAL' });
  }
  if (prompt.includes('\0')) {
    throw makeError('提示词包含不允许的空字符。', { code: 'EINVAL' });
  }
  if (typeof root !== 'string' || !root || !pathApi.isAbsolute(root)) {
    throw makeError('项目路径必须为绝对路径。', { code: 'EINVAL' });
  }
  let rootInfo;
  try {
    rootInfo = await stat(root);
  } catch (error) {
    if (error?.code === 'ENOENT') throw makeError('项目目录不存在。', { code: 'ENOENT' });
    throw makeError('无法访问项目目录。', { code: 'ORCA_ROOT_UNAVAILABLE' });
  }
  if (!rootInfo.isDirectory()) {
    throw makeError('项目路径不是目录。', { code: 'ENOTDIR' });
  }
  let canonicalRoot;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    canonicalRoot = pathApi.normalize(root);
  }
  const rawEnv = options.env || process.env;
  const orcaFile = await resolveOrcaPath({ orcaPath: options.orcaPath, env: rawEnv }, platform, pathApi);
  const run = options.run || defaultRunner(options.execFile || execFile);
  const ctx = {
    platform,
    pathApi,
    root: canonicalRoot,
    env: sanitizeEnv(rawEnv),
    cwd: options.cwd || tmpdir(),
    orcaFile,
    run,
  };
  let added = false;
  let target = await findRegisteredWorktree(ctx);
  if (!target) {
    await addRepo(ctx);
    added = true;
    target = await findRegisteredWorktree(ctx);
    if (!target) {
      throw makeError('已将项目登记到 Orca，但未找到对应工作区，请稍后在 Orca 中核对。', {
        code: 'ORCA_WORKTREE_NOT_FOUND',
      });
    }
  }
  return launchAgent(ctx, target.selector, prompt, added);
}
