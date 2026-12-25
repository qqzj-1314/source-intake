import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { inspectRaster, MAX_IMAGE_BYTES } from './image-format.mjs';

export const MAX_PREVIEW_TEXT_BYTES = 512 * 1024;
export const DEFAULT_TREE_LIMIT = 200;
export const MAX_TREE_LIMIT = 500;
const MAX_SCAN_ENTRIES = 50_000;
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp)$/i;
const KIND_ORDER = { dir: 0, file: 1, link: 2, other: 3 };

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function cleanRelativePath(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/');
  if (!text || text === '.') return '';
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) {
    throw new Error('目录相对路径不能是绝对路径或盘符路径。');
  }
  const segments = [];
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..' || segment.includes(':') || /[\x00-\x1f\x7f]/.test(segment)) {
      throw new Error('目录相对路径包含越界或不安全的路径段。');
    }
    segments.push(segment);
  }
  return segments.join('/');
}

async function resolveNoLinks(rootPath, relativePath) {
  const realRoot = await realpath(resolve(rootPath));
  const rel = cleanRelativePath(relativePath);
  const segments = rel ? rel.split('/') : [];
  let current = realRoot;
  for (const segment of segments) {
    current = join(current, segment);
    if (!isInside(realRoot, current)) throw new Error('目标路径超出项目根目录，已拒绝访问。');
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error('路径包含符号链接或目录联接，已拒绝跟随。');
  }
  const actual = await realpath(current);
  if (!isInside(realRoot, actual)) throw new Error('目标真实路径超出项目根目录，已拒绝访问。');
  return { realRoot, actual, relativePath: rel };
}

async function readBounded(path, maxBytes, label) {
  const handle = await open(path, 'r');
  try {
    const chunks = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error(`${label}超过大小上限。`);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const current = await handle.stat();
    if (!current.isFile()) throw new Error(`${label}不是普通文件。`);
    if (current.size > maxBytes) throw new Error(`${label}超过大小上限。`);
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

function looksBinary(bytes) {
  const length = Math.min(bytes.length, 8192);
  let suspicious = 0;
  for (let index = 0; index < length; index++) {
    const byte = bytes[index];
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32) || byte === 127) suspicious++;
  }
  return length > 0 && suspicious / length > 0.02;
}

function decodeText(bytes) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    try {
      return { text: new TextDecoder('gb18030', { fatal: true }).decode(bytes), encoding: 'gb18030' };
    } catch {
      throw new Error('文件编码不是可识别的 UTF-8 / GB18030 文本，无法安全预览。');
    }
  }
}

export async function readPreviewTarget({ targetPath, relativePath = '', origin = 'local' }) {
  const info = await lstat(targetPath);
  if (info.isSymbolicLink()) throw new Error('拒绝预览符号链接或目录联接指向的内容。');
  if (!info.isFile()) throw new Error('目标不是普通文件，无法预览。');
  const name = basename(targetPath);
  if (IMAGE_NAME.test(name)) {
    if (info.size > MAX_IMAGE_BYTES) throw new Error('图片超过 20 MiB 预览上限，请用本地看图工具打开。');
    let bytes;
    try { bytes = await readBounded(targetPath, MAX_IMAGE_BYTES, '图片'); }
    catch (error) { throw new Error(error.message || '图片读取失败。'); }
    let format;
    try { format = inspectRaster(bytes); }
    catch { throw new Error('图片扩展名与实际内容不符或格式不支持预览。'); }
    return {
      kind: 'image',
      name,
      relative_path: relativePath,
      origin,
      mime_type: format.mime_type,
      data_url: `data:${format.mime_type};base64,${bytes.toString('base64')}`,
      bytes: bytes.length,
      size: bytes.length,
    };
  }
  if (info.size > MAX_PREVIEW_TEXT_BYTES) {
    throw new Error(`文件大小 ${Math.ceil(info.size / 1024)} KiB，超过 512 KiB 文本只读预览上限，请使用本地编辑器查看。`);
  }
  const bytes = await readBounded(targetPath, MAX_PREVIEW_TEXT_BYTES, '文件');
  if (looksBinary(bytes)) throw new Error('该文件包含二进制数据，不支持文本只读预览。');
  const decoded = decodeText(bytes);
  return {
    kind: 'text',
    name,
    relative_path: relativePath,
    origin,
    encoding: decoded.encoding,
    bytes: bytes.length,
    size: bytes.length,
    text: decoded.text,
  };
}

export async function listProjectDirectory({ root, relativePath = '', offset = 0, limit = DEFAULT_TREE_LIMIT }) {
  const rel = cleanRelativePath(relativePath);
  const safeOffset = Math.max(0, Math.floor(offset) || 0);
  const safeLimit = Math.min(MAX_TREE_LIMIT, Math.max(1, Math.floor(limit) || DEFAULT_TREE_LIMIT));
  let realRoot;
  try { realRoot = await realpath(resolve(root)); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`无法访问项目根目录：${error.message}`);
    return { root: resolve(root), relative_path: rel, exists: false, entries: [], total: 0, offset: safeOffset, next_offset: null, limit: safeLimit };
  }
  let target;
  try { ({ actual: target } = await resolveNoLinks(realRoot, rel)); }
  catch (error) {
    if (error?.code === 'ENOENT') throw new Error('目录不存在或已被移动，请刷新目录树。');
    throw error;
  }
  const info = await lstat(target);
  if (info.isSymbolicLink()) throw new Error('目录包含符号链接或目录联接，已拒绝展开。');
  if (!info.isDirectory()) throw new Error('所选路径不是目录。');
  const dirents = await readdir(target, { withFileTypes: true });
  if (dirents.length > MAX_SCAN_ENTRIES) {
    throw new Error(`单层目录项超过 ${MAX_SCAN_ENTRIES} 个，出于安全考虑请按更细分子目录浏览。`);
  }
  const items = dirents.map(entry => {
    const kind = entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other';
    return { name: entry.name, kind, rel: rel ? `${rel}/${entry.name}` : entry.name };
  });
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  items.sort((a, b) => {
    const order = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (order) return order;
    const cmp = collator.compare(a.name, b.name);
    return cmp || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });
  const page = items.slice(safeOffset, safeOffset + safeLimit);
  const entries = await Promise.all(page.map(async item => {
    const full = join(target, item.name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        return { name: item.name, relative_path: item.rel, kind: 'link', size: 0, mtime_ms: st.mtimeMs, previewable: false, image: false };
      }
      const kind = st.isDirectory() ? 'dir' : st.isFile() ? item.kind === 'link' ? 'link' : 'file' : 'other';
      const image = kind === 'file' && IMAGE_NAME.test(item.name);
      const previewable = kind === 'file' && (image ? st.size <= MAX_IMAGE_BYTES : st.size <= MAX_PREVIEW_TEXT_BYTES);
      return { name: item.name, relative_path: item.rel, kind, size: st.size, mtime_ms: st.mtimeMs, previewable, image };
    } catch {
      return { name: item.name, relative_path: item.rel, kind: 'other', size: 0, mtime_ms: 0, previewable: false, image: false };
    }
  }));
  const consumed = safeOffset + entries.length;
  return {
    root: realRoot,
    relative_path: rel,
    exists: true,
    entries,
    total: items.length,
    offset: safeOffset,
    next_offset: consumed < items.length ? consumed : null,
    limit: safeLimit,
  };
}

export async function readProjectFile({ root, relativePath }) {
  const { realRoot, actual, relativePath: rel } = await resolveNoLinks(root, relativePath);
  if (actual === realRoot) throw new Error('不能将目录作为文件预览。');
  return readPreviewTarget({ targetPath: actual, relativePath: rel, origin: 'local' });
}
