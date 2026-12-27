// 2.1 hospital administration on plugin backend. Admin token, issuer private key, routeKey and requesterToken NEVER leave this module.
import { createCipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  RemoteV2Error, defaultRemoteV2Dir, loadRouteProfiles, writePrivateFileAtomic, ensurePrivateDir,
  getProjectRouteBinding, setProjectRouteBinding, loadProjectBindings,
} from './remote-v2-client.mjs';

const WRAP_SALT = Buffer.from('si-v21-grant-hkdf-salt', 'utf8');
const GRANT_MAGIC = Buffer.from('SI21GRANT', 'utf8');
const X_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const ED_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const APP_ID_RE = /^[0-9a-f]{24}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ADMIN_TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/;

export function defaultAdminConfigPath(configDir = defaultRemoteV2Dir()) {
  return process.env.SI_REMOTE_V2_ADMIN_CONFIG || join(dirname(configDir), 'admin.json');
}

function rawKeyToPrivate(raw32, kind) {
  const prefix = kind === 'x25519' ? X_PKCS8_PREFIX : ED_PKCS8_PREFIX;
  return createPrivateKey({ key: Buffer.concat([prefix, raw32]), format: 'der', type: 'pkcs8' });
}

function rawKeyToPublic(raw32, kind) {
  const prefix = kind === 'x25519' ? X_SPKI_PREFIX : ED_SPKI_PREFIX;
  return createPublicKey({ key: Buffer.concat([prefix, raw32]), format: 'der', type: 'spki' });
}

function decodeRaw32B64(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new RemoteV2Error(`${label} 须为 32 字节标准 Base64。`, 'ADMIN_KEY_INVALID');
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== 32 || buf.toString('base64') !== value) {
    throw new RemoteV2Error(`${label} 长度或编码无效。`, 'ADMIN_KEY_INVALID');
  }
  return buf;
}

export function generateIssuerKeyPair() {
  const pair = generateKeyPairSync('ed25519');
  const privRaw = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pubRaw = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { issuerPrivateKey: privRaw.toString('base64'), issuerPublicKey: pubRaw.toString('base64') };
}

export function issuerPublicKeyFromPrivate(issuerPrivateKeyB64) {
  const privRaw = decodeRaw32B64(issuerPrivateKeyB64, '签发私钥');
  const pub = createPublicKey(rawKeyToPrivate(privRaw, 'ed25519')).export({ format: 'der', type: 'spki' }).subarray(-32);
  return pub.toString('base64');
}

export function grantAad(appId, routeId, deviceId, policySha256, approvalId) {
  return `si-v21/grant/${appId}/${routeId}/${deviceId}/${policySha256}/${approvalId}`;
}

export function sealGrantForDevice({ devicePkB64, issuerPrivateKeyB64, aad, payload }) {
  const devicePkRaw = decodeRaw32B64(devicePkB64, '设备封装公钥');
  const issuerPrivRaw = decodeRaw32B64(issuerPrivateKeyB64, '签发私钥');
  const issuerPrivObj = rawKeyToPrivate(issuerPrivRaw, 'ed25519');
  const issuerPubRaw = createPublicKey(issuerPrivObj).export({ format: 'der', type: 'spki' }).subarray(-32);

  const eph = generateKeyPairSync('x25519');
  const epkRaw = eph.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: rawKeyToPublic(devicePkRaw, 'x25519') });
  const info = Buffer.concat([Buffer.from('si-v21-grant-wrap/', 'utf8'), createHash('sha256').update(Buffer.concat([epkRaw, devicePkRaw])).digest()]);
  const wrapKey = Buffer.from(hkdfSync('sha256', shared, WRAP_SALT, info, 32));

  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', wrapKey, nonce);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const cipherBlob = Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
  const sig = sign(null, Buffer.concat([GRANT_MAGIC, Buffer.from(aad, 'utf8'), createHash('sha256').update(cipherBlob).digest()]), issuerPrivObj);
  return {
    alg: 'X25519-HKDF-SHA256-AESGCM', epk: epkRaw.toString('base64'), cipher: cipherBlob.toString('base64'),
    sig: sig.toString('base64'), issuerPk: issuerPubRaw.toString('base64'), aad,
    agentTokenSha256: createHash('sha256').update(String(payload.agentToken || ''), 'utf8').digest('hex'),
  };
}

function validateAdminBaseUrl(value, allowTestBaseUrl) {
  if (typeof value !== 'string' || !value || value.endsWith('/')) {
    throw new RemoteV2Error('管理配置 baseUrl 无效或带尾斜杠。', 'ADMIN_CONFIG_INVALID');
  }
  let u;
  try { u = new URL(value); } catch { throw new RemoteV2Error('管理配置 baseUrl 不是有效 URL。', 'ADMIN_CONFIG_INVALID'); }
  if (u.username || u.password || u.search || u.hash || !/^(\/[\w.-]+)*$/.test(u.pathname) || u.pathname.includes('..')) {
    throw new RemoteV2Error('管理配置 baseUrl 路径非法。', 'ADMIN_CONFIG_INVALID');
  }
  if (u.protocol === 'https:') return value;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (allowTestBaseUrl && u.protocol === 'http:' && (host === '127.0.0.1' || host === '::1' || host === 'localhost')) return value;
  throw new RemoteV2Error('管理端地址必须使用 HTTPS（仅本机回环测试允许 HTTP）。', 'ADMIN_CONFIG_INVALID');
}

export function createRemoteV2Admin(options = {}) {
  const configDir = options.configDir || defaultRemoteV2Dir();
  const adminConfigPath = options.adminConfigPath || defaultAdminConfigPath(configDir);
  const inlineConfig = options.adminConfig || null;
  const allowTestBaseUrl = options.allowTestBaseUrl === true;
  const fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs || 30000;
  const agentVersion = options.agentVersion || '2.1.0';

  async function loadAdminConfig() {
    let raw = inlineConfig;
    if (!raw) {
      try {
        raw = JSON.parse(await readFile(adminConfigPath, 'utf8'));
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw new RemoteV2Error(`读取本机管理配置 admin.json 失败：${error.message || error}`, 'ADMIN_CONFIG_INVALID');
      }
    }
    if (!raw || typeof raw !== 'object' || raw.version !== 1) {
      throw new RemoteV2Error('管理配置 admin.json 格式无效（需要 version=1 对象）。', 'ADMIN_CONFIG_INVALID');
    }
    const baseUrl = validateAdminBaseUrl(raw.baseUrl, allowTestBaseUrl);
    if (typeof raw.adminToken !== 'string' || !ADMIN_TOKEN_RE.test(raw.adminToken)) {
      throw new RemoteV2Error('管理配置中的 adminToken 格式无效。', 'ADMIN_CONFIG_INVALID');
    }
    const issuerPrivateKey = decodeRaw32B64(raw.issuerPrivateKey, 'issuerPrivateKey').toString('base64');
    const issuerPublicKey = issuerPublicKeyFromPrivate(issuerPrivateKey);
    if (raw.issuerPublicKey && raw.issuerPublicKey !== issuerPublicKey) {
      throw new RemoteV2Error('admin.json 中 issuerPublicKey 与 issuerPrivateKey 不匹配。', 'ADMIN_CONFIG_INVALID');
    }
    return { baseUrl, adminToken: raw.adminToken, issuerPrivateKey, issuerPublicKey };
  }

  async function apiCall(cfg, method, suffix, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetchImpl(cfg.baseUrl + suffix, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${cfg.adminToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
      const text = await resp.text();
      if (resp.status >= 300 && resp.status < 400) {
        throw new RemoteV2Error('管理服务返回重定向，已拒绝跟随。', 'REDIRECT');
      }
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { throw new RemoteV2Error(`管理服务响应非 JSON（HTTP ${resp.status}）。`, 'HTTP'); }
      if (resp.status < 200 || resp.status >= 300) {
        const err = new RemoteV2Error(data.message || `管理请求失败（HTTP ${resp.status}）。`, data.error || 'ADMIN_HTTP');
        err.httpStatus = resp.status;
        throw err;
      }
      return data;
    } catch (error) {
      if (error instanceof RemoteV2Error) throw error;
      if (error?.name === 'AbortError') throw new RemoteV2Error('访问云端管理服务超时。', 'TIMEOUT');
      throw new RemoteV2Error('无法连接云端管理服务（HTTPS 或网络异常）。', 'NETWORK');
    } finally {
      clearTimeout(timer);
    }
  }

  async function localProfileMap() {
    const map = new Map();
    try {
      const names = await readdir(configDir);
      for (const name of names) {
        const m = /^([0-9a-f]{16})\.json$/i.test(name) ? name.match(/^([0-9a-f]{16})\.json$/i) : null;
        if (!m) continue;
        try {
          const obj = JSON.parse(await readFile(join(configDir, name), 'utf8'));
          if (obj && obj.version === 2 && obj.routeId === m[1].toLowerCase() && TOKEN_RE.test(obj.requesterToken || '')) {
            decodeRaw32B64(obj.routeKey, 'routeKey');
            map.set(obj.routeId, obj);
          }
        } catch { /* Skip malformed/unrelated profile; loadRouteProfiles reports it separately. */ }
      }
    } catch { /* Directory not created yet. */ }
    return map;
  }

  async function requireConfig() {
    const cfg = await loadAdminConfig();
    if (!cfg) {
      throw new RemoteV2Error(
        `本机尚未开通管理员身份。请由部署管理员在服务器运行 admin_v2.py add-admin 后，于本机生成 ${adminConfigPath}（含 baseUrl、adminToken、issuerPrivateKey）。管理令牌不能在前端页面输入。`,
        'ADMIN_NOT_CONFIGURED');
    }
    return cfg;
  }

  async function overview() {
    const bindings = await loadProjectBindings({ configDir });
    let cfg;
    try { cfg = await loadAdminConfig(); } catch (error) {
      return { configured: false, error: true, message: error.message, pendingCount: 0, applications: [], routes: [], bindings, adminConfigPath };
    }
    if (!cfg) {
      return {
        configured: false, pendingCount: 0, applications: [], routes: [], bindings, adminConfigPath,
        message: `未开通本机管理身份：请通过部署流程写入 ${adminConfigPath}（管理令牌不进前端、不进院内包）。`,
      };
    }
    const data = await apiCall(cfg, 'GET', '/admin/overview');
    const locals = await localProfileMap();
    for (const r of data.routes || []) r.localProfileAvailable = locals.has(r.routeId);
    const safeApps = (data.applications || []).map(a => {
      // Public key fields are needed only transiently by approval inside backend; keep them out of panel payload too.
      const { devicePk, signPk, ...rest } = a;
      return rest;
    });
    return {
      configured: true, adminLabel: data.adminLabel, baseUrl: cfg.baseUrl,
      pendingCount: data.pendingCount, applications: safeApps, routes: data.routes || [],
      bindings, serverTime: data.serverTime, adminConfigPath,
    };
  }

  // Serialize approval flows per application within this backend process (plus server BEGIN IMMEDIATE serialization).
  const approveLocks = new Map();
  function withAppApproveLock(appId, fn) {
    const prev = approveLocks.get(appId) || Promise.resolve();
    const run = prev.then(fn, fn);
    approveLocks.set(appId, run);
    const done = () => { if (approveLocks.get(appId) === run) approveLocks.delete(appId); };
    run.then(done, done);
    return run;
  }

  async function approveAndProvision(input = {}) {
    const appId = input.appId;
    if (typeof appId !== 'string' || !APP_ID_RE.test(appId)) throw new RemoteV2Error('appId 格式无效。', 'APP_ID_INVALID');
    return withAppApproveLock(appId, () => approveAndProvisionInner(appId, input));
  }

  async function approveAndProvisionInner(appId, input) {
    const cfg = await requireConfig();
    if (typeof input.verificationCode !== 'string' || !input.verificationCode.trim()) {
      throw new RemoteV2Error('请填写现场核对得到的核验码。', 'VERIFICATION_CODE_REQUIRED');
    }
    if (input.confirmedOnSite !== true) {
      throw new RemoteV2Error('必须先勾选“已现场核对设备身份与核验码”。', 'ONSITE_CONFIRM_REQUIRED');
    }
    const targetRouteIdInput = input.routeId || '';
    if (targetRouteIdInput && !HEX16_RE.test(targetRouteIdInput)) throw new RemoteV2Error('routeId 格式无效。', 'ROUTE_INVALID');
    const replaceDeviceId = input.replaceDeviceId || '';
    if (replaceDeviceId && !HEX32_RE.test(replaceDeviceId)) throw new RemoteV2Error('替换目标设备 ID 无效。', 'DEVICE_INVALID');

    const [ov, locals] = await Promise.all([apiCall(cfg, 'GET', '/admin/overview'), localProfileMap()]);
    const app = (ov.applications || []).find(a => a.appId === appId);
    if (!app) throw new RemoteV2Error('云端未找到该申请（可能已清理或不属于此管理端）。', 'APPLICATION_NOT_FOUND');

    // Repeat click on an already-approved application NEVER silently rotates/reissues tokens or overwrites configs.
    if (app.status === 'approved' && !input.reissue) {
      const existing = locals.get(app.routeId) || null;
      if (!existing) {
        throw new RemoteV2Error('申请已批准但本机缺少对应路由配置；未完成的恢复请显式点“恢复下发”，已完成的请院端重新申请。', 'ROUTE_KEY_REQUIRED');
      }
      let boundProject = null;
      if (input.projectRoot) {
        await setProjectRouteBinding({ root: input.projectRoot, routeId: app.routeId, configDir });
        boundProject = input.projectRoot;
      }
      return {
        ok: true, appId, routeId: app.routeId, deviceId: app.deviceId, status: 'approved',
        standardName: app.standardName || '', identityLabel: app.identityLabel || '',
        reusedRoute: true, profileSaved: true, boundProject, alreadyApproved: true, idempotentRepeat: true,
        completedAt: app.completedAt || null,
      };
    }

    // Explicit recovery of an interrupted (approved but never completed) delivery: strict guards, never touch completed/revoked.
    if (input.reissue && app.status === 'approved') {
      if (app.completedAt) {
        throw new RemoteV2Error('该申请已完成上线，不支持重复发放；请让院端提交新申请。', 'APPLICATION_COMPLETED');
      }
      if (app.deviceRevoked) {
        throw new RemoteV2Error('原发放设备已撤销，禁止恢复发放；请让院端提交新设备申请并显式选择替换。', 'DEVICE_REVOKED');
      }
      if (!app.routeId || !locals.get(app.routeId)) {
        throw new RemoteV2Error('本机缺少原路由的 routeKey 配置，拒绝重新发放以免破坏同路由已有配置。', 'ROUTE_KEY_REQUIRED');
      }
    }

    let targetRouteId = targetRouteIdInput;
    let reuseProfile = null;
    let existingRequesterToken = '';

    if (input.reissue && app.status === 'approved') {
      targetRouteId = app.routeId;
      reuseProfile = locals.get(targetRouteId);
      existingRequesterToken = reuseProfile.requesterToken;
    } else if (targetRouteId) {
      const r = (ov.routes || []).find(x => x.routeId === targetRouteId);
      if (!r || r.status !== 'active') throw new RemoteV2Error('所选路由不存在或未启用。', 'ROUTE_DISABLED');
      if (r.hospital !== app.hospital || r.campus !== app.campus || r.environment !== app.environment
        || String(r.namespace).toLowerCase() !== String(app.namespace).toLowerCase()) {
        throw new RemoteV2Error('所选路由的医院/院区/环境/命名空间与该申请不一致，已阻止跨院错配。', 'ROUTE_IDENTITY_MISMATCH');
      }
      reuseProfile = locals.get(targetRouteId) || null;
      if (!reuseProfile) {
        throw new RemoteV2Error('本机缺少所选已有路由的配置（routeKey），无法复用该路由密钥；请改为“新建独立路由”或指定本机已配置路由。', 'ROUTE_KEY_REQUIRED');
      }
      existingRequesterToken = reuseProfile.requesterToken;
    } else {
      const autoMatch = (ov.routes || []).find(r => r.status === 'active'
        && r.hospital === app.hospital && r.campus === app.campus && r.environment === app.environment
        && String(r.namespace).toLowerCase() === String(app.namespace).toLowerCase()
        && r.policySha256 === app.policySha256 && locals.has(r.routeId));
      if (autoMatch) {
        targetRouteId = autoMatch.routeId;
        reuseProfile = locals.get(targetRouteId);
        existingRequesterToken = reuseProfile.requesterToken;
      }
    }

    const approveBody = {
      verificationCode: input.verificationCode,
      confirmedOnSite: true,
      standardName: input.standardName || '',
      reason: input.reason || '',
      replaceDeviceId,
      reissue: Boolean(input.reissue),
      requesterLabel: cfg.requesterLabel || undefined,
    };
    if (!approveBody.requesterLabel) delete approveBody.requesterLabel;
    if (targetRouteId) approveBody.routeId = targetRouteId;
    else approveBody.createNewRoute = true;
    if (existingRequesterToken) approveBody.existingRequesterToken = existingRequesterToken;

    const prepared = await apiCall(cfg, 'POST', `/admin/applications/${appId}/approve`, approveBody);

    // Re-read local profiles from disk to reflect writes by another admin session during the network call.
    const freshLocals = await localProfileMap();
    const profile = freshLocals.get(prepared.routeId) || null;
    if (!prepared.routeCreated && !profile) {
      throw new RemoteV2Error(
        `目标路由 ${prepared.routeId} 不是本机新建且本机缺少其 routeKey 配置；为避免破坏已有路由密钥已停止写入与发放（云端尚未激活任何令牌）。`,
        'ROUTE_KEY_REQUIRED');
    }
    const routeKeyB64 = prepared.routeCreated ? randomBytes(32).toString('base64') : profile.routeKey;
    const requesterToken = prepared.requesterToken || profile?.requesterToken || '';
    if (!TOKEN_RE.test(requesterToken)) throw new RemoteV2Error('未获得有效请求端令牌。', 'REQUESTER_TOKEN_MISSING');

    // Guard never to overwrite an existing route file with a different key (protect other sites/devices).
    const routeFile = join(configDir, `${prepared.routeId}.json`);
    ensurePrivateDir(configDir);
    try {
      const onDisk = JSON.parse(await readFile(routeFile, 'utf8'));
      if (onDisk?.routeKey && onDisk.routeKey !== routeKeyB64) {
        throw new RemoteV2Error(`本机已存在路由 ${prepared.routeId} 的不同 routeKey 配置，已拒绝覆盖以保护其他站点。`, 'ROUTE_KEY_CONFLICT');
      }
    } catch (error) {
      if (error instanceof RemoteV2Error) throw error;
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      if (error instanceof SyntaxError) {
        throw new RemoteV2Error(`目标路由配置文件损坏（${routeFile}），已停止覆盖。`, 'ROUTE_KEY_CONFLICT');
      }
    }

    const profilePayload = {
      version: 2, baseUrl: profile?.baseUrl || cfg.baseUrl, routeId: prepared.routeId,
      requesterToken, routeKey: routeKeyB64,
      label: prepared.standardName || `${prepared.hospital}-${prepared.campus}-${prepared.environment}`,
      hospital: prepared.hospital, campus: prepared.campus, environment: prepared.environment,
      namespace: prepared.namespace, alias: prepared.standardName || '',
      source: 'approval', appId,
    };
    // Persist local route profile BEFORE uploading sealed grant: local routeKey/requesterToken are never lost on crash.
    await writePrivateFileAtomic(routeFile, JSON.stringify(profilePayload, null, 2));

    const aad = grantAad(appId, prepared.routeId, prepared.deviceId, prepared.policySha256, prepared.approvalId);
    const grant = sealGrantForDevice({
      devicePkB64: app.devicePk, issuerPrivateKeyB64: cfg.issuerPrivateKey, aad,
      payload: {
        version: 1, kind: 'si-v21-grant', appId, approvalId: prepared.approvalId,
        routeId: prepared.routeId, deviceId: prepared.deviceId,
        routeKey: routeKeyB64, agentToken: prepared.agentToken, policySha256: prepared.policySha256,
        hospital: prepared.hospital, campus: prepared.campus, environment: prepared.environment,
        namespace: prepared.namespace, standardName: prepared.standardName || '',
        identityLabel: prepared.identityLabel, baseUrl: cfg.baseUrl,
        issuedAt: Math.floor(Date.now() / 1000),
      },
    });

    let delivered = null;
    let deliverError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        delivered = await apiCall(cfg, 'POST', `/admin/applications/${appId}/grant`, {
          approvalId: prepared.approvalId, grant, agentVersion,
        });
        deliverError = null;
        break;
      } catch (error) {
        deliverError = error;
        // Never retry deterministic 4xx rejections with the same stale body; only network/5xx get one retry.
        if (error?.httpStatus && error.httpStatus >= 400 && error.httpStatus < 500) break;
      }
    }
    if (deliverError) {
      throw new RemoteV2Error(
        `密封凭据上传未完成（${deliverError.message}）。若已生成路由配置已保留在本机；重复审批会轮换临时令牌与发放编号后重发，旧准备包自动失效。`,
        deliverError.code || 'DELIVER_FAILED');
    }

    let boundProject = null;
    if (input.projectRoot) {
      await setProjectRouteBinding({ root: input.projectRoot, routeId: prepared.routeId, configDir });
      boundProject = input.projectRoot;
    }

    return {
      ok: true, appId, routeId: prepared.routeId, deviceId: prepared.deviceId, status: delivered.status || 'approved',
      standardName: prepared.standardName || '', identityLabel: prepared.identityLabel,
      reusedRoute: !prepared.routeCreated, profileSaved: true, boundProject, alreadyApproved: Boolean(prepared.reissue),
    };
  }

  async function reject(input = {}) {
    const cfg = await requireConfig();
    if (typeof input.appId !== 'string' || !APP_ID_RE.test(input.appId)) throw new RemoteV2Error('appId 格式无效。', 'APP_ID_INVALID');
    if (typeof input.reason !== 'string' || !input.reason.trim()) throw new RemoteV2Error('拒绝申请必须填写原因。', 'REASON_REQUIRED');
    return apiCall(cfg, 'POST', `/admin/applications/${input.appId}/reject`, { reason: input.reason });
  }

  async function setStatus(input = {}) {
    const cfg = await requireConfig();
    const { kind, id, action } = input;
    if (!['disable', 'enable', 'revoke'].includes(action)) throw new RemoteV2Error('不支持的状态操作。', 'ACTION_INVALID');
    if (kind === 'device') {
      if (typeof id !== 'string' || !HEX32_RE.test(id)) throw new RemoteV2Error('deviceId 格式无效。', 'DEVICE_INVALID');
      return apiCall(cfg, 'POST', '/admin/devices/status', { deviceId: id, action });
    }
    if (kind === 'route') {
      if (typeof id !== 'string' || !HEX16_RE.test(id)) throw new RemoteV2Error('routeId 格式无效。', 'ROUTE_INVALID');
      const status = action === 'disable' ? 'disabled' : action === 'revoke' ? 'revoked' : 'active';
      return apiCall(cfg, 'POST', '/admin/routes/status', { routeId: id, status });
    }
    throw new RemoteV2Error('kind 须为 device 或 route。', 'KIND_INVALID');
  }

  async function bindProject({ root, routeId } = {}) {
    if (routeId) {
      const profiles = await loadRouteProfiles({ configDir, allowTestBaseUrl });
      if (!profiles.some(p => p.routeId === routeId)) {
        throw new RemoteV2Error(`本机未配置路由 ${routeId}，无法绑定项目目录。`, 'ROUTE_NOT_CONFIGURED');
      }
    }
    return setProjectRouteBinding({ root, routeId: routeId || '', configDir });
  }

  async function getBinding({ root } = {}) {
    const binding = await getProjectRouteBinding({ root, configDir });
    return { root: root || '', routeId: binding?.routeId || null, binding };
  }

  return { overview, approveAndProvision, reject, setStatus, bindProject, getBinding, close: async () => {} };
}
