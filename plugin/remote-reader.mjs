import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DEFAULT_REMOTE_BASE_URL = 'https://175.24.204.222/source-exchange/v1';
export const REMOTE_CONFIG_DIR = '.source-intake';
export const REMOTE_CONFIG_NAME = 'remote-reader.json';
export const MAX_MANIFEST_PLAINTEXT = 256 * 1024;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_REQUEST_PLAINTEXT = 64 * 1024;
export const MAX_FIELD_CHARS = 100;
export const REMOTE_TEMP_PREFIX = 'source-intake-remote-';

const HEX32_RE = /^[0-9a-f]{32}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_32_RE = /^[A-Za-z0-9+/]{43}=$/;
const ALLOWED_EXTENSIONS = new Set(['.cls', '.csp', '.js', '.css']);
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const PATTERN_SEGMENT_RE = /^[\p{L}\p{N}_.$@+-]+$/u;

export function validateRequestPatterns({ project, namespace, patterns }) {
  if (typeof project !== 'string' || !project.trim() || project !== project.trim() || project.length > MAX_FIELD_CHARS || CONTROL_CHARS_RE.test(project)) {
    throw new RemoteExchangeError('目标医院项目（project）必填，且须为不超过 100 字符的无首尾空格文本。', 'REQUEST_INVALID');
  }
  if (typeof namespace !== 'string' || !/^[A-Za-z0-9_%\-]{1,100}$/.test(namespace)) {
    throw new RemoteExchangeError('命名空间（namespace）必填，且只能包含字母、数字、下划线、%、-（最多 100 字符）。', 'REQUEST_INVALID');
  }
  if (!Array.isArray(patterns) || !patterns.length) {
    throw new RemoteExchangeError('请至少提供一行源名称或前缀规则。', 'REQUEST_INVALID');
  }
  const cleaned = patterns.map(raw => {
    if (typeof raw !== 'string') throw new RemoteExchangeError('源名称必须是字符串。', 'REQUEST_INVALID');
    const value = raw.trim();
    if (!value || value !== raw || value.length > 360 || CONTROL_CHARS_RE.test(value) || value.includes('\\') || value.includes(':') || value.includes('..')) {
      throw new RemoteExchangeError(`无效的源名称或前缀：${String(raw).slice(0, 60)}`, 'REQUEST_INVALID');
    }
    if (value.includes('*')) {
      if (!value.endsWith('*') || value.indexOf('*') !== value.length - 1) {
        throw new RemoteExchangeError('星号只允许单个末尾通配符（不支持中间或连续 *）：' + value, 'REQUEST_INVALID');
      }
      const prefix = value.slice(0, -1);
      const body = prefix.replace(/^\/+/, '');
      if (!body.includes('/')) {
        throw new RemoteExchangeError('通配前缀必须限定在 Web 目录内（需包含目录路径，如 imedical/web/csp/dhcem*）：' + value, 'REQUEST_INVALID');
      }
      const segments = prefix.split('/');
      for (let index = 0; index < segments.length; index++) {
        const seg = segments[index];
        if (!seg && index === 0 && segments.length > 1) continue;
        if (!PATTERN_SEGMENT_RE.test(seg) || seg === '.' || seg === '..') throw new RemoteExchangeError('通配前缀包含非法路径段：' + value, 'REQUEST_INVALID');
        if (index === segments.length - 1 && seg.endsWith('.')) throw new RemoteExchangeError('通配文件名前缀不能以点结尾：' + value, 'REQUEST_INVALID');
      }
      return value;
    }
    if (!/\.(?:cls|csp|js|css)$/i.test(value)) {
      throw new RemoteExchangeError(`精确名称须以 .cls、.csp、.js 或 .css 结尾：${value}`, 'REQUEST_INVALID');
    }
    const segments = value.split('/');
    for (let index = 0; index < segments.length; index++) {
      const seg = segments[index];
      if (!seg && index === 0 && segments.length > 1) continue;
      if (!PATTERN_SEGMENT_RE.test(seg) || seg.startsWith('.')) throw new RemoteExchangeError('源名称包含非法或不安全的路径段：' + value, 'REQUEST_INVALID');
    }
    return value;
  });
  return { project, namespace, patterns: cleaned };
}

export class RemoteExchangeError extends Error {
  constructor(message, code = 'REMOTE_ERROR') {
    super(message);
    this.name = 'RemoteExchangeError';
    this.code = code;
  }
}

export function defaultRemoteConfigPath() {
  return join(homedir(), REMOTE_CONFIG_DIR, REMOTE_CONFIG_NAME);
}

function decodeKey32(value, label) {
  if (typeof value !== 'string' || !BASE64_32_RE.test(value)) {
    throw new RemoteExchangeError(`配置文件中的 ${label} 无效：应为 32 随机字节的标准 Base64 字符串。`, 'CONFIG_INVALID');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) {
    throw new RemoteExchangeError(`配置文件中的 ${label} 无效：应为 32 随机字节的标准 Base64 字符串。`, 'CONFIG_INVALID');
  }
  return bytes;
}

function validateBaseUrl(value, allowTestBaseUrl) {
  if (typeof value !== 'string' || !value || value.endsWith('/')) {
    throw new RemoteExchangeError(`配置文件中的 baseUrl 无效：应为不带尾斜杠的 ${DEFAULT_REMOTE_BASE_URL}。`, 'CONFIG_INVALID');
  }
  let url;
  try { url = new URL(value); } catch {
    throw new RemoteExchangeError('配置文件中的 baseUrl 不是有效 URL。', 'CONFIG_INVALID');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new RemoteExchangeError('配置文件中的 baseUrl 不能包含账号、密码、查询串或片段。', 'CONFIG_INVALID');
  }
  if (value === DEFAULT_REMOTE_BASE_URL) return value;
  if (allowTestBaseUrl && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return value;
  }
  throw new RemoteExchangeError(`远程交换地址不受信任，baseUrl 必须为 ${DEFAULT_REMOTE_BASE_URL}。`, 'CONFIG_INVALID');
}

export async function loadRemoteConfig({ configPath = defaultRemoteConfigPath(), allowTestBaseUrl = false } = {}) {
  let text;
  try {
    text = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        configured: false,
        config_path: configPath,
        message: `未配置远程拉取：请由配置工具生成 ${configPath}（UTF-8 JSON，含 baseUrl、readerToken、sharedKey），保存后点击“获取远程清单”。面板不会要求输入或显示密钥。`,
      };
    }
    throw new RemoteExchangeError('无法读取本机远程拉取配置文件，请检查文件权限。', 'CONFIG_READ');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RemoteExchangeError('远程拉取配置文件不是有效的 JSON。', 'CONFIG_INVALID');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RemoteExchangeError('远程拉取配置文件必须是 JSON 对象。', 'CONFIG_INVALID');
  }
  const baseUrl = validateBaseUrl(parsed.baseUrl, allowTestBaseUrl);
  decodeKey32(parsed.readerToken, 'readerToken');
  const key = decodeKey32(parsed.sharedKey, 'sharedKey');
  return { configured: true, baseUrl, readerToken: parsed.readerToken, sharedKey: key, config_path: configPath };
}

export function decryptPayload(cipherBytes, sharedKey, aad) {
  if (!Buffer.isBuffer(cipherBytes) || cipherBytes.length < 28) {
    throw new RemoteExchangeError('远程密文长度不足，已拒绝处理。', 'CIPHER_INVALID');
  }
  const nonce = cipherBytes.subarray(0, 12);
  const tag = cipherBytes.subarray(cipherBytes.length - 16);
  const ciphertext = cipherBytes.subarray(12, cipherBytes.length - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', sharedKey, nonce);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new RemoteExchangeError('远程数据解密失败：密文被篡改、密钥不匹配或用途不符。', 'DECRYPT_FAILED');
  }
}

export function validateRemoteBasename(name) {
  if (typeof name !== 'string' || !name || name.length > 1024 || CONTROL_CHARS_RE.test(name)) {
    throw new RemoteExchangeError('远程清单包含无效文件名。', 'PATH_INVALID');
  }
  if (name.includes('\\') || name.includes(':')) throw new RemoteExchangeError('远程清单文件名不能包含反斜杠或冒号。', 'PATH_INVALID');
  const parts = name.split('/');
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (!part && index === 0 && parts.length > 1) continue;
    if (!part || part === '.' || part === '..' || part.startsWith('.')) {
      throw new RemoteExchangeError('远程清单文件名包含空路径段、. / .. 或隐藏前缀路径段。', 'PATH_INVALID');
    }
    if (part.endsWith(' ') || part.endsWith('.')) {
      throw new RemoteExchangeError('远程清单路径段不能以空格或点结尾。', 'PATH_INVALID');
    }
    if (part.length > 240 || /[<>:"|?*]/.test(part)) {
      throw new RemoteExchangeError('远程清单路径段过长或包含本机非法字符。', 'PATH_INVALID');
    }
  }
  const localName = parts[parts.length - 1];
  if (localName.startsWith('.') || /[<>:"|?*]/.test(localName)) {
    throw new RemoteExchangeError('远程文件名包含本机不安全字符或隐藏文件前缀。', 'PATH_INVALID');
  }
  const ext = localName.slice(localName.lastIndexOf('.')).toLowerCase();
  if (!localName.includes('.') || !ALLOWED_EXTENSIONS.has(ext)) {
    throw new RemoteExchangeError(`远程文件仅支持 .cls、.csp、.js、.css 类型：${localName.slice(0, 80)}`, 'TYPE_INVALID');
  }
  if (WINDOWS_RESERVED_RE.test(localName) || Buffer.byteLength(localName, 'utf8') > 200) {
    throw new RemoteExchangeError('远程文件名不适合作为本机安全文件名。', 'PATH_INVALID');
  }
  return localName;
}

export function validateManifest(value, nowSeconds) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) {
    throw new RemoteExchangeError('远程清单格式无效或版本不受支持。', 'MANIFEST_INVALID');
  }
  if (typeof value.session !== 'string' || !HEX32_RE.test(value.session)) {
    throw new RemoteExchangeError('远程清单 session 格式无效。', 'MANIFEST_INVALID');
  }
  for (const field of ['project', 'environment', 'namespace']) {
    const item = value[field];
    if (typeof item !== 'string' || !item.trim() || item !== item.trim() || item.length > MAX_FIELD_CHARS || CONTROL_CHARS_RE.test(item)) {
      throw new RemoteExchangeError(`远程清单 ${field} 无效（须为非空、无首尾空格且不超过 100 字符的文本）。`, 'MANIFEST_INVALID');
    }
  }
  if (!Number.isSafeInteger(value.expiresAt) || value.expiresAt <= nowSeconds) {
    throw new RemoteExchangeError('远程清单已过期或有效期无效，请在医院端重新发布。', 'EXPIRED');
  }
  if (!Array.isArray(value.files)) {
    throw new RemoteExchangeError('远程清单文件列表无效。', 'MANIFEST_INVALID');
  }
  const seen = new Set();
  let totalBytes = 0;
  const files = value.files.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new RemoteExchangeError('远程清单文件条目格式无效。', 'MANIFEST_INVALID');
    }
    if (typeof item.id !== 'string' || !HEX32_RE.test(item.id) || seen.has(item.id)) {
      throw new RemoteExchangeError('远程清单包含无效或重复的 file id。', 'MANIFEST_INVALID');
    }
    seen.add(item.id);
    const localName = validateRemoteBasename(item.name);
    if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_FILE_BYTES) {
      throw new RemoteExchangeError(`远程文件大小超出限制（单文件最多 4 MiB）：${item.name}`, 'SIZE_EXCEEDED');
    }
    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
      throw new RemoteExchangeError('远程清单 sha256 格式无效。', 'MANIFEST_INVALID');
    }
    totalBytes += item.size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new RemoteExchangeError('远程清单合计大小超过 16 MiB 上限。', 'SIZE_EXCEEDED');
    }
    return { id: item.id, name: item.name, filename: localName, size: item.size, sha256: item.sha256 };
  });
  return {
    version: 1,
    session: value.session,
    project: value.project,
    environment: value.environment,
    namespace: value.namespace,
    expiresAt: value.expiresAt,
    files,
  };
}

function linkAbort(controller, signal, onAbort) {
  const abort = () => {
    controller.abort();
    onAbort?.();
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  return () => signal?.removeEventListener('abort', abort);
}

export function createRemoteReader(options = {}) {
  const configPath = options.configPath || defaultRemoteConfigPath();
  const allowTestBaseUrl = options.allowTestBaseUrl === true;
  const fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
  const now = options.now || Date.now;
  const timeoutMs = options.timeoutMs || 60000;
  const concurrency = Math.max(1, Math.min(16, options.concurrency || 6));
  const maxStagedDirs = options.maxStagedDirs || 50;
  const maxStagedBytes = options.maxStagedBytes || 256 * 1024 * 1024;
  const baseTempDir = options.tempDir || tmpdir();
  let currentManifest = null;
  const stagedDirs = new Map();
  let stagedBytes = 0;
  let closed = false;

  async function removeStagedDir(directory) {
    try {
      const actual = await realpath(directory);
      const temp = await realpath(baseTempDir);
      const rel = relative(temp, actual);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || dirname(actual).toLowerCase() !== temp.toLowerCase() || !basename(actual).startsWith(REMOTE_TEMP_PREFIX)) return;
      await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* Best-effort temp cleanup. */ }
    const bytes = stagedDirs.get(directory) || 0;
    if (stagedDirs.delete(directory)) stagedBytes = Math.max(0, stagedBytes - bytes);
  }

  async function requestBytes(url, readerToken, maxBytes, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const unlink = linkAbort(controller, signal);
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${readerToken}` },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.().catch(() => {});
        throw new RemoteExchangeError('远程服务返回重定向，已按安全策略拒绝。', 'REDIRECT');
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel?.().catch(() => {});
        throw new RemoteExchangeError(`远程拉取鉴权失败（HTTP ${response.status}），请检查本机读取凭据或设备绑定。`, 'AUTH');
      }
      if (response.status === 404 || response.status === 409 || response.status === 410) {
        await response.body?.cancel?.().catch(() => {});
        const code = response.status === 410 ? 'EXPIRED' : 'NO_BATCH';
        throw new RemoteExchangeError(
          response.status === 404
            ? '当前没有可拉取的远程分享（HTTP 404）：医院端尚未发布、已结束或授权已撤销。'
            : `远程分享已过期或批次已更换（HTTP ${response.status}），请重新获取远程清单。`,
          code,
        );
      }
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {});
        throw new RemoteExchangeError(`远程拉取失败：HTTP ${response.status}。`, 'HTTP');
      }
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw new RemoteExchangeError('远程密文超过允许的大小上限。', 'SIZE_EXCEEDED');
      }
      const chunks = [];
      let total = 0;
      if (response.body?.getReader) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => {});
              throw new RemoteExchangeError('远程密文超过允许的大小上限。', 'SIZE_EXCEEDED');
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock?.();
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        total = buffer.length;
        if (total > maxBytes) throw new RemoteExchangeError('远程密文超过允许的大小上限。', 'SIZE_EXCEEDED');
        chunks.push(buffer);
      }
      return Buffer.concat(chunks, total);
    } catch (error) {
      if (error instanceof RemoteExchangeError) throw error;
      if (error?.name === 'AbortError' || signal?.aborted) {
        throw new RemoteExchangeError('远程请求超时或已取消。', 'TIMEOUT');
      }
      throw new RemoteExchangeError('无法连接远程交换服务（TLS 校验失败、网络中断或地址不可达）。', 'NETWORK');
    } finally {
      clearTimeout(timer);
      unlink();
    }
  }

  async function status() {
    try {
      const config = await loadRemoteConfig({ configPath, allowTestBaseUrl });
      if (!config.configured) return config;
      return {
        configured: true,
        base_url: config.baseUrl,
        config_path: config.config_path,
        message: `已找到本机远程拉取配置（${config.baseUrl}）。点击“获取远程清单”读取医院端当前发布的文件。`,
      };
    } catch (error) {
      return { configured: false, config_path: configPath, message: error.message, error: true };
    }
  }

  async function fetchManifest({ signal } = {}) {
    currentManifest = null;
    const config = await loadRemoteConfig({ configPath, allowTestBaseUrl });
    if (!config.configured) return config;
    const cipher = await requestBytes(`${config.baseUrl}/manifest`, config.readerToken, MAX_MANIFEST_PLAINTEXT + 28, signal);
    const plain = decryptPayload(cipher, config.sharedKey, 'source-exchange/v1/manifest');
    if (plain.length > MAX_MANIFEST_PLAINTEXT) throw new RemoteExchangeError('远程清单明文超过 256 KiB 上限。', 'SIZE_EXCEEDED');
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
    } catch {
      throw new RemoteExchangeError('远程清单明文不是有效的 UTF-8 JSON。', 'MANIFEST_INVALID');
    }
    const manifest = validateManifest(parsed, Math.floor(now() / 1000));
    if (closed) throw new RemoteExchangeError('远程读取会话已关闭。', 'CLOSED');
    currentManifest = manifest;
    return {
      configured: true,
      session: manifest.session,
      project: manifest.project,
      environment: manifest.environment,
      namespace: manifest.namespace,
      expires_at: manifest.expiresAt,
      files: manifest.files.map(item => ({ ...item })),
    };
  }

  async function fetchFiles({ session, ids }, { signal } = {}) {
    const manifest = currentManifest;
    if (!manifest || typeof session !== 'string' || manifest.session !== session) {
      throw new RemoteExchangeError('远程清单会话已变化或尚未加载，请重新获取远程清单。', 'SESSION_MISMATCH');
    }
    if (!Array.isArray(ids) || !ids.length) throw new RemoteExchangeError('请先勾选或匹配要拉取的远程文件。', 'EMPTY_SELECTION');
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.some(id => typeof id !== 'string' || !HEX32_RE.test(id))) {
      throw new RemoteExchangeError('所选远程文件 ID 格式无效。', 'SELECTION_INVALID');
    }
    const byId = new Map(manifest.files.map(item => [item.id, item]));
    const selected = uniqueIds.map(id => {
      const item = byId.get(id);
      if (!item) throw new RemoteExchangeError('所选文件不在当前远程清单中，请重新获取清单。', 'NOT_IN_MANIFEST');
      return item;
    });
    if (selected.reduce((sum, item) => sum + item.size, 0) > MAX_TOTAL_BYTES) {
      throw new RemoteExchangeError('所选文件合计大小超过 16 MiB 上限。', 'SIZE_EXCEEDED');
    }
    if (manifest.expiresAt <= Math.floor(now() / 1000)) {
      currentManifest = null;
      throw new RemoteExchangeError('远程清单已过期，请重新获取后再拉取。', 'EXPIRED');
    }

    const selectedBytes = selected.reduce((sum, item) => sum + item.size, 0);
    const config = await loadRemoteConfig({ configPath, allowTestBaseUrl });
    if (!config.configured) throw new RemoteExchangeError('远程拉取配置已被移除，请重新配置后再拉取。', 'CONFIG_MISSING');

    // Verify all downloads in memory first so failed batches never touch disk and cleanup runs after all requests settle.
    const plains = new Array(selected.length);
    const errors = [];
    let nextIndex = 0;
    const worker = async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= selected.length) return;
        const item = selected[index];
        try {
          const url = `${config.baseUrl}/files/${manifest.session}/${item.id}`;
          const aad = `source-exchange/v1/files/${manifest.session}/${item.id}`;
          const cipher = await requestBytes(url, config.readerToken, item.size + 28, signal);
          if (cipher.length !== item.size + 28) throw new RemoteExchangeError(`远程文件密文长度与清单不符：${item.name}`, 'SIZE_MISMATCH');
          const plain = decryptPayload(cipher, config.sharedKey, aad);
          if (plain.length !== item.size) throw new RemoteExchangeError(`远程文件明文大小与清单不符：${item.name}`, 'SIZE_MISMATCH');
          const actual = createHash('sha256').update(plain).digest();
          if (!timingSafeEqual(actual, Buffer.from(item.sha256, 'hex'))) throw new RemoteExchangeError(`远程文件 SHA-256 校验失败：${item.name}`, 'HASH_MISMATCH');
          plains[index] = plain;
        } catch (error) {
          errors.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
    if (closed || currentManifest !== manifest || manifest.expiresAt <= Math.floor(now() / 1000)) {
      throw new RemoteExchangeError('拉取期间远程清单已切换或过期，本批结果未加入。', 'SESSION_MISMATCH');
    }
    if (errors.length) throw errors[0];
    if (stagedDirs.size >= maxStagedDirs || stagedBytes + selectedBytes > maxStagedBytes) {
      throw new RemoteExchangeError('本连接暂存的远程文件已达上限，请先导入后再重开插件连接。', 'STAGE_LIMIT');
    }

    let batchDir = null;
    try {
      await mkdir(baseTempDir, { recursive: true });
      batchDir = await mkdtemp(join(baseTempDir, REMOTE_TEMP_PREFIX));
      const results = [];
      for (let index = 0; index < selected.length; index++) {
        const item = selected[index];
        const itemDir = join(batchDir, String(index + 1).padStart(4, '0'));
        await mkdir(itemDir, { recursive: false });
        const filePath = join(itemDir, item.filename);
        if (basename(filePath) !== item.filename || dirname(resolve(filePath)) !== resolve(itemDir)) {
          throw new RemoteExchangeError('远程文件本地路径校验失败。', 'PATH_INVALID');
        }
        await writeFile(filePath, plains[index], { flag: 'wx' });
        results.push({ path: filePath, filename: item.filename, name: item.name, size: item.size, sha256: item.sha256 });
      }
      stagedDirs.set(batchDir, selectedBytes);
      stagedBytes += selectedBytes;
      return { session: manifest.session, items: results };
    } catch (error) {
      if (batchDir) await removeStagedDir(batchDir);
      throw error;
    }
  }

  async function sendRequest({ project, namespace, patterns }, { signal } = {}) {
    const config = await loadRemoteConfig({ configPath, allowTestBaseUrl });
    if (!config.configured) return { sent: false, configured: false, message: config.message, config_path: config.config_path };
    const normalized = validateRequestPatterns({ project, namespace, patterns });
    const expiresAt = Math.floor(now() / 1000) + 900;
    const plain = Buffer.from(JSON.stringify({
      version: 1, project: normalized.project, namespace: normalized.namespace,
      patterns: normalized.patterns, expiresAt,
    }), 'utf8');
    if (plain.length > MAX_REQUEST_PLAINTEXT) {
      throw new RemoteExchangeError('请求清单 JSON 明文超过 64 KiB 上限，请减少或缩短名称行。', 'SIZE_EXCEEDED');
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', config.sharedKey, nonce);
    cipher.setAAD(Buffer.from(`source-exchange/v1/request/${expiresAt}`, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const payload = Buffer.concat([nonce, encrypted, cipher.getAuthTag()]);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const unlink = linkAbort(controller, signal);
    try {
      const response = await fetchImpl(`${config.baseUrl}/request/${expiresAt}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${config.readerToken}`, 'Content-Type': 'application/octet-stream' },
        body: payload,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.().catch(() => {});
        throw new RemoteExchangeError('发送需求清单被拒绝：服务返回重定向。', 'REDIRECT');
      }
      if (response.status !== 201) {
        await response.body?.cancel?.().catch(() => {});
        if (response.status === 401 || response.status === 403) {
          throw new RemoteExchangeError(`发送需求清单鉴权失败（HTTP ${response.status}），请检查本机读取凭据。`, 'AUTH');
        }
        throw new RemoteExchangeError(`发送需求清单失败：HTTP ${response.status}（仅 201 视为成功）。`, 'HTTP');
      }
      await response.body?.cancel?.().catch(() => {});
      return { sent: true, configured: true, expires_at: expiresAt, count: normalized.patterns.length, bytes: payload.length };
    } catch (error) {
      if (error instanceof RemoteExchangeError) throw error;
      if (error?.name === 'AbortError' || signal?.aborted) throw new RemoteExchangeError('发送需求清单请求超时或已取消。', 'TIMEOUT');
      throw new RemoteExchangeError('发送需求清单无法连接交换服务（TLS 校验失败或网络中断）。', 'NETWORK');
    } finally {
      clearTimeout(timer);
      unlink();
    }
  }

  async function close() {
    closed = true;
    currentManifest = null;
    await Promise.allSettled([...stagedDirs.keys()].map(removeStagedDir));
  }

  return { status, fetchManifest, fetchFiles, sendRequest, close };
}
