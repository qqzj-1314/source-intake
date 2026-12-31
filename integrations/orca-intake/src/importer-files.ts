import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureDirectory } from './local.ts';
import { decodeFullSource, sourceName } from './locator-source.ts';
import type { RawSource, StageFile } from './prepare-types';

export const MAX_BATCH = 16 * 1024 * 1024;
export const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const unsafe = () => Error('目录或文件包含链接、重定向或异常内容，请先人工核对。');
const identity = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/');
const stamp = (s: BigIntStats) => identity(s) + '/' + s.mtimeNs + '/' + s.size;
const native = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
export const batchId = /^\d{8}-\d{6}-[a-f0-9]{6}$/;
export const batchBase = (root: string) => path.join(root, '.source-intake', 'batches');
export const slot = (index: number) => String(index + 1).padStart(4, '0') + '.bin';
export const snapshot = (index: number) => 'originals/' + slot(index).slice(0, 4) + '_' + slot(index);
export function stageDir(home: string, operation: string) {
  if (typeof operation !== 'string' || !/^[0-9a-f]{64}$/.test(operation)) throw Error('导入操作编号无效。');
  return path.join(home, 'imports', operation);
}

export async function directory(folder: string, optional = false) {
  let current = path.parse(folder).root;
  if (!current || current === folder || path.resolve(folder) !== folder || /[\x00-\x1f]/u.test(folder) ||
      (process.platform === 'win32' && (!/^[a-z]:\\/i.test(folder) || /[:/]/.test(folder.slice(2))))) throw unsafe();
  let id = '';
  for (const part of folder.slice(current.length).split(path.sep)) {
    if (!part || /[. ]$/.test(part)) throw unsafe();
    current = path.join(current, part);
    const stat = await lstat(current, { bigint: true }).catch(e => {
      if (optional && missing(e)) return undefined;
      throw unsafe();
    });
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafe();
    id = identity(stat);
  }
  if (native(await realpath(folder)) !== native(folder)) throw unsafe();
  return id;
}

export async function rootIdentity(home: string, root: string) {
  const inside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!path.isAbsolute(home) || inside(root, home) || inside(path.join(home, 'imports'), root)) {
    throw Error('工作区不能与导入暂存目录或私有资料目录重叠。');
  }
  const id = await directory(root);
  if (!id) throw unsafe();
  await directory(batchBase(root), true);
  return id;
}

async function regular(file: string, optional = false) {
  if (!await directory(path.dirname(file), optional)) return;
  const stat = await lstat(file, { bigint: true }).catch(e => {
    if (optional && missing(e)) return undefined;
    throw unsafe();
  });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n ||
      native(await realpath(file)) !== native(file)) throw unsafe();
  return stat;
}

// Read a bounded snapshot from one handle and verify that the same file still
// occupies the approved path. A new inode with identical bytes is not owned.
export async function inspect(file: string, optional = false, limit = MAX_BATCH) {
  const first = await regular(file, optional);
  if (!first) return;
  if (first.size > BigInt(limit)) throw Error('文件过大，无法安全核对，请先人工检查。');
  const check = (s?: BigIntStats) => {
    if (!s || !s.isFile() || s.nlink !== 1n || stamp(s) !== stamp(first) || s.ctimeNs !== first.ctimeNs) throw unsafe();
  };
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    check(await handle.stat({ bigint: true }));
    const data = Buffer.alloc(Number(first.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw unsafe();
      offset += bytesRead;
    }
    check(await handle.stat({ bigint: true }));
    check(await regular(file));
    return { data, sha256: sha(data), stamp: stamp(first) };
  } finally { await handle.close(); }
}

export async function required(file: string, limit?: number) {
  const bytes = await inspect(file, false, limit);
  if (!bytes) throw unsafe();
  return bytes;
}

export function target(root: string, item: StageFile) {
  const relative = sourceName(item.target);
  if (!/^(frontend|backend)\//.test(relative)) throw unsafe();
  return path.join(root, relative);
}

function webTarget(file: string) {
  if (file.includes('/')) return file.startsWith('frontend/') ? file : 'frontend/' + file;
  if (/\.csp$/i.test(file)) return 'frontend/csp/' + file;
  return 'frontend/scripts/dhcnewpro/dhcemc/' + (/\.css$/i.test(file) ? 'css/' : '') + file;
}

export function declaredClass(text: string) {
  const declaration = /^[ \t]*Class[ \t]+([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)(?=[\s[{]|$)/gmi;
  const header = text.slice(0, 50_000);
  const declared = declaration.exec(header)?.[1];
  return declared && !declaration.test(header) ? declared : undefined;
}

function describe(input: RawSource): StageFile {
  const { file, data, sha256, origin } = input;
  const sample = decodeFullSource(file, data);
  const item: StageFile = { file, origin, sha256, bytes: data.byteLength, state: 'ready', encoding: 'unknown' };
  const cls = /\.cls$/i.test(file);
  if (!cls) item.target = sourceName(webTarget(file));
  if (sample.unknownEncoding) return { ...item, state: 'unknown', issue: '编码未知或含二进制内容，仅可核对原件。' };
  if (input.hospital && (sample.encoding === 'GB18030' || sample.encoding.startsWith('UTF-16'))) {
    const bytes = Buffer.byteLength(sample.text);
    if (!bytes || bytes > MAX_BATCH) return { ...item, state: 'unknown', issue: '转码后文件为空或超过 16 MiB。' };
    item.encoding = sample.encoding;
    item.working = { encoding: 'UTF-8', bytes, sha256: sha(sample.text) };
  }
  if (cls) {
    const name = path.posix.basename(file).slice(0, -4);
    const declared = declaredClass(sample.text);
    const shortAllowed = path.isAbsolute(origin) && !name.includes('.');
    if (!declared || (shortAllowed ? declared.split('.').at(-1) : declared) !== name) {
      return { ...item, state: 'conflict', issue: '无法唯一核实类声明与来源文件名，请核对完整包名和类名。' };
    }
    const parts = declared.split('.');
    parts.pop();
    item.target = sourceName(['backend', ...parts, path.posix.basename(file)].join('/'));
  }
  return item;
}

export function snapshots(files: RawSource[]) {
  if (!Array.isArray(files) || !files.length || files.length > 40) throw Error('一次请提供 1 至 40 个源码文件。');
  const seen = new Set<string>();
  let total = 0;
  return files.map(input => {
    const file = sourceName(input?.file);
    const key = file.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw Error('同批来源包含重复路径，请先核对。');
    seen.add(key);
    const { origin, data, sha256 } = input;
    if (typeof origin !== 'string' || !origin.trim() || origin.length > 2048 || /[\x00-\x1f\x7f]/.test(origin) ||
        !(data instanceof Uint8Array) || !data.byteLength || (total += data.byteLength) > MAX_BATCH) {
      throw Error('来源或大小无效，文件不能为空，合计上限 16 MiB。');
    }
    if (path.isAbsolute(origin)) {
      if (native(path.basename(origin)) !== native(path.posix.basename(file))) throw Error('文件名与本机来源不一致。');
    } else {
      sourceName(file, 'request');
    }
    const copy = Buffer.from(data);
    if (sha(copy) !== sha256) throw Error('原始源码摘要不符，请重新选择或取码。');
    return { item: describe({ file, origin, sha256, data: copy, hospital: input.hospital }), data: copy };
  });
}

export async function stage(folder: string, sources: ReturnType<typeof snapshots>) {
  await ensureDirectory(folder);
  for (const [i, { item, data }] of sources.entries()) {
    const file = path.join(folder, slot(i));
    try {
      await writeFile(file, data, { flag: 'wx', flush: true, mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if ((await required(file, item.bytes)).sha256 !== item.sha256) {
      throw Error('暂存与原件不一致，不能继续导入。');
    }
  }
}
