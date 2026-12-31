import {createHmac} from 'node:crypto';
import {lstat, readFile, realpath} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, parse, resolve, sep} from 'node:path';
import {directoryPart, nameKey, sha} from './archive-input.ts';
import {hospitalName,projectName} from './project-name.ts';
import {
  canonicalBindingRoot as key, loadProjectBindings, loadRouteProfiles,
  type BindingRow, type Profile, type Route,
} from './managed/remote-v2-client.mjs';
import type {GatewaySite, Guard, RemoteBinding, RemoteContext, RemoteTarget} from './prepare-types';

const messages = {
  TARGET_CHANGED: '医院、院区、设备授权、项目目录或绑定已变化，请重新核对目标。',
  DEVICE_OFFLINE: '院端设备离线，已停止提交。请在设备上线后重新核对。',
  REQUEST_INVALID: '只能提交 1 至 500 项不重复、带获准相对目录的 Web 文件或精确类名。',
  INVALID_RESULT: '原任务归属、文件清单或内容摘要不符，已拒绝整批结果。',
  UNKNOWN: '暂时无法核实院端状态。已登记的任务只能按原任务号对账。',
  CANCELLED: '已停止本次操作。已发出的请求仍需按原任务号核对。',
  BUSY: '该项目的取码操作正在进行，请查看原任务。',
  PULL_FULL: '合并后超过 40 个文件或 16 MiB。',
  STORAGE: '无法保存受限文件，请检查目录权限和磁盘空间。',
};
type Code = keyof typeof messages;
class GatewayError extends Error {
  readonly code: Code;
  constructor(code: Code, detail?: string) { super(detail ?? messages[code]); this.code = code; }
}
export function fail(code: Code = 'TARGET_CHANGED', detail?: string): never {
  throw new GatewayError(code, detail);
}

// Whitelist our own messages. Never return a server-supplied error, profile
// path, filename, bearer credential, or an exception from an injected callback.
export function rejectSafely(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) fail('CANCELLED');
  if (error instanceof GatewayError) throw error;
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'CANCELLED': case 'CLOSED': fail('CANCELLED');
    case 'DEVICE_OFFLINE': fail('DEVICE_OFFLINE');
    case 'PULL_FULL': fail('PULL_FULL');
    case 'REQUEST_INVALID': fail('REQUEST_INVALID');
    case 'ACL_FAILED': case 'ENOSPC': case 'EACCES': case 'EPERM': fail('STORAGE');
    case 'ESETTINGSLOCK': fail('BUSY');
    case 'TARGET_CHANGED': case 'DEVICE_DISABLED': case 'DEVICE_NOT_FOUND': case 'ROUTE_DISABLED': case 'ROUTE_MISMATCH':
    case 'PROJECT_ROUTE_MISMATCH': case 'BINDING_INVALID': case 'CONFIG_MISSING': case 'CONFIG_INVALID':
    case 'AUTH': fail();
    case 'INVALID_RESULT': case 'REQUEST_CONTEXT_MISSING': case 'CIPHER_INVALID': case 'DECRYPT_FAILED':
    case 'RESULT_INVALID': case 'OUT_OF_REQUEST_SCOPE': case 'TASK_CONFLICT': case 'PATH_INVALID':
    case 'TYPE_INVALID': case 'SIZE_MISMATCH': case 'SIZE_EXCEEDED': case 'HASH_MISMATCH':
      fail('INVALID_RESULT');
    default: fail('UNKNOWN');
  }
}

export async function check(guard: Guard, signal?: AbortSignal) {
  if (signal?.aborted) fail('CANCELLED');
  try { await guard(); } catch { fail(); }
  if (signal?.aborted) fail('CANCELLED');
}

const clean = (s: string, optional = false) => typeof s === 'string' && s.length <= 180 &&
  (optional || !!s.trim()) && !/[\x00-\x1f\x7f]/.test(s);
const localPath = (s: string) => typeof s === 'string' && isAbsolute(s) && s === s.trim() &&
  !/[\x00-\x1f\x7f]/.test(s) && !s.split(/[\\/]/).some(p => p === '..' || p === '.') &&
  (process.platform !== 'win32' || (/^[a-z]:[\\/]/i.test(s) && !/[:<>|"?*]/.test(s.slice(2)) &&
    !s.slice(3).split(/[\\/]/).some(p => /[. ]$/.test(p))));
const routeId = /^[0-9a-f]{16}$/;
const deviceId = /^[0-9a-f]{32}$/;
const policy = /^[0-9a-f]{64}$/;

// Preview never creates an archive or follows a link. In particular, a root
// that has not yet been created has the same expected path after filing.
async function inspectDirectory(path: string, required: boolean) {
  if (!localPath(path) || key(path) === key(parse(path).root)) fail();
  const normalized = resolve(path);
  let at = parse(normalized).root;
  const ids: string[] = [];
  for (const part of normalized.slice(at.length).split(sep)) {
    at = join(at, part);
    const st = await lstat(at, {bigint: true}).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT' || required) fail();
    });
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory()) fail();
    ids.push(String(st.dev) + '-' + String(st.ino));
  }
  if (key(await realpath(normalized)) !== key(normalized)) fail();
  return ids.slice(-3);
}

export async function profiles(configDir: string) {
  if (!await inspectDirectory(configDir, false)) return [];
  return loadRouteProfiles({configDir});
}

export function siteSnapshot(site: GatewaySite): GatewaySite {
  if (!site || !clean(site.hospital) || !clean(site.campus, true) || !clean(site.version) ||
      !localPath(site.baseDir) || !localPath(site.root) || key(site.baseDir) === key(parse(site.baseDir).root) ||
      ![hospitalName(site.hospital),directoryPart(site.hospital)].some(parent=>
        key(dirname(site.root))===key(join(site.baseDir,parent)))) fail();
  const leaf=basename(site.root);
  // Legacy archives use the ticket number plus a digest. New archives use
  // one validated project name and the same on-disk ownership marker.
  if(!/^.+-[a-f0-9]{12}$/.test(leaf)){
    try{if(projectName(leaf,'')!==leaf)fail()}catch{fail()}
  }
  return {hospital: site.hospital, campus: site.campus, version: site.version,
    baseDir: site.baseDir, root: resolve(site.root)};
}

async function archiveIdentity(site: GatewaySite, required: boolean) {
  const dirs = await inspectDirectory(site.root, required);
  if (!dirs) return '';
  const file = join(site.root, '需求说明.md');
  const st = await lstat(file).catch(() => fail());
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 2 * 1024 * 1024) fail();
  const marker = (await readFile(file, 'utf8')).split(/\r?\n/, 1)[0];
  if (!/^<!-- orca-intake:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12} -->$/.test(marker)) fail();
  return sha(JSON.stringify([dirs, marker]));
}

export type Snapshot = {owner: string; roots: (BindingRow | null)[]};
export async function snapshot(configDir: string, site: GatewaySite, required: boolean): Promise<Snapshot> {
  const owner = await archiveIdentity(site, required);
  const rows = await loadProjectBindings({configDir});
  // Validate before extending this shared file so an invalid or noncanonical
  // prior entry cannot disappear through normalization or shadow another key.
  for (const [k, row] of Object.entries(rows)) {
    if (!row || !localPath(row.root) || key(row.root) !== k || typeof row.routeId !== 'string' || !routeId.test(row.routeId) ||
        !Number.isSafeInteger(row.updatedAt) || row.updatedAt <= 0) fail();
  }
  const roots = [site.baseDir, dirname(site.root), site.root].map(path => {
    const row = rows[key(path)];
    return row ? {root: row.root, routeId: row.routeId, updatedAt: row.updatedAt} : null;
  });
  if (!owner && roots[2]) fail();
  return {owner, roots};
}

const siteKey = (s: GatewaySite) => [s.hospital, s.campus, s.version, key(s.baseDir), key(s.root)];
export const pairing = (p: Profile) => sha(JSON.stringify([p.routeId, p.baseUrl, p.requesterToken, sha(p.routeKey)]));
const fields = (t: RemoteTarget) => [t.id, t.hospital, t.routeId, t.deviceId, t.namespace, t.environment, t.policy, t.label];

export function targetsFor(site: GatewaySite, row: Route, profile: Profile, state: Snapshot): RemoteTarget[] {
  // Managed imports must follow the project's route. A manual paired read
  // chooses its own source, without changing the project or parent bindings.
  if (state.roots.some(r => r && r.routeId !== row.routeId)) return [];
  return routeDevices(site, row, profile, state);
}

export function routeDevices(site: GatewaySite, row: Route, profile: Profile, state: Snapshot): RemoteTarget[] {
  const campus = row.campus === '-' || row.campus == null ? '' : row.campus;
  const standard = row.standardName || row.hospital;
  if (row.error || row.disabled || row.routeId !== profile.routeId || !clean(row.hospital) ||
      !clean(standard) || nameKey(standard) !== nameKey(site.hospital) || !clean(campus, true) ||
      (campus && nameKey(campus) !== nameKey(site.campus)) || !clean(row.namespace) || !clean(row.environment) ||
      typeof row.policySha256 !== 'string' || !policy.test(row.policySha256) || !Array.isArray(row.devices)) return [];
  // Display a stable suffix, never untrusted device names or route labels.
  if ([row.namespace, row.environment, campus].some(s => /[A-Za-z0-9+/_-]{40}|bearer\s/i.test(s))) return [];
  const devices = new Set<string>();
  const result: RemoteTarget[] = [];
  for (const d of row.devices) {
    if (!d || typeof d.deviceId !== 'string' || !deviceId.test(d.deviceId) || devices.has(d.deviceId)) return [];
    devices.add(d.deviceId);
    if (d.disabled || typeof d.online !== 'boolean') continue;
    const id = sha(JSON.stringify([siteKey(site), state.roots, pairing(profile), row.routeId,
      row.hospital, standard, row.campus ?? '', row.environment, row.namespace, row.policySha256, d.deviceId]));
    result.push({id, hospital: site.hospital, routeId: row.routeId, deviceId: d.deviceId,
      namespace: row.namespace, environment: row.environment, policy: row.policySha256,
      label: [campus || '未标院区，请核对', '路由 ' + row.routeId.slice(-6)].join(' · '),
      online: row.online === true && d.online});
  }
  return result;
}

export function match(site: GatewaySite, expected: RemoteTarget, row: Route, profile: Profile,
                      state: Snapshot, online: boolean) {
  const current = targetsFor(site, row, profile, state)
    .find(t => JSON.stringify(fields(t)) === JSON.stringify(fields(expected)));
  if (!current) fail();
  if (online && !current.online) fail('DEVICE_OFFLINE');
  return current;
}

// Private binding and task receipts survive a restart without a second pending
// journal. A caller cannot change the task, file list or scope and reuse them.
function receipt(profile: Profile, purpose: string, values: unknown[]) {
  return createHmac('sha256', profile.requesterToken).update('orca-intake/v1/' + purpose + '\n')
    .update(JSON.stringify(values)).digest('hex');
}
export function signature(profile: Profile, site: GatewaySite, target: RemoteTarget, state: Snapshot) {
  if (!state.owner || state.roots[2]?.routeId !== target.routeId) fail();
  return receipt(profile, 'binding', [pairing(profile), siteKey(site), fields(target), state.owner, state.roots]);
}
export function caseSignature(profile: Profile, site: GatewaySite, target: RemoteTarget, family: string) {
  return receipt(profile, 'paired-case', [family, pairing(profile), siteKey(site), fields(target)]);
}
export function proof(profile: Profile, binding: RemoteBinding, context: RemoteContext) {
  return receipt(profile, 'task', [binding.signature, context.taskId, context.routeId, context.deviceId,
    context.namespace, context.projectRoot, context.expiresAt, context.patterns]);
}
