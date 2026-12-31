import {posix} from 'node:path';
import {sha} from './archive-input.ts';
import {safeFile} from './locator-graph.ts';
import {
  createRemoteV2Client, defaultRemoteV2Dir, setProjectRouteBinding,
  type Client, type Managed, type Profile, type Route, type TaskStatus, type Verified,
} from './managed/remote-v2-client.mjs';
import {
  check, fail, match, pairing, profiles, proof, rejectSafely, signature, siteSnapshot, snapshot, targetsFor,
} from './gateway-target.ts';
import type {Gateway, Guard, RemoteBinding, RemoteContext, RemoteResult, RemoteStatus} from './prepare-types';

export type GatewayOptions = {
  configDir?: string; fetchImpl?: typeof fetch; timeoutMs?: number; now?: () => number;
};
const noGuard = async () => {};
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function exactFiles(files: string[]) {
  if (!Array.isArray(files) || !files.length || files.length > 500) fail('REQUEST_INVALID');
  const seen = new Set<string>();
  for (const file of files) {
    if (!safeFile(file) || Buffer.byteLength(posix.basename(file)) > 200) fail('REQUEST_INVALID');
    if (!file.includes('/') && !/\.cls$/i.test(file)) {
      fail('REQUEST_INVALID', '院端 Web 文件须包含获准的相对目录，例如 csp/med/Demo.js。请核对完整路径后重新确认。');
    }
    const id = file.normalize('NFKC').toLowerCase();
    if (seen.has(id)) fail('REQUEST_INVALID');
    seen.add(id);
  }
  return [...files];
}

function assertContext(context: RemoteContext, binding: RemoteBinding) {
  const {target, root} = binding;
  if (!context || typeof context.taskId !== 'string' || !/^[a-f0-9]{32}$/.test(context.taskId) ||
      !Number.isSafeInteger(context.expiresAt) || context.expiresAt < 1 || context.projectRoot !== root ||
      context.routeId !== target.routeId || context.deviceId !== target.deviceId ||
      context.namespace !== target.namespace) fail('INVALID_RESULT');
}
function assertTask(status: TaskStatus, context: RemoteContext) {
  if (status?.taskId !== context.taskId || status.routeId !== context.routeId ||
      status.deviceId !== context.deviceId || status.expiresAt !== context.expiresAt ||
      (status.namespace !== undefined && status.namespace !== context.namespace) ||
      !['queued','leased','succeeded','failed','confirmed','expired','cancelled'].includes(status.status) ||
      typeof status.hasResult !== 'boolean' ||
      (status.hasResult && (!['succeeded','failed'].includes(status.status) ||
        typeof status.resultSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(status.resultSha256)))) fail('INVALID_RESULT');
}

function verifiedFiles(verified: Verified, binding: RemoteBinding): RemoteResult {
  const {context, files, ok} = verified;
  if (!ok) {
    if (files.length) fail('INVALID_RESULT');
    return {ok: false, files: [], issue: verified.errorCode === 'SCOPE_DENIED'
      ? '院端未允许此范围，请核对完整目录和已审批清单。' : '院端导出失败，请核对原任务和设备状态。'};
  }
  const requested = new Set(context.patterns);
  if (!files.length || files.length > requested.size) fail('INVALID_RESULT');
  const origin = ['院端', binding.target.environment, context.namespace, '设备 ' + context.deviceId.slice(-8),
    '任务 ' + context.taskId.slice(-8)].join(' · ');
  // The legacy client permits case-folded names, leading slashes and bounded
  // prefixes. Orca consumes only the exact requested relative keys.
  return {ok: true, files: files.map(f => {
    if (!safeFile(f.name) || !requested.delete(f.name) || posix.basename(f.name) !== f.filename ||
        f.size !== f.plain.byteLength || sha(f.plain) !== f.sha256) fail('INVALID_RESULT');
    return {file: f.name, data: Uint8Array.from(f.plain), sha256: f.sha256, origin};
  })};
}

async function route(client: Client, routeId: string, signal?: AbortSignal) {
  const row = await client.status({routeId, signal});
  if (row.error) rejectSafely({code: row.code}, signal);
  if (!row.configured || row.routeId !== routeId) fail();
  return row;
}

// The Worker owns the durable operation lock and task record. The gateway
// also blocks overlapping calls in one process, without retaining plaintext.
function transport(options: GatewayOptions) {
  const configDir = options.configDir ?? defaultRemoteV2Dir();
  const active = new Set<string>();
  const connect = (profileSnapshot: Profile[], managed?: Managed) =>
    createRemoteV2Client({configDir, fetchImpl: options.fetchImpl, now: options.now,
      timeoutMs: options.timeoutMs ?? 10_000, profileSnapshot, managed});

  async function run<T>(signal: AbortSignal | undefined, lock: string, work: () => Promise<T>): Promise<T> {
    if (signal?.aborted) fail('CANCELLED');
    if (lock && active.has(lock)) fail('BUSY');
    if (lock) active.add(lock);
    try { return await work(); }
    catch (error) { return rejectSafely(error, signal); }
    finally { if (lock) active.delete(lock); }
  }

  return {connect, run, configDir};
}

export function createGateway(options: GatewayOptions = {}): Gateway {
  const channel = transport(options);
  const {connect, run, configDir} = channel;
  async function selected(routeId: string) {
    return (await profiles(configDir)).find(p => p.routeId === routeId) ?? fail();
  }
  async function local(site: RemoteBinding['site'], profile: Profile, guard: Guard, signal?: AbortSignal) {
    await check(guard, signal);
    if (pairing(await selected(profile.routeId)) !== pairing(profile)) fail();
    return snapshot(configDir, site, true);
  }

  async function bound(binding: RemoteBinding, guard: Guard, signal?: AbortSignal) {
    const site = siteSnapshot(binding.site);
    if (site.root !== binding.root || site.hospital !== binding.target.hospital) fail();
    await check(guard, signal);
    const profile = await selected(binding.target.routeId);
    async function verify(row?: Route, online = false) {
      const state = await local(site, profile, guard, signal);
      if (signature(profile, site, binding.target, state) !== binding.signature) fail();
      if (row) match(site, binding.target, row, profile, state, online);
      if (signal?.aborted) fail('CANCELLED');
    }
    await verify();
    return {profile, verify};
  }

  return {
    targets(input, signal) {
      return run(signal, '', async () => {
        const site = siteSnapshot(input);
        const list = await profiles(configDir);
        if (!list.length) return [];
        const client = connect(list);
        try {
          const status = await client.status({signal});
          await check(noGuard, signal);
          if (status.error) fail('UNKNOWN');
          const state = await snapshot(configDir, site, false);
          const live = await profiles(configDir);
          const targets = status.routes.flatMap(row => {
            const original = list.find(p => p.routeId === row.routeId);
            if (!original || row.error) return [];
            if (!live.some(p => pairing(p) === pairing(original))) fail();
            return targetsFor(site, row, original, state);
          });
          if (!targets.length && status.routes.some(row => row.error)) fail('UNKNOWN');
          return targets;
        } finally { await client.close(); }
      });
    },

    bind(input, confirmed, guard, signal) {
      return run(signal, input.root, async () => {
        const site = siteSnapshot(input);
        const expected = {...confirmed};
        await check(guard, signal);
        const profile = await selected(expected.routeId);
        const client = connect([profile]);
        try {
          const row = await route(client, profile.routeId, signal);
          const before = await local(site, profile, guard, signal);
          match(site, expected, row, profile, before, true);
          let createdAt = before.roots[2]?.updatedAt;
          if (!before.roots[2]) {
            const written = await setProjectRouteBinding({
              root: site.root, routeId: profile.routeId, configDir, onlyIfUnbound: true,
              // Executed under the shared desktop binding lock, immediately
              // before the atomic rename. Neither parent is ever auto-bound.
              beforeBind: async () => {
                await check(guard, signal);
                const latest = await route(client, profile.routeId, signal);
                const current = await local(site, profile, guard, signal);
                if (!equal(before, current)) fail();
                match(site, expected, latest, profile, current, true);
              },
            });
            createdAt = written.updatedAt;
          }
          const after = await local(site, profile, guard, signal);
          if (before.owner !== after.owner || !equal(before.roots.slice(0, 2), after.roots.slice(0, 2)) ||
              after.roots[2]?.routeId !== profile.routeId || after.roots[2]?.updatedAt !== createdAt) fail();
          const target = targetsFor(site, row, profile, after).find(t => t.deviceId === expected.deviceId) ?? fail();
          return {site, target, root: site.root, signature: signature(profile, site, target, after)};
        } finally { await client.close(); }
      });
    },

    ...transfers(channel, bound),
  };
}

export type VerifyBinding = (binding: RemoteBinding, guard: Guard, signal?: AbortSignal) => Promise<{
  profile: Profile;
  verify(row?: Route, online?: boolean): Promise<void>;
  readCaseBinding?: Managed['readCaseBinding'];
}>;

// Both flows use exactly the same encrypted task checks and persist-before-ACK
// protocol. The reviewed flow binds the project, a paired pull binds the case.
export function pairedTransfers(options: GatewayOptions, bound: VerifyBinding, waitMs = 20_000) {
  return transfers(transport(options), bound, waitMs);
}
function transfers({connect, run}: ReturnType<typeof transport>, bound: VerifyBinding, waitMs = 0): Pick<Gateway,'submit'|'poll'> {
  return {
    submit(input, files, record, guard, signal) {
      return run(signal, input.root, async () => {
        const binding = structuredClone(input);
        const names = exactFiles(files);
        const {profile, verify, readCaseBinding} = await bound(binding, guard, signal);
        let registered: RemoteContext | undefined;
        const managed: Managed = {
          readCaseBinding,
          async beforeSubmit(context, row) {
            await verify(row, true);
            assertContext(context, binding);
            if (registered || !equal(context.patterns, names)) fail();
            registered = {...context, proof: proof(profile, binding, context)};
            await record(structuredClone(registered));
            await check(guard, signal);
          },
          async validateTarget(context, row) {
            if (!registered || proof(profile, binding, context) !== registered.proof) fail();
            await verify(row, true);
          },
          async loadContext() { return null; },
          async persistVerified() { fail(); },
        };
        const client = connect([profile], managed);
        try {
          const result = await client.submitTask({routeId: profile.routeId, deviceId: binding.target.deviceId,
            patterns: names, projectRoot: binding.root, signal});
          if (!registered || result.taskId !== registered.taskId || result.routeId !== registered.routeId ||
              result.deviceId !== registered.deviceId || result.expiresAt !== registered.expiresAt) fail('INVALID_RESULT');
        } finally { await client.close(); }
      });
    },

    poll(input, saved, persist, ackOnly, guard, signal) {
      return run<RemoteStatus>(signal, input.root, async () => {
        const binding = structuredClone(input), context = structuredClone(saved);
        assertContext(context, binding);
        const {profile, verify, readCaseBinding} = await bound(binding, guard, signal);
        if (context.proof !== proof(profile, binding, context)) fail('INVALID_RESULT');
        exactFiles(context.patterns);
        const query = {routeId: context.routeId, taskId: context.taskId, signal};
        let persisted = false;
        const managed: Managed = {
          readCaseBinding,
          async beforeSubmit() { fail(); },
          async loadContext({routeId, taskId}) {
            if (persisted || ackOnly || routeId !== context.routeId || taskId !== context.taskId) fail('INVALID_RESULT');
            await verify();
            return structuredClone(context);
          },
          async validateTarget(original, row) {
            if (!equal(context, original)) fail('INVALID_RESULT');
            await verify(row);
          },
          async validateStatus(status) {
            assertTask(status, context);
            await verify();
          },
          async persistVerified(result) {
            if (persisted || ackOnly || !equal(context, result.context)) fail('INVALID_RESULT');
            const files = verifiedFiles(result, binding);
            await refresh();
            await persist(files);
            persisted = true;
          },
          async beforeAck() {
            if (!persisted || ackOnly) fail('INVALID_RESULT');
            await refresh();
          },
        };
        const client = connect([profile], managed);
        async function refresh() {
          await check(guard, signal);
          await verify(await route(client, profile.routeId, signal));
        }
        try {
          await refresh();
          if (ackOnly) {
            const status = await client.getTaskStatus(query);
            assertTask(status, context);
            await verify();
            return status.status === 'confirmed' ? 'confirmed' : status.status === 'expired' ? 'expired' : 'unknown';
          }
          const result = await client.waitTask({...query, waitMs});
          if (persisted) return result.confirmed ? 'confirmed' : 'unknown';
          if (!result.done) return 'waiting';
          if (result.status === 'expired') return 'expired';
          return result.status === 'confirmed' ? 'unknown' : 'failed';
        } finally { await client.close(); }
      });
    },
  };
}
