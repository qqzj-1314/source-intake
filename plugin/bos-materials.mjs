export const BOS_FILE_ORIGIN = 'https://xt.imedway.com';
export const BOS_FILE_PREFIX = '/ylxt/FtpFile/';
export const BOS_MATERIAL_LIMITS = Object.freeze({
  maxFiles: 20,
  maxFileBytes: 20 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  timeoutMs: 15_000,
  maxRecordBytes: 200_000,
  maxSnapshotBytes: 512 * 1024,
});

export const BOS_MATERIAL_ERRORS = Object.freeze({
  INVALID_URL: 'BOS 文件链接格式无效，已跳过。',
  UNTRUSTED_URL: '仅允许下载 https://xt.imedway.com/ylxt/FtpFile/ 下的文件，已跳过。',
  MISSING_URL: 'BOS 附件项缺少可下载的可信链接，已跳过。',
  INVALID_RECORD: 'BOS 原始记录格式无效。',
  RECORD_TOO_LARGE: 'BOS 原始记录超过保存大小上限。',
  TOO_MANY: 'BOS 附件/图片数量超过上限，超出部分已跳过。',
  TOO_LARGE: 'BOS 附件超过单文件大小上限，已跳过。',
  TOTAL_TOO_LARGE: 'BOS 附件总大小超过上限，剩余部分已跳过。',
  TIMEOUT: 'BOS 附件下载超时，已跳过。',
  REDIRECT: 'BOS 附件下载遇到跳转，已拒绝。',
  HTTP_STATUS: 'BOS 附件下载失败（HTTP 状态异常）。',
  CONNECTION: 'BOS 附件下载失败，请检查网络或服务状态。',
  UNSUPPORTED: 'BOS 附件响应格式无效，已跳过。',
});

export class BosMaterialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BosMaterialError';
    this.code = code;
  }
}

const fail = code => { throw new BosMaterialError(code, BOS_MATERIAL_ERRORS[code]); };
const isPlainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const MAX_FILENAME_LENGTH = 120;
const MAX_URL_LENGTH = 4096;
const MAX_FAILURE_URL_LENGTH = 300;

const limitText = (value, limit) => {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

export function validateTrustedBosFileUrl(raw) {
  if (typeof raw !== 'string') fail('INVALID_URL');
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f\s]/.test(text)) fail('INVALID_URL');
  let url;
  try { url = new URL(text); }
  catch { fail('INVALID_URL'); }
  if (url.protocol !== 'https:' || url.origin !== BOS_FILE_ORIGIN) fail('UNTRUSTED_URL');
  if (url.username || url.password || url.port) fail('UNTRUSTED_URL');
  if (!url.pathname.startsWith(BOS_FILE_PREFIX) || url.pathname.length <= BOS_FILE_PREFIX.length) fail('UNTRUSTED_URL');
  const rest = url.pathname.slice(BOS_FILE_PREFIX.length);
  if (rest.includes('\\') || rest.endsWith('/')) fail('UNTRUSTED_URL');
  for (const segment of rest.split('/')) {
    if (!segment) fail('UNTRUSTED_URL');
    let decoded;
    try { decoded = decodeURIComponent(segment); }
    catch { fail('INVALID_URL'); }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') ||
        /[\u0000-\u001f\u007f]/.test(decoded)) {
      fail('UNTRUSTED_URL');
    }
  }
  url.hash = '';
  return url;
}

function decodeHtmlEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1].toLowerCase() === 'x';
      const code = Number.parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try { return String.fromCodePoint(code); }
      catch { return match; }
    }
    return named[entity.toLowerCase()] ?? match;
  });
}

function extractImgSources(description) {
  const urls = [];
  for (const tag of String(description || '').match(/<img\b[^>]*>/gi) || []) {
    const match = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
    if (!match) continue;
    const value = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (value) urls.push(value);
  }
  return urls;
}

function looksLikeUrl(value) {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value);
}

function firstString(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function filenameFromUrl(url) {
  const segments = url.pathname.split('/').filter(Boolean);
  const last = segments[segments.length - 1] || '';
  try { return decodeURIComponent(last); }
  catch { return last; }
}

export function safeAttachmentFilename(value, fallback = 'BOS附件') {
  let name = typeof value === 'string' ? value.trim() : '';
  name = name.replace(/\\/g, '/');
  name = name.split('/').pop() || '';
  name = name.replace(INVALID_FILENAME_CHARS, '_').trim().replace(/[. ]+$/g, '');
  const fallbackName = () => {
    const clean = String(fallback || 'BOS附件').replace(INVALID_FILENAME_CHARS, '_').trim().replace(/[. ]+$/g, '');
    return clean && clean !== '.' && clean !== '..' ? clean : 'BOS附件';
  };
  if (!name || name === '.' || name === '..') name = fallbackName();
  const reserved = candidate => {
    const lowered = candidate.toLowerCase();
    return WINDOWS_RESERVED.has(lowered.split('.')[0]) || lowered === '.source-intake';
  };
  if (reserved(name)) name = `_${name}`;
  if (name.length > MAX_FILENAME_LENGTH) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    const stem = (dot > 0 && ext ? name.slice(0, dot) : name).slice(0, MAX_FILENAME_LENGTH - ext.length).replace(/[. ]+$/g, '');
    name = `${stem}${ext}`;
  }
  if (!name) name = fallbackName();
  if (reserved(name)) name = `_${name}`;
  return name;
}

export function safeExtension(filename) {
  const name = String(filename ?? '');
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = name.slice(dot);
  return /^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext.toLowerCase() : '';
}

function uniqueKey(name) {
  return name.normalize('NFC').toLowerCase();
}

export function uniqueSafeFilename(name, used) {
  const normalized = safeAttachmentFilename(name);
  const dot = normalized.lastIndexOf('.');
  const ext = dot > 0 && normalized.length - dot <= 16 ? normalized.slice(dot) : '';
  const stem = normalized.slice(0, normalized.length - ext.length);
  let candidate = normalized;
  let index = 2;
  while (used.has(uniqueKey(candidate))) {
    // Reserve the suffix before shortening the stem, so each retry makes progress.
    const suffix = `-${index++}${ext}`;
    candidate = stem.slice(0, MAX_FILENAME_LENGTH - suffix.length).toWellFormed() + suffix;
  }
  used.add(uniqueKey(candidate));
  return candidate;
}

export function extractBosMaterials(record) {
  if (!isPlainRecord(record)) fail('INVALID_RECORD');
  const candidates = [];
  const skipped = [];
  const seen = new Map();
  const push = (rawUrl, filenameHint, source, meta = {}) => {
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    const hint = typeof filenameHint === 'string' ? filenameHint.trim() : '';
    let url;
    try { url = validateTrustedBosFileUrl(trimmed); }
    catch (error) {
      skipped.push({
        source,
        url: limitText(trimmed, MAX_FAILURE_URL_LENGTH),
        filename: hint ? limitText(hint, MAX_FILENAME_LENGTH) : '',
        code: error instanceof BosMaterialError ? error.code : 'INVALID_URL',
        message: error instanceof BosMaterialError ? error.message : BOS_MATERIAL_ERRORS.INVALID_URL,
      });
      return;
    }
    const canonical = url.href;
    const existing = seen.get(canonical);
    if (existing) {
      // The attachment list may identify an inline image by its original name.
      if (existing.source === 'description-image' && hint) {
        existing.filename = safeAttachmentFilename(hint, existing.filename);
      }
      return;
    }
    const fallback = `BOS附件-${candidates.length + 1}${safeExtension(hint) || safeExtension(filenameFromUrl(url))}`;
    const filename = safeAttachmentFilename(hint || filenameFromUrl(url), fallback);
    const candidate = { url: canonical, filename, source, ...meta };
    seen.set(canonical, candidate);
    candidates.push(candidate);
  };

  const description = typeof record['描述'] === 'string' ? record['描述'] : '';
  for (const src of extractImgSources(description)) push(src, '', 'description-image');

  const rawAttachments = record['附件'];
  const list = Array.isArray(rawAttachments)
    ? rawAttachments
    : rawAttachments && typeof rawAttachments === 'object' ? [rawAttachments] : [];
  list.forEach((item, index) => {
    if (typeof item === 'string') {
      const text = item.trim();
      if (looksLikeUrl(text)) {
        push(text, '', 'attachment', { attachment_index: index });
      } else {
        skipped.push({
          source: 'attachment', attachment_index: index, url: '',
          filename: text ? limitText(safeAttachmentFilename(text), MAX_FILENAME_LENGTH) : '',
          code: 'MISSING_URL', message: BOS_MATERIAL_ERRORS.MISSING_URL,
        });
      }
      return;
    }
    if (!isPlainRecord(item)) {
      skipped.push({
        source: 'attachment', attachment_index: index, url: '', filename: '',
        code: 'INVALID_URL', message: BOS_MATERIAL_ERRORS.INVALID_URL,
      });
      return;
    }
    const nested = isPlainRecord(item['附件']) ? item['附件'] : null;
    const rawName = firstString(item, ['附件', '文件名', '名称', 'name', 'filename', 'fileName']);
    const rawLink = firstString(item, ['链接', '下载链接', 'url', 'URL', 'href', '地址', '路径']);
    const nestedName = nested ? firstString(nested, ['文件名', '名称', 'name', 'filename']) : '';
    const nestedLink = nested ? firstString(nested, ['链接', 'url', 'URL', 'href', '地址', '路径']) : '';
    const nameIsUrl = looksLikeUrl(rawName);
    const nestedNameIsUrl = looksLikeUrl(nestedName);
    const filenameHint = rawName && !nameIsUrl ? rawName : nestedName && !nestedNameIsUrl ? nestedName : '';
    const urlText = rawLink || nestedLink || (nameIsUrl ? rawName : nestedNameIsUrl ? nestedName : '');
    if (!urlText) {
      skipped.push({
        source: 'attachment', attachment_index: index, url: '',
        filename: filenameHint ? limitText(safeAttachmentFilename(filenameHint), MAX_FILENAME_LENGTH) : '',
        code: 'MISSING_URL', message: BOS_MATERIAL_ERRORS.MISSING_URL,
      });
      return;
    }
    push(urlText, filenameHint, 'attachment', { attachment_index: index });
  });

  const used = new Set();
  for (const candidate of candidates) candidate.filename = uniqueSafeFilename(candidate.filename, used);
  return { candidates, skipped };
}

export function buildBosRawRecordSnapshot(record, { truncated = false, now = new Date() } = {}) {
  if (!isPlainRecord(record)) fail('INVALID_RECORD');
  let compact;
  try { compact = JSON.stringify(record); }
  catch { fail('INVALID_RECORD'); }
  if (compact === undefined) fail('INVALID_RECORD');
  if (Buffer.byteLength(compact, 'utf8') > BOS_MATERIAL_LIMITS.maxRecordBytes) fail('RECORD_TOO_LARGE');
  const capturedAt = now instanceof Date && !Number.isNaN(now.getTime())
    ? now.toISOString()
    : typeof now === 'string' && now.trim() ? now.trim() : new Date().toISOString();
  const document = {
    schema_version: 1,
    kind: 'bos_raw_record',
    source: 'BOS',
    captured_at: capturedAt,
    truncated: Boolean(truncated),
    record,
  };
  if (truncated) document.note = '上游返回的记录超过字段或数量限制，本快照已截断；请以 BOS 原系统为准。';
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  if (bytes.length > BOS_MATERIAL_LIMITS.maxSnapshotBytes) fail('RECORD_TOO_LARGE');
  const rawId = record['需求号'];
  const idText = typeof rawId === 'number' && Number.isFinite(rawId)
    ? String(rawId)
    : typeof rawId === 'string' ? rawId.trim() : '';
  const safeId = idText.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 40);
  const filename = safeId ? `BOS原始记录-${safeId}.json` : 'BOS原始记录.json';
  return { filename, bytes, truncated: Boolean(truncated), document };
}

function readContentLength(headers) {
  if (!headers) return null;
  let raw = null;
  if (typeof headers.get === 'function') raw = headers.get('content-length');
  else {
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'content-length');
    if (key) raw = headers[key];
  }
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

async function readLimitedResponseBody(response, maxBytes) {
  const tooLarge = () => new BosMaterialError('TOO_LARGE', BOS_MATERIAL_ERRORS.TOO_LARGE);
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw tooLarge();
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total);
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const value of body) {
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof response.arrayBuffer === 'function') {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw tooLarge();
    return bytes;
  }
  throw new BosMaterialError('UNSUPPORTED', BOS_MATERIAL_ERRORS.UNSUPPORTED);
}

export async function downloadBosMaterial(rawUrl, {
  fetchImpl = globalThis.fetch,
  timeoutMs = BOS_MATERIAL_LIMITS.timeoutMs,
  maxBytes = BOS_MATERIAL_LIMITS.maxFileBytes,
} = {}) {
  const url = validateTrustedBosFileUrl(rawUrl);
  if (typeof fetchImpl !== 'function') throw new BosMaterialError('CONNECTION', BOS_MATERIAL_ERRORS.CONNECTION);
  const controller = new AbortController();
  let timer;
  let timedOut = false;
  const timeoutError = new BosMaterialError('TIMEOUT', BOS_MATERIAL_ERRORS.TIMEOUT);
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  timeout.catch(() => {});
  const work = (async () => {
    let response;
    try {
      response = await fetchImpl(url.href, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: { Accept: '*/*' },
        signal: controller.signal,
      });
    } catch {
      if (timedOut || controller.signal.aborted) throw timeoutError;
      throw new BosMaterialError('CONNECTION', BOS_MATERIAL_ERRORS.CONNECTION);
    }
    if (!response || typeof response !== 'object') throw new BosMaterialError('UNSUPPORTED', BOS_MATERIAL_ERRORS.UNSUPPORTED);
    if (response.redirected) throw new BosMaterialError('REDIRECT', BOS_MATERIAL_ERRORS.REDIRECT);
    const status = Number(response.status);
    if (status >= 300 && status < 400) throw new BosMaterialError('REDIRECT', BOS_MATERIAL_ERRORS.REDIRECT);
    if (status !== 200) {
      throw new BosMaterialError('HTTP_STATUS', `BOS 附件下载失败（HTTP ${Number.isFinite(status) ? status : 0}）。`);
    }
    const declared = readContentLength(response.headers);
    if (declared !== null && declared > maxBytes) throw new BosMaterialError('TOO_LARGE', BOS_MATERIAL_ERRORS.TOO_LARGE);
    let bytes;
    try {
      bytes = await readLimitedResponseBody(response, maxBytes);
    } catch (error) {
      if (error instanceof BosMaterialError) throw error;
      if (timedOut || controller.signal.aborted) throw timeoutError;
      throw new BosMaterialError('CONNECTION', BOS_MATERIAL_ERRORS.CONNECTION);
    }
    // Some expired links return a sign-in page with HTTP 200.
    const type = response.headers?.get?.('content-type') || '';
    if (!bytes.length || (/^text\/html\b/i.test(type) && !/\.html?$/i.test(url.pathname))) {
      fail('UNSUPPORTED');
    }
    return { url: url.href, bytes };
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function collectBosMaterials(record, {
  fetchImpl = globalThis.fetch,
  timeoutMs = BOS_MATERIAL_LIMITS.timeoutMs,
  maxFiles = BOS_MATERIAL_LIMITS.maxFiles,
  maxFileBytes = BOS_MATERIAL_LIMITS.maxFileBytes,
  maxTotalBytes = BOS_MATERIAL_LIMITS.maxTotalBytes,
  truncated = false,
} = {}) {
  const { candidates, skipped } = extractBosMaterials(record);
  const failures = [...skipped];
  const warnings = [];
  const selected = candidates.slice(0, maxFiles);
  if (candidates.length > maxFiles) {
    failures.push({
      source: 'limit', url: '', filename: '', code: 'TOO_MANY',
      message: `BOS 附件/图片超过 ${maxFiles} 个上限，其余 ${candidates.length - maxFiles} 个已跳过。`,
    });
  }
  const items = [];
  let totalBytes = 0;
  for (const candidate of selected) {
    try {
      const downloaded = await downloadBosMaterial(candidate.url, { fetchImpl, timeoutMs, maxBytes: maxFileBytes });
      if (totalBytes + downloaded.bytes.length > maxTotalBytes) {
        failures.push({
          source: candidate.source,
          ...(candidate.attachment_index !== undefined ? { attachment_index: candidate.attachment_index } : {}),
          url: candidate.url, filename: candidate.filename, code: 'TOTAL_TOO_LARGE',
          message: `BOS 附件总大小超过 ${maxTotalBytes} 字节上限，${candidate.filename} 已跳过。`,
        });
        continue;
      }
      totalBytes += downloaded.bytes.length;
      items.push({ ...candidate, bytes: downloaded.bytes });
    } catch (error) {
      const known = error instanceof BosMaterialError;
      failures.push({
        source: candidate.source,
        ...(candidate.attachment_index !== undefined ? { attachment_index: candidate.attachment_index } : {}),
        url: candidate.url,
        filename: candidate.filename,
        code: known ? error.code : 'CONNECTION',
        message: known ? error.message : BOS_MATERIAL_ERRORS.CONNECTION,
      });
    }
  }
  return { items, failures, warnings, truncated: Boolean(truncated), matched: candidates.length };
}
