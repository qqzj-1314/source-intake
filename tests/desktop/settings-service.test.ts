import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BosClientManager, type BosClientLike, type BosEnvValues } from '../../src/main/bos-client-manager';
import { DesktopSettingsStore, type SecretCipher } from '../../src/main/settings-store';
import {
  createSettingsIpcHandlers, createSettingsService, resolveEffectiveBosEnv, type BosEnvSnapshot,
} from '../../src/main/settings-service';
import { defaultTabPreferences } from '../../src/shared/workspace/tab-preferences';

function fakeCipher(): SecretCipher {
  return {
    isAvailable: () => true,
    encrypt: plain => Buffer.from(`enc:${plain}`, 'utf8').toString('base64'),
    decrypt: encoded => Buffer.from(encoded, 'base64').toString('utf8').replace(/^enc:/, ''),
  };
}

const ENV_A: BosEnvValues = { IMEDWAY_GATEWAY_KEY: 'env-gw-aaaa', IMEDWAY_BOS_TOKEN: 'env-token-bbbb' };

describe('resolveEffectiveBosEnv', () => {
  it('prefers complete UI pair over env, never mixes halves, and reports source', () => {
    const env = { IMEDWAY_GATEWAY_KEY: ENV_A.IMEDWAY_GATEWAY_KEY, IMEDWAY_BOS_TOKEN: ENV_A.IMEDWAY_BOS_TOKEN };
    expect(resolveEffectiveBosEnv({ gatewayKey: 'ui-gw', bosToken: 'ui-token' }, env).source).toBe('ui');
    const partialUi = resolveEffectiveBosEnv({ gatewayKey: 'ui-gw-only', bosToken: '' }, env);
    expect(partialUi.source).toBe('env');
    expect(partialUi.env).toEqual(ENV_A);
    const none = resolveEffectiveBosEnv({ gatewayKey: 'ui-only', bosToken: '' }, { IMEDWAY_GATEWAY_KEY: 'env-only' });
    expect(none.source).toBe('none');
    expect(none.env).toEqual({ IMEDWAY_GATEWAY_KEY: '', IMEDWAY_BOS_TOKEN: '' });
  });
});

describe('BosClientManager', () => {
  it('delegates via a stable facade, skips unchanged env, swaps clients on change and closes old ones', async () => {
    const created: Array<{ client: BosClientLike; env: BosEnvValues; closed: number; connected: boolean }> = [];
    const factory = ({ env }: { env: BosEnvValues }): BosClientLike => {
      const entry = { env, closed: 0, connected: false, client: null as unknown as BosClientLike };
      entry.client = {
        status: () => ({ configured: Boolean(env.IMEDWAY_GATEWAY_KEY && env.IMEDWAY_BOS_TOKEN), connected: entry.connected }),
        query: async () => {
          entry.connected = true;
          return { gatewayUsed: env.IMEDWAY_GATEWAY_KEY };
        },
        close: async () => { entry.closed += 1; entry.connected = false; },
      };
      created.push(entry);
      return entry.client;
    };

    const manager = new BosClientManager(ENV_A, factory);
    const facade = manager.client;
    expect(created).toHaveLength(1);
    await facade.query({ id: '1' });
    expect(facade.status().connected).toBe(true);

    await manager.updateEnv({ ...ENV_A });
    expect(created).toHaveLength(1);
    expect(created[0].closed).toBe(0);

    const ENV_B: BosEnvValues = { IMEDWAY_GATEWAY_KEY: 'ui-new-gw', IMEDWAY_BOS_TOKEN: 'ui-new-token' };
    await manager.updateEnv(ENV_B);
    expect(created).toHaveLength(2);
    expect(created[0].closed).toBe(1);
    expect(facade).toBe(manager.client);
    expect(facade.status()).toEqual({ configured: true, connected: false });
    expect(await facade.query({ id: '2' })).toEqual({ gatewayUsed: 'ui-new-gw' });
    expect(Object.isFrozen(manager.currentEnv())).toBe(true);
    await manager.close();
    expect(created[1].closed).toBe(1);
  });
});

describe('createSettingsService', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function setup(options: { env?: BosEnvSnapshot; encryptionAvailable?: boolean; failPush?: boolean } = {}) {
    dir = await mkdtemp(join(tmpdir(), 'si-settings-service-'));
    const filePath = join(dir, 'desktop-settings.json');
    const pushed: BosEnvValues[] = [];
    const store = new DesktopSettingsStore({ filePath, cipher: fakeCipher() });
    const service = await createSettingsService({
      store,
      encryptionAvailable: () => options.encryptionAvailable ?? true,
      processEnvSnapshot: options.env ?? { IMEDWAY_GATEWAY_KEY: ENV_A.IMEDWAY_GATEWAY_KEY, IMEDWAY_BOS_TOKEN: ENV_A.IMEDWAY_BOS_TOKEN },
      updateBackendBosEnv: async env => {
        if (options.failPush) throw new Error('backend down');
        pushed.push(env);
      },
    });
    return { service, filePath, pushed, store };
  }

  it('saves encrypted UI credentials, applies them to BOS, never leaks plaintext in views, and clears back to env', async () => {
    const { service, filePath, pushed } = await setup();
    expect((await service.getView()).bos.source).toBe('env');

    const view = await service.saveBosCredentials({ gatewayKey: '  ui-gateway-1234  ', bosToken: 'ui-bos-token-9999', expectedRevision: '' });
    expect(view.bos.source).toBe('ui');
    expect(view.bos.configured).toBe(true);
    expect(view.bos.uiSaved.gatewayKey).toEqual({ hasValue: true, last4: '1234' });
    expect(JSON.stringify(view)).not.toContain('ui-gateway-1234');
    expect(JSON.stringify(view)).not.toContain('ui-bos-token-9999');
    expect(pushed.at(-1)).toEqual({ IMEDWAY_GATEWAY_KEY: 'ui-gateway-1234', IMEDWAY_BOS_TOKEN: 'ui-bos-token-9999' });

    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('ui-gateway-1234');
    expect(raw).not.toContain('ui-bos-token-9999');

    const patched = await service.saveBosCredentials({ gatewayKey: 'ui-gateway-8888', expectedRevision: view.revision });
    expect(patched.bos.uiSaved.bosToken.last4).toBe('9999');
    expect(service.getEffectiveBosEnv()).toEqual({ IMEDWAY_GATEWAY_KEY: 'ui-gateway-8888', IMEDWAY_BOS_TOKEN: 'ui-bos-token-9999' });

    const cleared = await service.clearBosCredentials({ expectedRevision: patched.revision });
    expect(cleared.bos.source).toBe('env');
    expect(cleared.bos.uiSaved.gatewayKey.hasValue).toBe(false);
    expect(pushed.at(-1)).toEqual(ENV_A);
  });

  it('keeps new credentials session-only without writing plaintext when encryption is unavailable', async () => {
    const { service, filePath } = await setup({ encryptionAvailable: false });
    const view = await service.saveBosCredentials({ gatewayKey: 'session-gw-only', bosToken: 'session-bt-only', expectedRevision: '' });
    expect(view.bos.sessionOnly).toBe(true);
    expect(view.bos.source).toBe('ui');
    expect(view.bos.warning).toContain('未写入磁盘');
    expect(service.getEffectiveBosEnv().IMEDWAY_GATEWAY_KEY).toBe('session-gw-only');
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('session-gw-only');
    expect(JSON.parse(raw).secrets).toEqual({});
  });

  it('rejects stale revision before touching BOS env, validates secret format, and survives backend push failure', async () => {
    const { service, pushed } = await setup();
    await expect(service.saveBosCredentials({ gatewayKey: 'a', bosToken: 'b', expectedRevision: 'stale' })).rejects.toThrow('设置已发生更新');
    expect(pushed).toEqual([]);

    await expect(service.saveBosCredentials({ gatewayKey: 'bad\nkey', bosToken: 'b', expectedRevision: '' })).rejects.toThrow('换行');
    await expect(service.saveBosCredentials({ gatewayKey: 'only-half-key', expectedRevision: '' })).rejects.toThrow('同时完整填写');

    const failing = await setup({ failPush: true });
    const view = await failing.service.saveBosCredentials({ gatewayKey: 'ok-gw-1234', bosToken: 'ok-bt-5678', expectedRevision: '' });
    expect(view.bos.source).toBe('ui');
    expect(view.bos.warning).toContain('桌面后端当前不可用');
  });

  it('masks or genericizes IPC errors and validates payload shapes', async () => {
    const { service } = await setup();
    const handlers = createSettingsIpcHandlers(service);
    await expect(handlers.saveWorkspace(null)).rejects.toThrow('请求参数格式不正确');
    await expect(handlers.saveBosCredentials({ gatewayKey: 123, expectedRevision: '' })).rejects.toThrow('凭据参数格式不正确');

    const leakyService = {
      ...service,
      getView: async () => { throw new Error('internal failure with ui-super-secret'); },
    };
    const guarded = createSettingsIpcHandlers(leakyService);
    await expect(guarded.getSettings()).rejects.toThrow(/^桌面设置操作失败，请稍后重试$/);
    const initial = await service.getView();
    expect(initial.workspace).toEqual(defaultTabPreferences());
  });
});
