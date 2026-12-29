// Trusted Worker only. The UI never supplies the Python executable or script path.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';

const run = promisify(execFile);
const isolated = ['-I', '-S', '-B', '-X', 'utf8'];
const tempPrefix = 'orca-intake-';

export interface EngineRequest {
  root: string;
  sources: readonly unknown[];
  profile?: string;
  project_name?: string;
  requirement?: unknown;
  routes?: unknown;
  cls_layout?: string;
  work_package?: { enabled?: boolean; name?: string; token?: string };
}

export interface EngineItem {
  index: number;
  status: string;
  role: string;
  destination: string | null;
  target_path: string | null;
  source_path: string | null;
  source_name: string;
  original_sha256: string | null;
  imported_sha256: string | null;
  target_sha256: string | null;
  notes: string[];
  size: number;
  encoding: string | null;
  final_status?: string;
  plan_status?: string;
  [key: string]: unknown;
}

export interface EnginePlan {
  ok: true;
  command: 'plan';
  root: string;
  version: string;
  items: EngineItem[];
  summary: Record<string, number>;
  warnings: string[];
  work_package: { enabled: boolean; name?: string; exists?: boolean };
  [key: string]: unknown;
}

export interface EngineResult {
  ok: true;
  command: 'apply';
  root: string;
  version: string;
  status: 'completed' | 'no-write';
  items: EngineItem[];
  summary: Record<string, number>;
  batch_id: string | null;
  batch_dir: string | null;
  [key: string]: unknown;
}

export class EngineError extends Error {
  readonly type: string;
  readonly exitCode: number | null;
  readonly payload: Record<string, unknown> | null;

  constructor(type: string, message: string, exitCode: number | null = null,
    payload: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'EngineError';
    this.type = type;
    this.exitCode = exitCode;
    this.payload = payload;
  }
}

async function scratch<T>(parent: string, fn: (dir: string) => Promise<T>) {
  const base = await realpath(parent);
  const dir = await mkdtemp(join(base, tempPrefix));
  try {
    return await fn(dir);
  } finally {
    // Never follow a swapped directory or recursively remove the caller's directory.
    const actual = await realpath(dir);
    if (actual !== dir || dirname(actual) !== base || !basename(actual).startsWith(tempPrefix)
      || (await lstat(dir)).isSymbolicLink()) {
      throw new EngineError('TempPathError', '临时目录发生变化，已停止清理。');
    }
    await rm(actual, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function pythonRuntime(directory: string, configured?: string) {
  const candidates = configured ? [configured]
    : process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const file of candidates) {
    const launch = /^py(?:\.exe)?$/i.test(basename(file)) ? ['-3'] : [];
    try {
      const { stdout } = await run(file, [...launch, ...isolated, '-c',
        'import sys, json; print(json.dumps([sys.executable, *sys.version_info[:3]]))'],
      { windowsHide: true, shell: false, cwd: directory, timeout: 10_000, encoding: 'utf8' });
      const [path, major, minor, patch] = JSON.parse(stdout);
      if (isAbsolute(path) && major === 3 && minor >= 10) {
        return { path, version: [major, minor, patch].join('.') };
      }
    } catch { /* Continue only through the fixed runtime list. */ }
  }
  throw new EngineError('PythonMissing', '找不到可用的 Python 3.10 或更高版本，请安装后重新自检。');
}

async function execute(python: string, script: string, mode: 'plan' | 'apply',
  manifest: string, expected?: string) {
  const args = [...isolated, script, mode, '--manifest', manifest];
  if (mode === 'apply') {
    if (!expected) throw new EngineError('PlanMismatchError', '请先预览导入计划。');
    args.push('--conflict', 'skip', '--expected-plan', expected);
  }
  let stdout = '';
  let code = 0;
  try {
    ({ stdout } = await run(python, args, {
      shell: false, windowsHide: true, cwd: dirname(script), encoding: 'utf8',
      timeout: mode === 'plan' ? 60_000 : 120_000, maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (e) {
    const error = e as { killed?: boolean; signal?: string; stdout?: string; code?: string | number };
    if (error.killed || error.signal) {
      throw new EngineError('EngineTimeoutError', '导入内核已中断。请先核对批次记录和文件，再决定是否继续。');
    }
    if (typeof error.code !== 'number') {
      throw new EngineError('EngineProcessError', '无法运行导入内核，请核对运行时和批次状态。');
    }
    stdout = error.stdout ?? '';
    code = error.code;
  }
  let result;
  try { result = JSON.parse(stdout); } catch { /* Never forward untrusted stdout/stderr. */ }
  if (!result || typeof result !== 'object' || result.command !== mode) {
    throw new EngineError('EngineOutputError', '导入内核未返回可核验的结果，请检查本地运行时和批次记录。', code);
  }
  if (code !== 0 || result.ok !== true) {
    const blocked = result.status === 'blocked';
    const mismatch = result.error?.type === 'PlanMismatchError';
    const title = blocked ? '来源不完整或文件冲突，未写入任何文件。'
      : mismatch ? '预览后文件或目标已变化，请重新核对。'
      : mode === 'plan' ? '无法生成计划，请核对来源和目标。' : '应用失败，请先核对批次记录。';
    throw new EngineError(result.error?.type ?? (blocked ? 'BlockedError' : 'EngineError'), title, code, result);
  }
  if (!Array.isArray(result.items) || !isAbsolute(result.root || '') ||
      (mode === 'apply' && !['completed', 'no-write'].includes(result.status))) {
    throw new EngineError('EngineOutputError', '导入内核返回了不完整的批次记录。', code);
  }
  return result;
}

function snapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function snapshotRequest(input: EngineRequest) {
  if (!input || !isAbsolute(input.root || '') || !Array.isArray(input.sources))
    throw new EngineError('ValidationError', '请选择绝对路径的工作区和来源。');
  const request = snapshot(input);
  for (const entry of request.sources) {
    if (entry && typeof entry === 'object' && 'path' in entry &&
        (typeof entry.path !== 'string' || !isAbsolute(entry.path))) {
      throw new EngineError('ValidationError', '文件来源必须使用绝对路径。');
    }
  }
  return request;
}

export function createEngine({ script, python }: { script: string; python?: string }) {
  if (!isAbsolute(script)) throw new EngineError('EnginePathError', '请指定打包后的导入脚本绝对路径。');
  let cached: Promise<Awaited<ReturnType<typeof pythonRuntime>>> | undefined;
  function runtime() {
    return cached ??= pythonRuntime(dirname(script), python).catch(error => {
      cached = undefined;
      throw error;
    });
  }

  async function call(request: EngineRequest, expected?: EnginePlan) {
    const interpreter = await runtime();
    return scratch(tmpdir(), async dir => {
      const manifest = join(dir, 'request.json');
      await writeFile(manifest, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
      const plan = await execute(interpreter.path, script, 'plan', manifest);
      if (!expected) return plan;
      // Also compare request metadata and paths that older CLI versions do not bind.
      // The CLI rechecks the expected plan immediately before writing the targets.
      if (!isDeepStrictEqual(plan, expected)) {
        throw new EngineError('PlanMismatchError', '预览后来源、目标或需求已变化，请重新核对。');
      }
      const planFile = join(dir, 'expected.json');
      await writeFile(planFile, JSON.stringify(expected), { flag: 'wx', mode: 0o600 });
      return execute(interpreter.path, script, 'apply', manifest, planFile);
    });
  }

  async function plan(input: EngineRequest): Promise<EnginePlan> {
    return call(snapshotRequest(input));
  }

  async function apply(input: EngineRequest, preview: EnginePlan): Promise<EngineResult> {
    if (preview?.ok !== true || preview.command !== 'plan' || !Array.isArray(preview.items)) {
      throw new EngineError('PlanMismatchError', '请使用本次导入的完整预览。');
    }
    const expected = snapshot(preview);
    const request = snapshotRequest(input);
    const pkg = request.work_package;
    if (pkg && !pkg.name && !pkg.token && expected.work_package?.enabled) {
      pkg.name = expected.work_package.name;
    }
    return call(request, expected);
  }

  async function selfTest(privateRoot: string): Promise<{ ok: boolean; detail: string }> {
    try {
      if (!isAbsolute(privateRoot)) throw new EngineError('EnginePathError', '请选择本机自检目录。');
      const interpreter = await runtime();
      await mkdir(privateRoot, { recursive: true });
      return await scratch(privateRoot, async dir => {
        const source = join(dir, 'demo.js');
        const sample = Buffer.from('// 样例\r\nconst demo = 1;\r\n', 'utf8');
        await writeFile(source, sample, { flag: 'wx' });
        const request = { root: join(dir, 'workspace'), profile: 'hisui', sources: [{ path: source }] };
        const preview = await plan(request);
        const item = preview.items[0];
        const target = join(request.root, 'frontend', 'scripts', 'dhcnewpro', 'dhcemc', 'demo.js');
        if (item?.status !== 'ready' || item.target_path !== target) throw new Error('plan');
        const result = await apply(request, preview);
        if (result.status !== 'completed' || !result.batch_id || !result.batch_dir ||
            result.batch_dir !== join(request.root, '.source-intake', 'batches', result.batch_id)) {
          throw new Error('batch');
        }
        const batch = result.batch_dir;
        const manifest = JSON.parse(await readFile(join(batch, 'manifest.json'), 'utf8'));
        const original = resolve(batch, manifest.items[0].source.snapshot);
        if (manifest.status !== 'completed' || manifest.batch_id !== result.batch_id ||
            dirname(original) !== join(batch, 'originals') ||
            !(await readFile(original)).equals(sample) || !(await readFile(target)).equals(sample) ||
            item.original_sha256 !== createHash('sha256').update(sample).digest('hex')) {
          throw new Error('original');
        }
        const beforeEdit = await plan(request);
        const edit = '// 已有本地修改\n';
        await writeFile(target, edit);
        let refused = false;
        try { await apply(request, beforeEdit); } catch (error) {
          if (error instanceof EngineError && error.type === 'PlanMismatchError') refused = true;
          else throw error;
        }
        if (!refused) throw new Error('stale');
        const changed = await plan(request);
        if (changed.items[0].status !== 'exists') throw new Error('changed');
        const skipped = await apply(request, changed);
        if (skipped.status !== 'completed' || await readFile(target, 'utf8') !== edit ||
            !(await readFile(original)).equals(sample)) throw new Error('overwrite');
        return {
          ok: true,
          detail: `Python ${interpreter.version} · 导入引擎 ${preview.version} · 计划、导入、原版和冲突保护通过`,
        };
      });
    } catch (error) {
      return { ok: false, detail: error instanceof EngineError ? error.message : '导入或原版自检未通过，请检查本机运行包和目录权限。' };
    }
  }

  return { plan, apply, selfTest };
}

export interface DiffLine {
  kind: 'same' | 'add' | 'remove' | 'limit';
  before: number | null;
  after: number | null;
  text: string;
}

const MAX_CHARS = 1024 * 1024;
const MAX_LINES = 4000;
const MAX_CELLS = 2_000_000;
function limitNotice(): DiffLine[] {
  return [{ kind: 'limit', before: null, after: null, text: '文件或改动过大，请在本机编辑器中只读对比。' }];
}

function lines(value: string): string[] | null {
  const result: string[] = [];
  // Keep line separators for comparison. A removed trailing newline is a real change.
  for (const m of value.matchAll(/[^\r\n]+(?:\r\n?|\n|$)|\r\n?|\n/g)) {
    if (result.length >= MAX_LINES) return null;
    result.push(m[0]);
  }
  return result;
}

/** Compare the supplied baseline and candidate, independent of Git staging or HEAD. */
export function textDiff(before: string, after: string): DiffLine[] {
  if (before.length > MAX_CHARS || after.length > MAX_CHARS) return limitNotice();
  const a = lines(before);
  const b = lines(after);
  if (!a || !b) return limitNotice();
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < Math.min(endA, endB) && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  // Restrict quadratic work to the changed window. Reject oversized comparisons
  // rather than truncating the result and silently hiding a modification.
  const stride = endB - start + 1;
  const cells = (endA - start + 1) * stride;
  if (cells > MAX_CELLS) return limitNotice();
  const lengths = new Uint16Array(cells);
  for (let i = endA - 1; i >= start; i--) {
    for (let j = endB - 1; j >= start; j--) {
      const k = (i - start) * stride + (j - start);
      lengths[k] = a[i] === b[j] ? lengths[k + stride + 1] + 1
        : Math.max(lengths[k + stride], lengths[k + 1]);
    }
  }
  const rows: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const k = (i - start) * stride + (j - start);
    const kind = i < start || (i >= endA && j >= endB) ||
      (i < endA && j < endB && a[i] === b[j]) ? 'same'
      : i < endA && (j >= endB || lengths[k + stride] >= lengths[k + 1]) ? 'remove' : 'add';
    const line = kind === 'add' ? b[j] : a[i];
    const plain = line.replace(/(?:\r\n?|\n)$/, '');
    // Make otherwise invisible line-ending-only changes legible.
    const opposite = kind === 'add' ? a[i - 1] : b[j];
    const endingOnly = kind !== 'same' && opposite != null && opposite !== line &&
      opposite.replace(/(?:\r\n?|\n)$/, '') === plain;
    const eol = line.endsWith('\r\n') ? 'CRLF' : line.endsWith('\n') ? 'LF'
      : line.endsWith('\r') ? 'CR' : '无换行';
    rows.push({ kind, before: kind === 'add' ? null : ++i, after: kind === 'remove' ? null : ++j,
      text: endingOnly ? plain + '  〔' + eol + '〕' : plain });
  }
  return rows;
}
