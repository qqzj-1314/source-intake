import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { validateRemoteBasename, MAX_FILE_BYTES, MAX_TOTAL_BYTES, REMOTE_TEMP_PREFIX } from '../../../../plugin/remote-reader.mjs';
import { acquireFileLock } from './settings.mjs';
import { protectBinding } from './private-acl.mjs';

const HKDF_SALT = Buffer.from('si-v2-hkdf-salt', 'utf8');
const ROUTE_ID_RE = /^[0-9a-f]{16}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const NAME_PART_RE = /^[\p{L}\p{N}_.$@+-]+$/u;

export class RemoteV2Error extends Error {
  constructor(message, code = 'REMOTE_V2_ERROR') {
    super(message);
    this.name = 'RemoteV2Error';
    this.code = code;
  }
}

export function nameMatchesPatterns(name, patterns) {
  const clean = String(name || '').replace(/^\/+/, '').toLowerCase();
  return patterns.some(raw => {
    if (raw.endsWith('*')) {
      const prefix = raw.slice(0, -1).replace(/^\/+/, '').toLowerCase();
      return clean.startsWith(prefix);
    }
    return clean === raw.replace(/^\/+/, '').toLowerCase();
  });
}

export function defaultRemoteV2Dir() {
  return join(homedir(), '.source-intake', 'remote-v2', 'routes');
}

// Restrict file/directory ACL to current OS user (Windows icacls, POSIX chmod). Never grants other principals access.
export function restrictPrivateAcl(targetPath, isDir = false) {
  if (process.platform !== 'win32') {
    chmodSync(targetPath, isDir ? 0o700 : 0o600);
    return;
  }
  const principal = execFileSync('whoami', { encoding: 'utf8', windowsHide: true }).trim();
  if (!principal || /[\r\n]/.test(principal)) throw new RemoteV2Error('无法确定当前 Windows 用户以设置凭据目录权限。', 'ACL_FAILED');
  const grant = isDir ? `${principal}:(OI)(CI)F` : `${principal}:F`;
  try {
    execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', grant], { stdio: 'pipe', windowsHide: true });
  } catch (error) {
    // Only an absent or abnormally terminating utility qualifies. Preserve
    // ordinary access denials and never proceed without a verified ACL.
    if (error.code === 'ENOENT' || ([-1, 0xffffffff].includes(error.status) &&
        !error.stdout?.length && !error.stderr?.length)) {
      try { protectBinding(targetPath, isDir); return; } catch { /* fail closed */ }
    }
    throw new RemoteV2Error(`设置受保护 ACL 失败，已停止写入凭据文件：${basename(targetPath)}`, 'ACL_FAILED');
  }
}

export function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  if (!existsSync(dirPath)) throw new RemoteV2Error('无法创建本机配置目录。', 'CONFIG_READ');
  restrictPrivateAcl(dirPath, true);
}

export function canonicalBindingRoot(root) {
  if (typeof root !== 'string' || !root.trim()) return '';
  const abs = resolve(root.trim());
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function projectBindingsPath(configDir) {
  return join(dirname(configDir), 'project-routes.json');
}

// Config comes exclusively from local pairing. Do not follow a replaced
// profile or bindings file into another root or open a pipe as JSON.
async function localJson(file, limit) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit ||
      canonicalBindingRoot(await realpath(file)) !== canonicalBindingRoot(file)) {
    throw new RemoteV2Error('配对文件不是本机普通文件。', 'CONFIG_INVALID');
  }
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function loadProjectBindings({ configDir = defaultRemoteV2Dir() } = {}) {
  try {
    const raw = await localJson(projectBindingsPath(configDir), 16 * 1024 * 1024);
    if (!raw || raw.version !== 1 || typeof raw.bindings !== 'object' || !raw.bindings || Array.isArray(raw.bindings))
      throw new RemoteV2Error('项目路由绑定格式不可用。', 'BINDING_INVALID');
    return raw.bindings;
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new RemoteV2Error('读取项目-路由绑定文件失败，请检查文件格式。', 'BINDING_INVALID');
  }
}

export async function writePrivateFileAtomic(filePath, contentText, beforeRename) {
  ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, contentText, { mode: 0o600, flag: 'wx', flush: true });
  try {
    restrictPrivateAcl(tmp, false);
    await beforeRename?.();
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function saveProjectBindings(bindings, { configDir = defaultRemoteV2Dir(), beforeRename } = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(bindings || {})) {
    if (v && typeof v.root === 'string' && typeof v.routeId === 'string' && ROUTE_ID_RE.test(v.routeId)) {
      clean[k] = { root: v.root, routeId: v.routeId, updatedAt: Number(v.updatedAt) || Date.now() };
    }
  }
  await writePrivateFileAtomic(projectBindingsPath(configDir), JSON.stringify({ version: 1, bindings: clean }, null, 2), beforeRename);
  return clean;
}

export async function getProjectRouteBinding({ root, configDir = defaultRemoteV2Dir() } = {}) {
  const key = canonicalBindingRoot(root);
  if (!key) return null;
  const bindings = await loadProjectBindings({ configDir });
  return bindings[key] || null;
}

export async function setProjectRouteBinding({ root, routeId, configDir = defaultRemoteV2Dir(), onlyIfUnbound = false, beforeBind } = {}) {
  if (typeof root !== 'string' || !root.trim() || root.trim().length > 4096) {
    throw new RemoteV2Error('项目目录路径无效。', 'BINDING_INVALID');
  }
  const key = canonicalBindingRoot(root);
  if ((onlyIfUnbound || routeId) && (typeof routeId !== 'string' || !ROUTE_ID_RE.test(routeId))) {
    throw new RemoteV2Error('routeId 格式无效，无法绑定。', 'BINDING_INVALID');
  }
  const release = await acquireFileLock(projectBindingsPath(configDir) + '.lock', { label: '项目路由' });
  try {
    const bindings = await loadProjectBindings({ configDir });
    const previous = JSON.stringify(bindings);
    if (onlyIfUnbound && Object.hasOwn(bindings, key))
      throw new RemoteV2Error('工作区已被其他操作绑定，请重新核对。', 'PROJECT_ROUTE_MISMATCH');
    if (!routeId) {
      delete bindings[key];
      await saveProjectBindings(bindings, { configDir });
      return { root: key, routeId: null, unbound: true };
    }
    bindings[key] = { root: resolve(root.trim()), routeId, updatedAt: Date.now() };
    await saveProjectBindings(bindings, { configDir, beforeRename: async () => {
      await beforeBind?.();
      if (JSON.stringify(await loadProjectBindings({ configDir })) !== previous)
        throw new RemoteV2Error('项目路由绑定发生变化。', 'PROJECT_ROUTE_MISMATCH');
    } });
    return { ...bindings[key], unbound: false };
  } finally { await release(); }
}

export function deriveV2Key(routeKey, purpose) {
  if (!Buffer.isBuffer(routeKey) || routeKey.length !== 32 || !['req', 'res'].includes(purpose)) {
    throw new RemoteV2Error('路由密钥或密钥用途无效。', 'KEY_INVALID');
  }
  return Buffer.from(hkdfSync('sha256', routeKey, HKDF_SALT, Buffer.from(purpose, 'utf8'), 32));
}

export function sealV2(key, aad, plain) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function openV2(cipherBytes, key, aad) {
  if (!Buffer.isBuffer(cipherBytes) || cipherBytes.length <= 28) {
    throw new RemoteV2Error('远程 v2 密文长度不足，已拒绝处理。', 'CIPHER_INVALID');
  }
  const nonce = cipherBytes.subarray(0, 12);
  const tag = cipherBytes.subarray(cipherBytes.length - 16);
  const data = cipherBytes.subarray(12, cipherBytes.length - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new RemoteV2Error('远程 v2 密文认证失败：被篡改、路由密钥不符或目标/任务绑定不一致。', 'DECRYPT_FAILED');
  }
}

export function validateV2Patterns(patterns) {
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 500) {
    throw new RemoteV2Error('请提供 1 至 500 行源码名称或限定 Web 目录前缀。', 'REQUEST_INVALID');
  }
  const out = [];
  const seen = new Set();
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw || raw !== raw.trim() || raw.length > 360 || CONTROL_RE.test(raw)) {
      throw new RemoteV2Error('清单包含空白或非法字符行。', 'REQUEST_INVALID');
    }
    if (/[\\:%?#]/.test(raw) || raw.includes('..') || raw.slice(0, -1).includes('*')) {
      throw new RemoteV2Error(`清单包含非法路径字符或通配符位置错误：${raw.slice(0, 100)}`, 'REQUEST_INVALID');
    }
    const clean = raw.replace(/^\/+/, '');
    const checkSeg = (seg) => {
      if (!seg || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith(' ') || seg.length > 240 || !NAME_PART_RE.test(seg)) {
        throw new RemoteV2Error(`源码路径段不合法：${raw.slice(0, 120)}`, 'REQUEST_INVALID');
      }
    };
    if (raw.endsWith('*')) {
      const body = clean.slice(0, -1);
      const slash = body.lastIndexOf('/');
      if (slash <= 0) throw new RemoteV2Error(`通配前缀须限定在 Web 目录内：${raw}`, 'REQUEST_INVALID');
      const dir = body.slice(0, slash);
      const filePrefix = body.slice(slash + 1);
      for (const seg of dir.split('/')) checkSeg(seg);
      checkSeg(filePrefix);
    } else {
      if (!/\.(cls|csp|js|css)$/i.test(clean)) {
        throw new RemoteV2Error(`仅支持 .cls/.csp/.js/.css：${raw.slice(0, 100)}`, 'REQUEST_INVALID');
      }
      const parts = clean.split('/');
      for (const seg of parts) checkSeg(seg);
      if (clean.toLowerCase().endsWith('.cls') && parts.length !== 1) {
        throw new RemoteV2Error(`类名不能包含目录路径：${raw}`, 'REQUEST_INVALID');
      }
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(raw); }
  }
  return out;
}

function decodeRouteKey(value) {
  if (typeof value !== 'string' || !B64_32_RE.test(value)) {
    throw new RemoteV2Error('路由配置中的 routeKey 无效（应为 32 字节标准 Base64）。', 'CONFIG_INVALID');
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== 32 || buf.toString('base64') !== value) {
    throw new RemoteV2Error('路由配置中的 routeKey 无效。', 'CONFIG_INVALID');
  }
  return buf;
}

function validateProfileBaseUrl(value, allowTestBaseUrl) {
  if (typeof value !== 'string' || !value || value.endsWith('/')) {
    throw new RemoteV2Error('路由配置 baseUrl 无效或带尾斜杠。', 'CONFIG_INVALID');
  }
  let u;
  try { u = new URL(value); } catch { throw new RemoteV2Error('路由配置 baseUrl 不是有效 URL。', 'CONFIG_INVALID'); }
  if (u.username || u.password || u.search || u.hash || !/^(\/[\w.-]+)*$/.test(u.pathname) || u.pathname.includes('..')) {
    throw new RemoteV2Error('路由配置 baseUrl 不能包含账号、查询参数或不安全路径。', 'CONFIG_INVALID');
  }
  if (u.protocol === 'https:') return value;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (allowTestBaseUrl && u.protocol === 'http:' && (host === '127.0.0.1' || host === '::1' || host === 'localhost')) {
    return value;
  }
  throw new RemoteV2Error('v2 路由地址必须使用 HTTPS（仅本机回环测试允许 HTTP）。', 'CONFIG_INVALID');
}

export async function loadRouteProfiles({ configDir = defaultRemoteV2Dir(), allowTestBaseUrl = false } = {}) {
  let names;
  try {
    names = (await readdir(configDir)).filter(n => n.toLowerCase().endsWith('.json')).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new RemoteV2Error('无法读取本机 v2 路由配置目录，请检查目录权限。', 'CONFIG_READ');
  }
  const profiles = [];
  const seen = new Set();
  for (const name of names) {
    let parsed;
    try { parsed = await localJson(join(configDir, name), 128 * 1024); }
    catch { throw new RemoteV2Error(`路由配置文件不是有效 JSON：${name}`, 'CONFIG_INVALID'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 2
      || typeof parsed.routeId !== 'string' || !ROUTE_ID_RE.test(parsed.routeId)
      || typeof parsed.requesterToken !== 'string' || !TOKEN_RE.test(parsed.requesterToken)) {
      throw new RemoteV2Error(`路由配置文件字段或版本无效：${name}`, 'CONFIG_INVALID');
    }
    if (seen.has(parsed.routeId)) throw new RemoteV2Error(`存在重复 routeId 配置（${parsed.routeId}），请清理后重试。`, 'CONFIG_INVALID');
    seen.add(parsed.routeId);
    const baseUrl = validateProfileBaseUrl(parsed.baseUrl, allowTestBaseUrl);
    const routeKey = decodeRouteKey(parsed.routeKey);
    profiles.push({
      routeId: parsed.routeId, baseUrl, requesterToken: parsed.requesterToken,
      routeKey, label: typeof parsed.label === 'string' ? parsed.label.slice(0, 120) : '',
    });
  }
  return profiles;
}

function linkAbort(controller, signal) {
  const onAbort = () => controller.abort();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return () => signal?.removeEventListener('abort', onAbort);
}

function httpError(status, data) {
  const codeFromServer = typeof data?.error === 'string' ? data.error : '';
  const msg = typeof data?.message === 'string' && data.message ? data.message.slice(0, 200) : '';
  if (codeFromServer === 'ROUTE_DISABLED') return new RemoteV2Error(msg || '该路由已停用或撤销；无人值守不可用，可改用 1.2 手动模式。', 'ROUTE_DISABLED');
  if (codeFromServer === 'DEVICE_DISABLED') return new RemoteV2Error(msg || '目标院内设备已停用，请稍后再试或联系院内管理员。', 'DEVICE_DISABLED');
  if (status === 401 || status === 403) return new RemoteV2Error(msg || `远程 v2 鉴权失败（HTTP ${status}），凭据无效或已被撤销。`, 'AUTH');
  if (status === 404) return new RemoteV2Error(msg || '目标任务、设备或路由不存在（可能属于其他路由，已拒绝跨路由访问）。', 'NOT_FOUND');
  if (status === 409) return new RemoteV2Error(msg || '任务状态或内容冲突。', codeFromServer || 'CONFLICT');
  if (status === 410) return new RemoteV2Error(msg || '任务或凭据已过期。', 'EXPIRED');
  if (status === 413) return new RemoteV2Error(msg || '密文或结果超过允许大小上限。', 'SIZE_EXCEEDED');
  if (status === 429) return new RemoteV2Error(msg || '路由任务队列已满，请稍后重试。', 'QUEUE_FULL');
  return new RemoteV2Error(msg || `远程 v2 请求失败（HTTP ${status}）。`, 'HTTP');
}

async function requestRaw(url, { method = 'GET', token, body, headers = {}, jsonMode = true, maxBytes = 32 * 1024 * 1024, timeoutMs = 20000, signal }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const unlink = linkAbort(controller, signal);
  try {
    const response = await (this?.fetchImpl || globalThis.fetch)(url, {
      method,
      headers: {
        Accept: 'application/json, application/octet-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': headers['Content-Type'] || 'application/json; charset=utf-8' } : {}),
        ...headers,
      },
      body,
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      throw new RemoteV2Error('远程 v2 服务返回重定向，已按安全策略拒绝。', 'REDIRECT');
    }
    const chunks = [];
    let total = 0;
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new RemoteV2Error('远程 v2 响应超过大小上限。', 'SIZE_EXCEEDED');
    }
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new RemoteV2Error('远程 v2 响应超过大小上限。', 'SIZE_EXCEEDED');
          }
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock?.(); }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      total = buf.length;
      if (total > maxBytes) throw new RemoteV2Error('远程 v2 响应超过大小上限。', 'SIZE_EXCEEDED');
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks, total);
    if (!jsonMode) return { status: response.status, raw };
    let data = {};
    try { data = raw.length ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) : {}; }
    catch { throw new RemoteV2Error(`远程 v2 响应不是有效 JSON（HTTP ${response.status}）。`, 'HTTP'); }
    return { status: response.status, data };
  } catch (error) {
    if (error instanceof RemoteV2Error) throw error;
    if (signal?.aborted) throw new RemoteV2Error('远程 v2 本机请求已停止（不代表撤销云端任务）。', 'CANCELLED');
    if (error?.name === 'AbortError') throw new RemoteV2Error('远程 v2 请求超时。', 'TIMEOUT');
    throw new RemoteV2Error('无法连接远程 v2 交换服务（HTTPS 证书校验失败、网络中断或地址不可达）。', 'NETWORK');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

export function createRemoteV2Client(options = {}) {
  const configDir = options.configDir || defaultRemoteV2Dir();
  const allowTestBaseUrl = options.allowTestBaseUrl === true;
  const fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
  const now = options.now || Date.now;
  const timeoutMs = options.timeoutMs || 25000;
  const defaultPollMs = options.pollIntervalMs || 1500;
  const baseTempDir = options.tempDir || tmpdir();
  const maxStagedDirs = options.maxStagedDirs || 50;
  const maxStagedBytes = options.maxStagedBytes || 256 * 1024 * 1024;
  const completed = new Map();
  const pendingContexts = new Map();
  const pendingFile = options.pendingFile || join(dirname(configDir), 'remote-v2-pending-contexts.json');
  let contextsLoaded = false;
  const stagedDirs = new Map();
  let stagedBytes = 0;
  let closed = false;
  const managed = options.managed === undefined ? null : options.managed;
  if (options.managed !== undefined && (!options.managed || typeof options.managed !== 'object'
    || typeof options.managed.beforeSubmit !== 'function'
    || typeof options.managed.loadContext !== 'function'
    || typeof options.managed.persistVerified !== 'function'
    || (options.managed.validateTarget !== undefined && typeof options.managed.validateTarget !== 'function'))) {
    throw new RemoteV2Error('managed 接缝必须提供 beforeSubmit、loadContext、persistVerified 三个函数，validateTarget 可选但须为函数。', 'MANAGED_INVALID');
  }
  const managedInFlight = new Map();

  async function saveContexts() {
    try {
      const obj = Object.fromEntries(pendingContexts.entries());
      await mkdir(dirname(pendingFile), { recursive: true });
      const tmp = `${pendingFile}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tmp, JSON.stringify(obj), { mode: 0o600 });
      await rename(tmp, pendingFile);
    } catch { /* In-memory context still protects this process. */ }
  }

  async function ensureContextsLoaded() {
    if (contextsLoaded) return;
    contextsLoaded = true;
    try {
      const raw = JSON.parse(await readFile(pendingFile, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v.namespace === 'string' && Array.isArray(v.patterns) && typeof v.deviceId === 'string') {
            pendingContexts.set(k, v);
          }
        }
      }
    } catch { /* No journal yet. */ }
  }

  const reqRaw = (url, opts) => requestRaw.call({ fetchImpl }, url, opts);

  async function profiles() {
    // An Orca operation pins its already validated local profiles. The Worker
    // checks the live pairing again before every consequential transition.
    if (options.profileSnapshot) return options.profileSnapshot;
    return loadRouteProfiles({ configDir, allowTestBaseUrl });
  }

  async function findProfile(routeId) {
    if (typeof routeId !== 'string' || !ROUTE_ID_RE.test(routeId)) {
      throw new RemoteV2Error('routeId 格式无效。', 'ROUTE_INVALID');
    }
    const list = await profiles();
    const p = list.find(item => item.routeId === routeId);
    if (!p) throw new RemoteV2Error(`本机未配置路由 ${routeId} 的凭据。请由授权管理员签发后放入 ~/.source-intake/remote-v2/routes/。`, 'CONFIG_MISSING');
    return p;
  }

  async function getJson(p, suffix, { method = 'GET', body, signal } = {}) {
    const { status, data } = await reqRaw(p.baseUrl + suffix, {
      method, token: p.requesterToken, body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs, signal, maxBytes: 2 * 1024 * 1024,
    });
    if (status < 200 || status >= 300) throw httpError(status, data);
    return data;
  }

  function publicRouteSummary(data) {
    return {
      status: data.route.status, routeId: data.route.routeId, hospital: data.route.hospital, campus: data.route.campus,
      environment: data.route.environment, namespace: data.route.namespace, label: data.route.label,
      alias: data.route.alias || '', standardName: data.route.standardName || data.route.hospital,
      ...((data.route.disabled || (typeof data.route.status === 'string' && data.route.status !== 'active'))
        ? { disabled: true } : {}),
      policySha256: data.route.policySha256, online: data.online === true, devices: data.devices,
      serverTime: data.serverTime,
    };
  }

  async function status({ routeId, signal } = {}) {
    let list;
    try { list = await profiles(); }
    catch (error) { return { configured: false, routes: [], error: true, message: error.message }; }
    if (routeId) {
      const p = list.find(item => item.routeId === routeId);
      if (!p) return { configured: false, routeId, message: '未找到该路由的本机请求凭据配置。' };
      try {
        const data = await getJson(p, '/route', { signal });
        if (data?.route?.routeId !== p.routeId) throw new RemoteV2Error('本机配对路由与返回目标不符。', 'ROUTE_MISMATCH');
        return { configured: true, ...publicRouteSummary(data) };
      } catch (error) {
        return { configured: true, routeId, online: false, error: true, code: error.code || 'ERROR', message: error.message };
      }
    }
    if (!list.length) {
      return { configured: false, routes: [], message: `未配置 v2 路由凭据。请将管理员签发的路由 JSON 放入 ${configDir}（密钥只存本机服务端，不进入面板页面）。` };
    }
    const routes = await Promise.all(list.map(async p => {
      try {
        const data = await getJson(p, '/route', { signal });
        if (data?.route?.routeId !== p.routeId) throw new RemoteV2Error('本机配对路由与返回目标不符。', 'ROUTE_MISMATCH');
        return { configured: true, ...publicRouteSummary(data) };
      } catch (error) {
        return { configured: true, routeId: p.routeId, label: p.label, online: false, error: true, code: error.code || 'ERROR', message: error.message };
      }
    }));
    return { configured: true, routes, config_dir: configDir };
  }

  async function requireManagedBinding(projectRoot, routeId) {
    if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
      throw new RemoteV2Error('受管提交必须提供非空 projectRoot，且该目录已精确绑定所选路由。', 'PROJECT_ROUTE_MISMATCH');
    }
    // A standalone paired read is scoped to a case, even before it has a
    // project. Only the Worker can provide this signed, read-only binding.
    const binding = managed.readCaseBinding
      ? await managed.readCaseBinding()
      : await getProjectRouteBinding({ root: projectRoot, configDir });
    if (!binding || binding.routeId !== routeId || canonicalBindingRoot(binding.root) !== canonicalBindingRoot(projectRoot)
        || (managed.readCaseBinding && !HEX64_RE.test(binding.signature))) {
      throw new RemoteV2Error('当前项目目录未精确绑定所选路由（未绑定、错路由或绑定已变更），已拒绝受管操作。', 'PROJECT_ROUTE_MISMATCH');
    }
    return binding;
  }

  function sameBindingRecord(a, b) {
    return Boolean(a && b) && a.routeId === b.routeId && a.root === b.root && a.updatedAt === b.updatedAt && a.signature === b.signature;
  }

  function assertManagedRouteDevice(info, routeId, deviceId, { requireOnline = false } = {}) {
    if (info?.route?.routeId !== routeId || !info?.route?.namespace) {
      throw new RemoteV2Error('路由状态返回的 routeId 与所选路由不符，已拒绝提交。', 'ROUTE_MISMATCH');
    }
    if (info.route.disabled || (typeof info.route.status === 'string' && info.route.status !== 'active')) {
      throw new RemoteV2Error('该路由已停用或撤销，已拒绝受管提交。', 'ROUTE_DISABLED');
    }
    const device = (info.devices || []).find(d => d.deviceId === deviceId);
    if (!device) throw new RemoteV2Error('目标设备不属于该路由或已被撤销。', 'DEVICE_NOT_FOUND');
    if (device.disabled) throw new RemoteV2Error('目标院内设备已被停用，不能提交任务。', 'DEVICE_DISABLED');
    if (requireOnline && !device.online) {
      throw new RemoteV2Error('目标院内设备当前离线，受管提交要求设备在线，已拒绝提交。', 'DEVICE_OFFLINE');
    }
    return device;
  }

  async function assertManagedContextUsable(context, last, routeId, taskId) {
    if (!context || typeof context !== 'object' || Array.isArray(context)
      || context.routeId !== routeId || context.taskId !== taskId
      || typeof context.deviceId !== 'string' || context.deviceId !== last.deviceId
      || typeof context.namespace !== 'string' || !context.namespace
      || !Number.isSafeInteger(context.expiresAt) || context.expiresAt !== last.expiresAt
      || typeof context.projectRoot !== 'string' || !context.projectRoot.trim()
      || (last.namespace !== undefined && String(last.namespace).toUpperCase() !== context.namespace.toUpperCase())) {
      throw new RemoteV2Error('受管持久上下文缺失或路由/任务/设备/命名空间/过期时间不匹配，已拒绝下载与确认。', 'REQUEST_CONTEXT_MISSING');
    }
    try {
      const clean = validateV2Patterns(context.patterns);
      if (clean.length !== context.patterns.length) throw new Error('duplicate patterns');
    } catch {
      throw new RemoteV2Error('受管持久上下文的 patterns 无效，已拒绝下载与确认。', 'REQUEST_CONTEXT_MISSING');
    }
    await requireManagedBinding(context.projectRoot, routeId);
  }

  async function assertManagedRouteNamespace(p, routeId, namespace, signal) {
    const info = await getJson(p, '/route', { signal });
    if (info?.route?.routeId !== routeId || !info?.route?.namespace
      || String(info.route.namespace).toUpperCase() !== String(namespace).toUpperCase()) {
      throw new RemoteV2Error('受管上下文的命名空间与当前路由不符，已拒绝下载与确认。', 'REQUEST_CONTEXT_MISSING');
    }
    if (info.route.disabled || (typeof info.route.status === 'string' && info.route.status !== 'active')) {
      throw new RemoteV2Error('该路由已停用或撤销，已拒绝下载与确认。', 'ROUTE_DISABLED');
    }
    return info;
  }

  async function submitTask({ routeId, deviceId, patterns, timeoutSeconds = 900, projectRoot, signal } = {}) {
    const p = await findProfile(routeId);
    let initialBinding = null;
    if (managed) initialBinding = await requireManagedBinding(projectRoot, routeId);
    else if (projectRoot !== undefined && projectRoot !== null && projectRoot !== '') {
      const binding = await getProjectRouteBinding({ root: projectRoot, configDir });
      if (binding && binding.routeId !== routeId) {
        throw new RemoteV2Error(
          `当前项目目录已绑定路由 ${binding.routeId}，与所选路由 ${routeId} 不一致；为防止跨医院/跨环境串院已阻止提交，请先切换绑定或改选绑定路由。`,
          'PROJECT_ROUTE_MISMATCH');
      }
    }
    if (typeof deviceId !== 'string' || !HEX32_RE.test(deviceId)) {
      throw new RemoteV2Error('请选择目标院内设备（deviceId 无效）。', 'DEVICE_INVALID');
    }
    const cleanPatterns = validateV2Patterns(patterns);
    const info = await getJson(p, '/route', { signal });
    let device;
    if (managed) {
      device = assertManagedRouteDevice(info, routeId, deviceId, { requireOnline: true });
    } else {
      if (info?.route?.routeId !== routeId || !info?.route?.namespace) {
        throw new RemoteV2Error('路由状态返回的 routeId 与所选路由不符，已拒绝提交。', 'ROUTE_MISMATCH');
      }
      device = (info.devices || []).find(d => d.deviceId === deviceId);
      if (!device) throw new RemoteV2Error('目标设备不属于该路由或已被撤销。', 'DEVICE_NOT_FOUND');
      if (device.disabled) throw new RemoteV2Error('目标院内设备已被停用，不能提交任务。', 'DEVICE_DISABLED');
    }
    const ttl = Number.isFinite(timeoutSeconds) ? Math.min(1800, Math.max(60, Math.round(timeoutSeconds))) : 900;
    const taskId = randomBytes(16).toString('hex');
    const expiresAt = Math.floor(now() / 1000) + ttl;
    const plain = Buffer.from(JSON.stringify({
      version: 2, kind: 'request', routeId, deviceId, taskId, namespace: info.route.namespace,
      patterns: cleanPatterns, expiresAt, nonce: randomBytes(12).toString('hex'),
    }), 'utf8');
    if (plain.length > 512 * 1024) throw new RemoteV2Error('请求清单超过 512 KiB 上限，请减少行数。', 'SIZE_EXCEEDED');
    const reqKey = deriveV2Key(p.routeKey, 'req');
    const cipher = sealV2(reqKey, `si-v2/req/${routeId}/${deviceId}/${taskId}`, plain);
    // Cloud receives ciphertext + non-secret envelope numbers only; no plaintext filename/pattern list leaves this process.
    const meta = { deviceId, expiresAt, requestSha256: createHash('sha256').update(cipher).digest('hex') };
    const body = Buffer.concat([Buffer.from(JSON.stringify(meta) + '\n', 'utf8'), cipher]);
    let context = null;
    if (managed) {
      context = {
        routeId, deviceId, taskId, namespace: info.route.namespace,
        patterns: [...cleanPatterns], expiresAt, projectRoot: resolve(projectRoot.trim()),
      };
      const routeSummary = publicRouteSummary(info);
      await managed.beforeSubmit({ ...context, patterns: [...context.patterns] }, routeSummary);
      const afterHookBinding = await requireManagedBinding(context.projectRoot, routeId);
      if (!sameBindingRecord(initialBinding, afterHookBinding)) {
        throw new RemoteV2Error('提交过程中项目-路由绑定记录已变更，已拒绝提交。', 'PROJECT_ROUTE_MISMATCH');
      }
      const latestInfo = await getJson(p, '/route', { signal });
      const latestSummary = publicRouteSummary(latestInfo);
      if (latestInfo?.route?.namespace !== context.namespace) {
        throw new RemoteV2Error('提交前路由命名空间发生变化，已拒绝提交。', 'ROUTE_MISMATCH');
      }
      assertManagedRouteDevice(latestInfo, routeId, deviceId, { requireOnline: true });
      if (latestSummary.hospital !== routeSummary.hospital
        || latestSummary.standardName !== routeSummary.standardName
        || latestSummary.campus !== routeSummary.campus
        || latestSummary.environment !== routeSummary.environment
        || latestSummary.policySha256 !== routeSummary.policySha256) {
        throw new RemoteV2Error('提交前路由医院/标准名/院区/环境或策略摘要发生变化，已拒绝提交。', 'ROUTE_MISMATCH');
      }
      const finalBinding = await requireManagedBinding(context.projectRoot, routeId);
      if (!sameBindingRecord(initialBinding, finalBinding)) {
        throw new RemoteV2Error('最终路由复核期间项目-路由绑定记录已变更，已拒绝提交。', 'PROJECT_ROUTE_MISMATCH');
      }
      if (typeof managed.validateTarget === 'function') {
        await managed.validateTarget({ ...context, patterns: [...context.patterns] }, latestSummary);
      }
    }
    const { status: httpStatus, data } = await reqRaw(`${p.baseUrl}/tasks/${taskId}`, {
      method: 'PUT', token: p.requesterToken, body, headers: { 'Content-Type': 'application/octet-stream' },
      timeoutMs, signal, maxBytes: 2 * 1024 * 1024,
    });
    if (httpStatus !== 201 && httpStatus !== 200) throw httpError(httpStatus, data);
    if (data.taskId !== taskId || (managed && (data.expiresAt !== expiresAt ||
        (data.routeId !== undefined && data.routeId !== routeId) ||
        (data.deviceId !== undefined && data.deviceId !== deviceId)))) {
      throw new RemoteV2Error('远程返回的任务标识与提交不符。', 'TASK_CONFLICT');
    }
    if (!managed) {
      await ensureContextsLoaded();
      pendingContexts.set(`${routeId}:${taskId}`, {
        routeId, deviceId, namespace: info.route.namespace, patterns: cleanPatterns, expiresAt,
      });
      await saveContexts();
    }
    return {
      taskId, routeId, deviceId, status: data.status || 'queued', expiresAt: data.expiresAt || expiresAt,
      deviceOnline: device.online,
      warning: device.online ? '' : '目标院内设备当前离线，任务已限时排队；到期未完成将自动超时清理。',
    };
  }

  async function getTaskStatus({ routeId, taskId, signal } = {}) {
    const p = await findProfile(routeId);
    if (typeof taskId !== 'string' || !HEX32_RE.test(taskId)) throw new RemoteV2Error('taskId 格式无效。', 'TASK_INVALID');
    return getJson(p, `/tasks/${taskId}`, { signal });
  }

  async function removeStagedDir(directory) {
    try {
      const actual = await realpath(directory);
      const temp = await realpath(baseTempDir);
      const rel = relative(temp, actual);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || dirname(actual).toLowerCase() !== temp.toLowerCase() || !basename(actual).startsWith(REMOTE_TEMP_PREFIX)) return;
      await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* Best-effort cleanup. */ }
    const bytes = stagedDirs.get(directory) || 0;
    if (stagedDirs.delete(directory)) stagedBytes = Math.max(0, stagedBytes - bytes);
  }

  async function stageFiles(files) {
    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    if (stagedDirs.size >= maxStagedDirs || stagedBytes + totalBytes > maxStagedBytes) {
      throw new RemoteV2Error('本连接暂存的远程文件已达上限，请先导入或重开插件连接。', 'STAGE_LIMIT');
    }
    let batchDir = null;
    try {
      await mkdir(baseTempDir, { recursive: true });
      batchDir = await mkdtemp(join(baseTempDir, REMOTE_TEMP_PREFIX));
      const items = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const itemDir = join(batchDir, String(i + 1).padStart(4, '0'));
        await mkdir(itemDir, { recursive: false });
        const filePath = join(itemDir, f.filename);
        if (basename(filePath) !== f.filename || dirname(resolve(filePath)) !== resolve(itemDir)) {
          throw new RemoteV2Error('远程文件本地路径校验失败。', 'PATH_INVALID');
        }
        await writeFile(filePath, f.plain, { flag: 'wx' });
        items.push({ path: filePath, filename: f.filename, name: f.name, size: f.size, sha256: f.sha256 });
      }
      stagedDirs.set(batchDir, totalBytes);
      stagedBytes += totalBytes;
      return items;
    } catch (error) {
      if (batchDir) await removeStagedDir(batchDir);
      throw error;
    }
  }

  async function downloadVerifyStage(p, taskInfo, context, signal) {
    const { status: httpStatus, raw } = await reqRaw(`${p.baseUrl}/tasks/${taskInfo.taskId}/result`, {
      token: p.requesterToken, timeoutMs, signal, maxBytes: 24 * 1024 * 1024, jsonMode: false,
    });
    if (httpStatus !== 200) throw httpError(httpStatus, (() => { try { return JSON.parse(raw.toString('utf8')); } catch { return {}; } })());
    const expectedCipherSha = taskInfo.resultSha256;
    if (typeof expectedCipherSha !== 'string' || !HEX64_RE.test(expectedCipherSha)
      || !timingSafeEqual(createHash('sha256').update(raw).digest(), Buffer.from(expectedCipherSha, 'hex'))) {
      throw new RemoteV2Error('下载的结果密文传输摘要与任务状态摘要不一致，已拒绝使用。', 'HASH_MISMATCH');
    }
    const routeId = taskInfo.routeId;
    const deviceId = taskInfo.deviceId;
    const taskId = taskInfo.taskId;
    const resKey = deriveV2Key(p.routeKey, 'res');
    const plainBuf = openV2(raw, resKey, `si-v2/res/${routeId}/${deviceId}/${taskId}`);
    let value;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plainBuf)); }
    catch { throw new RemoteV2Error('结果密文解密后不是有效 UTF-8 JSON。', 'RESULT_INVALID'); }
    if (!value || typeof value !== 'object' || value.version !== 2 || value.kind !== 'result'
      || value.routeId !== routeId || value.deviceId !== deviceId || value.taskId !== taskId
      || typeof value.namespace !== 'string' || value.namespace.toUpperCase() !== context.namespace.toUpperCase()
      || (managed && value.ok !== (taskInfo.status === 'succeeded'))
      || typeof value.ok !== 'boolean' || !Array.isArray(value.files)) {
      throw new RemoteV2Error('结果明文来源、目标设备、命名空间、任务绑定或格式与本次请求不符，已拒绝处理。', 'RESULT_INVALID');
    }
    if (!value.ok) {
      if (value.files.length !== 0) throw new RemoteV2Error('失败结果不应携带文件。', 'RESULT_INVALID');
      return { ok: false, error: typeof value.error === 'string' ? value.error.slice(0, 500) : '院内导出失败', errorCode: value.errorCode || 'REMOTE_FAILED', filesMeta: [], items: [], prepared: [], totalBytes: 0 };
    }
    if (!value.files.length || value.files.length > 2000) throw new RemoteV2Error('成功结果的文件列表为空或超限。', 'RESULT_INVALID');
    const names = new Set();
    let total = 0;
    const prepared = [];
    for (const item of value.files) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string') throw new RemoteV2Error('结果文件条目格式无效。', 'RESULT_INVALID');
      const filename = validateRemoteBasename(item.name);
      if (!nameMatchesPatterns(item.name, context.patterns)) {
        throw new RemoteV2Error(`结果包含本次请求清单之外的文件（超出文件范围），已拒绝整批：${item.name.slice(0, 120)}`, 'OUT_OF_REQUEST_SCOPE');
      }
      const key = item.name.replace(/^\/+/, '').toLowerCase();
      if (names.has(key)) throw new RemoteV2Error('结果中存在重复文件路径，已拒绝整批。', 'RESULT_INVALID');
      names.add(key);
      if (!Number.isSafeInteger(item.size) || item.size < 1 || item.size > MAX_FILE_BYTES) {
        throw new RemoteV2Error(`结果文件大小超出限制：${item.name}`, 'SIZE_EXCEEDED');
      }
      if (typeof item.sha256 !== 'string' || !HEX64_RE.test(item.sha256) || typeof item.data !== 'string') {
        throw new RemoteV2Error('结果文件摘要或数据格式无效。', 'RESULT_INVALID');
      }
      total += item.size;
      if (total > MAX_TOTAL_BYTES) throw new RemoteV2Error('结果合计超过 16 MiB 上限。', 'SIZE_EXCEEDED');
      const buf = Buffer.from(item.data, 'base64');
      if (buf.toString('base64') !== item.data || buf.length !== item.size) {
        throw new RemoteV2Error(`结果文件大小与声明不符：${item.name}`, 'SIZE_MISMATCH');
      }
      if (!timingSafeEqual(createHash('sha256').update(buf).digest(), Buffer.from(item.sha256, 'hex'))) {
        throw new RemoteV2Error(`结果文件 SHA-256 校验失败：${item.name}`, 'HASH_MISMATCH');
      }
      prepared.push({ name: item.name, filename, size: item.size, sha256: item.sha256, plain: buf });
    }
    const items = managed ? [] : await stageFiles(prepared);
    return {
      ok: true, error: null, errorCode: null,
      filesMeta: prepared.map(f => ({ name: f.name, filename: f.filename, size: f.size, sha256: f.sha256 })),
      items, prepared, totalBytes: total,
    };
  }

  async function ackTask(p, taskId, signal, deviceId) {
    try {
      const receipt = await getJson(p, `/tasks/${taskId}/ack`, { method: 'POST', body: {}, signal });
      if (!managed) return true;
      if (receipt?.taskId !== taskId) return false;
      if (receipt?.routeId !== undefined && receipt.routeId !== p.routeId) return false;
      if (receipt?.deviceId !== undefined && receipt.deviceId !== deviceId) return false;
      return receipt?.ok !== false && receipt?.confirmed !== false && receipt?.status === 'confirmed';
    } catch { return false; }
  }

  async function finishTask(p, taskInfo, context, signal) {
    const key = `${taskInfo.routeId}:${taskInfo.taskId}`;
    const verified = await downloadVerifyStage(p, taskInfo, context, signal);
    if (managed) {
      await managed.persistVerified({
        context, ok: verified.ok, error: verified.error, errorCode: verified.errorCode,
        files: verified.ok ? verified.prepared : [],
      });
    }
    let confirmed = false;
    if (managed) {
      let targetValid = !closed && !signal?.aborted;
      if (targetValid) {
        try {
          const binding = await requireManagedBinding(context.projectRoot, taskInfo.routeId);
          targetValid = Boolean(!closed && !signal?.aborted && binding && binding.routeId === taskInfo.routeId
            && canonicalBindingRoot(binding.root) === canonicalBindingRoot(context.projectRoot));
        } catch { targetValid = false; }
      }
      if (targetValid && managed.beforeAck) {
        try { await managed.beforeAck(); }
        catch { targetValid = false; }
      }
      if (targetValid && !closed && !signal?.aborted) confirmed = await ackTask(p, taskInfo.taskId, signal, taskInfo.deviceId);
    } else {
      confirmed = await ackTask(p, taskInfo.taskId, signal);
      pendingContexts.delete(key);
      await saveContexts();
    }
    const result = {
      done: true, taskId: taskInfo.taskId, routeId: taskInfo.routeId, deviceId: taskInfo.deviceId,
      status: taskInfo.status, ok: verified.ok, error: verified.error, errorCode: verified.errorCode,
      files: verified.filesMeta, items: managed ? [] : verified.items, confirmed,
      warning: confirmed ? '' : managed
        ? '文件已完成校验与受管持久化，但云端确认回执未成功；请勿假定已清理或盲目重提，需按任务状态对账。'
        : '文件已完成校验并暂存，但云端确认清理未成功；云端密文会在保留期届满后自动清理。',
    };
    while (completed.size >= 32) completed.delete(completed.keys().next().value);
    completed.set(key, result);
    return result;
  }

  async function waitTask({ routeId, taskId, waitMs = 20000, pollIntervalMs, signal } = {}) {
    if (closed) throw new RemoteV2Error('远程 v2 会话已关闭。', 'CLOSED');
    const intervalMs = pollIntervalMs || defaultPollMs;
    const key = `${routeId}:${taskId}`;
    const cached = completed.get(key);
    if (cached) return { ...cached, cached: true };
    if (!managed) await ensureContextsLoaded();
    const p = await findProfile(routeId);
    if (typeof taskId !== 'string' || !HEX32_RE.test(taskId)) throw new RemoteV2Error('taskId 格式无效。', 'TASK_INVALID');
    const sliceMs = Math.max(0, Math.min(Number(waitMs) || 0, 60000));
    const deadline = Date.now() + sliceMs;
    let last = null;
    for (;;) {
      if (signal?.aborted) throw new RemoteV2Error('远程 v2 本机等待已停止（不代表撤销云端任务）。', 'CANCELLED');
      last = await getJson(p, `/tasks/${taskId}`, { signal });
      if (managed?.validateStatus) await managed.validateStatus(last);
      if (last.routeId !== routeId || last.taskId !== taskId) {
        throw new RemoteV2Error('远程返回的任务归属不符，已拒绝继续跟踪（防串单保护）。', 'TASK_CONFLICT');
      }
      if (last.status === 'succeeded' || last.status === 'failed') {
        if (last.hasResult) {
          if (managed) {
            let inflight = managedInFlight.get(key);
            if (!inflight) {
              inflight = (async () => {
                const doneNow = completed.get(key);
                if (doneNow) return { ...doneNow, cached: true };
                const saved = await managed.loadContext({ routeId, taskId });
                await assertManagedContextUsable(saved, last, routeId, taskId);
                const latestInfo = await assertManagedRouteNamespace(p, routeId, saved.namespace, signal);
                const device = (latestInfo.devices || []).find(d => d.deviceId === saved.deviceId);
                if (!device) throw new RemoteV2Error('目标设备已不存在或已撤销，已拒绝下载结果。', 'DEVICE_NOT_FOUND');
                if (device.disabled) throw new RemoteV2Error('目标院内设备已停用，已拒绝下载结果。', 'DEVICE_DISABLED');
                if (typeof managed.validateTarget === 'function') {
                  await managed.validateTarget({ ...saved, patterns: [...saved.patterns] }, publicRouteSummary(latestInfo));
                }
                return finishTask(p, last, saved, signal);
              })().finally(() => { managedInFlight.delete(key); });
              managedInFlight.set(key, inflight);
            }
            return inflight;
          }
          const context = pendingContexts.get(key);
          if (!context || context.routeId !== routeId || context.deviceId !== last.deviceId || context.expiresAt !== last.expiresAt) {
            throw new RemoteV2Error('本机缺少该任务匹配的原始请求上下文（目标设备/截止时间不符或非本会话提交），已拒绝盲收结果；请重新提交任务。', 'REQUEST_CONTEXT_MISSING');
          }
          return await finishTask(p, last, context, signal);
        }
        return { done: true, ok: false, taskId, routeId, status: last.status, error: '任务结果已不可用或已被清理，请重新提交。', items: [], confirmed: false };
      }
      if (last.status === 'expired') {
        if (!managed) {
          pendingContexts.delete(key);
          await saveContexts();
        }
        return { done: true, ok: false, expired: true, taskId, routeId, status: 'expired', items: [], confirmed: true, error: '任务已超时或结果保留期已过并被云端清理（院内设备离线或执行超时），未写入任何项目。' };
      }
      if (last.status === 'confirmed') {
        return { done: true, ok: false, taskId, routeId, status: 'confirmed', items: [], confirmed: true, error: '该任务结果已被确认清理，如需源码请重新提交任务。' };
      }
      if (last.status === 'cancelled') {
        if (!managed) {
          pendingContexts.delete(key);
          await saveContexts();
        }
        return { done: true, ok: false, cancelled: true, taskId, routeId, status: 'cancelled', items: [], confirmed: false, error: '任务已被云端取消清理（可能因提交凭据停用/撤销或管理员取消），未写入业务项目。' };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          done: false, taskId, routeId, status: last.status, deviceOnline: Boolean(last.deviceOnline), expiresAt: last.expiresAt,
          message: last.deviceOnline
            ? (last.status === 'leased' ? '院内设备已领取任务，正在读取与加密…' : '任务排队中…')
            : '院内设备当前离线，任务正在限时排队等待…',
        };
      }
      await new Promise(resolve => {
        const t = setTimeout(done, Math.min(intervalMs, remaining));
        t.unref?.();
        function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
        if (signal) signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  async function cancelTask({ routeId, taskId } = {}) {
    const p = await findProfile(routeId);
    return getJson(p, `/tasks/${taskId}/cancel`, { method: 'POST', body: {} });
  }

  async function close() {
    closed = true;
    completed.clear();
    await Promise.allSettled([...stagedDirs.keys()].map(removeStagedDir));
  }

  return { status, submitTask, getTaskStatus, waitTask, cancelTask, close, configDir, findProfile };
}
