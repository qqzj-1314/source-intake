import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createMultibyteDecoder, createMultibyteEncoder } from '@exodus/bytes/multi-byte.js';
import { pythonRuntime } from './engine.ts';
import type { LocatorSource } from './locator-types';
import type { RawSource } from './prepare-types';

const MAX_BATCH = 16 * 1024 * 1024;
const MAX_TEXT = 1024 * 1024;
const RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
const BLOCKED = /^(?:\.git|\.source-intake|\.harness|\.ssh|\.aws|node_modules|credentials?|secrets?)$/i;
const SUPPORTED = /\.(?:csp|js|css|cls)$/i;
const win = process.platform === 'win32';
const key = (s: string) => win ? s.toLowerCase() : s;
const hashed = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Relative names for indexing can include a class path or an unsupported
 * resource. Frozen requests are stricter and must match the 2.1 wire format. */
export function sourceName(value: unknown, mode: 'resource' | 'sample' | 'request' = 'sample') {
  if (typeof value !== 'string' || !value || value.length > 360 || value.includes('..') ||
      value.split('/').some(part => !part || part.length > 240 || part.startsWith('.') || part.endsWith('.') ||
        RESERVED.test(part) || BLOCKED.test(part) || !/^[\p{L}\p{N}_.$@+-]+$/u.test(part))) {
    throw Error('文件标识须是安全的相对路径，不能使用通配符、特殊目录或设备名。');
  }
  if (mode !== 'resource' && !SUPPORTED.test(value)) throw Error('样本及取码只支持 CSP、JS、CSS 和 CLS。');
  if (mode === 'request' && /\.cls$/i.test(value) && value.includes('/')) {
    throw Error('院端类名必须使用无目录的完整类名。');
  }
  return value;
}

function encodedGB(text: string) {
  return Buffer.from(createMultibyteEncoder('gb18030')(text));
}

// Import checks must cover the complete text, including any tail omitted from the locator.
export function decodeFullSource(file: string, bytes: Uint8Array): LocatorSource & {encoding:string} {
  const name = sourceName(file);
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_BATCH) {
    throw Error('文件不能为空或超过 16 MiB。');
  }
  const details = { file: name, sha256: hashed(bytes), bytes: bytes.byteLength };
  const opaque = () => ({ ...details, text: '', unknownEncoding: true, encoding: '未知' });
  let encoding: string;
  let text: string;
  try {
    const bom = bytes[0] * 256 + bytes[1];
    const codec = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8';
    text = new TextDecoder(codec, { fatal: true }).decode(bytes);
    encoding = codec === 'utf-16le' ? 'UTF-16 LE' : codec === 'utf-16be' ? 'UTF-16 BE'
      : bom === 0xefbb && bytes[2] === 0xbf ? 'UTF-8 BOM' : 'UTF-8';
  } catch {
    // A malformed UTF-8 BOM must not become a plausible legacy encoding.
    if ((bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
        (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return opaque();
    try {
      text = createMultibyteDecoder('gb18030')(bytes);
      if (!encodedGB(text).equals(bytes)) return opaque();
      encoding = 'GB18030';
    } catch { return opaque(); }
  }
  if (CONTROL.test(text) || text.includes('\ufffd')) return opaque();
  return { ...details, text, encoding };
}

export function decodeSource(file: string, bytes: Uint8Array): LocatorSource {
  const { encoding: _encoding, ...preview } = sourcePreview(file, bytes);
  return preview;
}

export function sourcePreview(file: string, bytes: Uint8Array): LocatorSource & {encoding:string} {
  const { text, ...details } = decodeFullSource(file, bytes);
  if (text.length <= MAX_TEXT) return { ...details, text };
  const end = /[\ud800-\udbff]/.test(text[MAX_TEXT - 1]) ? MAX_TEXT - 1 : MAX_TEXT;
  return { ...details, text: text.slice(0, end), truncated: true };
}

/** Reject an invented hash/byte count when an entire text was supplied. For
 * partial/opaque samples there is no round-trip; those remain advisory only. */
export function validateSample(item: LocatorSource): LocatorSource {
  const file = sourceName(item?.file);
  if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > MAX_BATCH ||
      typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256) ||
      typeof item.text !== 'string' || item.text.length > MAX_TEXT ||
      CONTROL.test(item.text) || item.text.includes('\ufffd') ||
      (item.unknownEncoding !== undefined && typeof item.unknownEncoding !== 'boolean') ||
      (item.truncated !== undefined && typeof item.truncated !== 'boolean')) {
    throw Error('源码样本格式、大小或摘要无效。');
  }
  const result: LocatorSource = { file, text: item.text, bytes: item.bytes, sha256: item.sha256 };
  if (item.unknownEncoding) {
    if (item.truncated || item.text) throw Error('未识别编码的文件不能提供可定位文本。');
    return { ...result, unknownEncoding: true };
  }
  if (item.truncated) {
    if (!item.text.length || item.bytes <= item.text.length) throw Error('截断标记与文件长度不一致。');
    return { ...result, truncated: true };
  }
  const check = (b: Uint8Array) => b.byteLength === item.bytes && hashed(b) === item.sha256;
  const utf8 = Buffer.from(item.text, 'utf8');
  if (check(utf8) || (item.bytes === utf8.length + 3 && check(Buffer.from('\ufeff' + item.text)))) return result;
  if (item.bytes === (item.text.length + 1) * 2) {
    const bytes = Buffer.from('\ufeff' + item.text, 'utf16le');
    if (check(bytes) || check(bytes.swap16())) return result;
  }
  try { if (check(encodedGB(item.text))) return result; } catch { /* no loss-tolerant transcoding */ }
  throw Error('源码样本摘要与文本不符，请重新选择。');
}

function partsOf(file: string) {
  return file.slice(path.parse(file).root.length).split(path.sep);
}

function localPath(file: string) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file || CONTROL.test(file) ||
      /[\t\r\n]/.test(file) || /^[\\/]{2}/.test(file) ||
      (win && (!/^[a-z]:\\/i.test(file) || /[:/]/.test(file.slice(2)))) ||
      (!win && /^\/(?:mnt|net|Volumes)\//i.test(file)) ||
      partsOf(file).some(s => !s || /[. ]$/.test(s) || RESERVED.test(s) || BLOCKED.test(s) ||
        /^(?:onedrive(?: - .*)?|dropbox|google drive|icloud drive|百度网盘|坚果云|微云)$/i.test(s))) {
    throw Error('请只选择本机普通文件，不支持网盘、快捷方式、受保护目录或重定向。');
  }
  for (const variable of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const folder = process.env[variable];
    if (folder && key(file).startsWith(key(path.resolve(folder) + path.sep))) throw Error('不支持云同步目录。');
  }
  sourceName(path.basename(file));
  return file;
}

// Node's Windows lstat does not expose recall/offline flags. Probe drive and
// path components before opening any file. Paths travel as JSON data only.
const WIN_CHECK = `
import ctypes as c, json, os
k=c.WinDLL("kernel32",use_last_error=True)
drive=k.GetDriveTypeW
drive.argtypes=[c.c_wchar_p]
drive.restype=c.c_uint32
attrs=k.GetFileAttributesW
attrs.argtypes=[c.c_wchar_p]
attrs.restype=c.c_uint32
for file in json.loads(os.environ["ORCA_SELECTED_FILES"]):
    here=os.path.splitdrive(file)[0]+os.sep
    if drive(here) not in (2,3): raise SystemExit(1)
    for name in file[len(here):].split(os.sep):
        here=os.path.join(here,name)
        value=attrs(here)
        if value==0xffffffff or value & (0x400|0x1000|0x40000|0x400000): raise SystemExit(1)
print("local")
`;
async function assertLocal(files: string[]) {
  if (!win) return;
  const python = await pythonRuntime(tmpdir());
  try {
    const { stdout } = await promisify(execFile)(python.path, ['-I','-S','-B','-c',WIN_CHECK], {
      cwd: tmpdir(), windowsHide: true, timeout: 10_000, maxBuffer: 4096, encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot, ORCA_SELECTED_FILES: JSON.stringify(files) },
    });
    if (stdout.trim() !== 'local') throw Error();
  } catch { throw Error('样本所在磁盘、云同步状态或目录安全性无法核实，请选择本机普通文件。'); }
}

function commonFolder(files: string[]) {
  let dir = path.dirname(files[0]);
  for (const file of files.slice(1)) {
    while (!key(file).startsWith(key(dir + path.sep))) {
      const parent = path.dirname(dir);
      if (dir === parent) throw Error('请选择同一授权模块下的文件。');
      dir = parent;
    }
  }
  if (dir === path.parse(dir).root) throw Error('请在同一项目目录中选择样本。');
  return dir;
}

async function fileState(file: string) {
  let current = path.parse(file).root;
  for (const part of partsOf(file).slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('样本目录已重定向。');
  }
  const stat = await lstat(file, { bigint: true });
  if (stat.isSymbolicLink() || stat.nlink !== 1n || !stat.isFile() || key(await realpath(file)) !== key(file)) {
    throw Error('样本不允许使用链接或特殊文件。');
  }
  return stat;
}
function sameFile(first: BigIntStats, now: BigIntStats) {
  if (first.ino !== now.ino || first.dev !== now.dev || first.size !== now.size || now.nlink !== 1n ||
      first.mtimeNs !== now.mtimeNs || first.ctimeNs !== now.ctimeNs || !now.isFile()) {
    throw Error('样本在读取过程中改变，请重新选择。');
  }
}

/** The paths come from a native file picker. Preserve full original bytes for
 * import, never the bounded display text used by the locator. */
export async function readLocalFiles(paths: string[]): Promise<RawSource[]> {
  if (!Array.isArray(paths) || paths.length > 40) throw Error('一次最多选择 40 个样本文件。');
  if (!paths.length) return [];
  const files = [...new Set(paths.map(localPath))];
  const dir = commonFolder(files);
  await assertLocal(files);
  const result = new Map<string, RawSource>();
  let total = 0;
  for (const file of files) {
    try {
      const name = sourceName(path.relative(dir, file).split(path.sep).join('/'));
      const first = await fileState(file);
      if (first.size < 1n || first.size > BigInt(MAX_BATCH - total)) throw Error('文件不能为空，样本每批合计最多 16 MiB。');
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let sample: RawSource;
      try {
        sameFile(first, await handle.stat({ bigint: true }));
        const data = Buffer.alloc(Number(first.size));
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
          if (!bytesRead) throw Error('读取中断，请重新选择。');
          offset += bytesRead;
        }
        sameFile(first, await handle.stat({ bigint: true }));
        sameFile(first, await fileState(file));
        total += data.length;
        sample = { file: name, data, origin: file, sha256: hashed(data) };
      } finally { await handle.close(); }
      const id = name.toLowerCase();
      const prior = result.get(id);
      if (prior && prior.sha256 !== sample.sha256) throw Error('出现同名不同内容的样本，请核实。');
      if (!prior) result.set(id, sample);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw Error('样本无法安全读取，请核实权限或重新选择。');
      throw error;
    }
  }
  return [...result.values()];
}

export async function readSamples(paths: string[]): Promise<LocatorSource[]> {
  return (await readLocalFiles(paths)).map(f => decodeSource(f.file, f.data));
}
