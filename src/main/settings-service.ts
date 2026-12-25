import type {
  BosCredentialSource, BosSettingsStatusView, DesktopSettingsView, SecretSummary,
  WorkspaceTabPreferences,
} from '../shared/ipc';
import { validateTabPreferences } from '../shared/workspace/tab-preferences';
import { SettingsUserError, type DesktopSettingsStore } from './settings-store';
import type { BosEnvValues } from './bos-client-manager';

export interface BosEnvSnapshot {
  IMEDWAY_GATEWAY_KEY?: string;
  IMEDWAY_BOS_TOKEN?: string;
}

export interface SettingsServiceDeps {
  store: DesktopSettingsStore;
  encryptionAvailable: () => boolean;
  processEnvSnapshot: BosEnvSnapshot;
  updateBackendBosEnv: (env: BosEnvValues) => Promise<void>;
}

export interface SettingsService {
  getEffectiveBosEnv(): BosEnvValues;
  getView(): Promise<DesktopSettingsView>;
  saveWorkspace(input: { workspace: WorkspaceTabPreferences; expectedRevision: string }): Promise<DesktopSettingsView>;
  saveBosCredentials(input: { gatewayKey?: string; bosToken?: string; expectedRevision: string }): Promise<DesktopSettingsView>;
  clearBosCredentials(input: { expectedRevision: string }): Promise<DesktopSettingsView>;
}

const SESSION_ONLY_WARNING = '系统安全存储当前不可用，凭据仅在本次运行期间生效，未写入磁盘。';
const MAX_SECRET_LENGTH = 4096;

export function resolveEffectiveBosEnv(
  uiPair: { gatewayKey: string; bosToken: string },
  envSnapshot: BosEnvSnapshot,
): { env: BosEnvValues; source: BosCredentialSource } {
  const uiGateway = uiPair.gatewayKey.trim();
  const uiToken = uiPair.bosToken.trim();
  if (uiGateway && uiToken) {
    return { env: { IMEDWAY_GATEWAY_KEY: uiGateway, IMEDWAY_BOS_TOKEN: uiToken }, source: 'ui' };
  }
  const envGateway = (envSnapshot.IMEDWAY_GATEWAY_KEY || '').trim();
  const envToken = (envSnapshot.IMEDWAY_BOS_TOKEN || '').trim();
  if (envGateway && envToken) {
    return { env: { IMEDWAY_GATEWAY_KEY: envGateway, IMEDWAY_BOS_TOKEN: envToken }, source: 'env' };
  }
  return { env: { IMEDWAY_GATEWAY_KEY: '', IMEDWAY_BOS_TOKEN: '' }, source: 'none' };
}

function summarize(value: string): SecretSummary {
  return value ? { hasValue: true, last4: value.slice(-4) } : { hasValue: false };
}

function cleanSecretInput(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new SettingsUserError(`${label}格式不正确`);
  const trimmed = value.trim();
  if (trimmed.length > MAX_SECRET_LENGTH) throw new SettingsUserError(`${label}长度不能超过 ${MAX_SECRET_LENGTH} 个字符`);
  if (/[\x00-\x1F\x7F]/.test(trimmed)) throw new SettingsUserError(`${label}不能包含换行或控制字符`);
  return trimmed;
}

export async function createSettingsService(deps: SettingsServiceDeps): Promise<SettingsService> {
  const initial = await deps.store.load();
  let workspace = initial.workspace;
  let revision = initial.revision;
  let savedSecrets = { ...initial.secrets };
  let sessionOnlySecrets: { gatewayKey: string; bosToken: string } | null = null;
  let loadWarning: string | undefined = initial.secretWarning || initial.warnings[0];

  const effective = () => resolveEffectiveBosEnv(sessionOnlySecrets ?? savedSecrets, deps.processEnvSnapshot);

  const pushBosEnv = async (): Promise<string | undefined> => {
    try {
      await deps.updateBackendBosEnv(effective().env);
      return undefined;
    } catch {
      return '设置已保存，但桌面后端当前不可用；后端启动后会自动使用最新凭据。';
    }
  };

  const buildView = (extraWarning?: string): DesktopSettingsView => {
    const uiPair = sessionOnlySecrets ?? savedSecrets;
    const resolved = effective();
    const warnings = [
      loadWarning,
      sessionOnlySecrets ? SESSION_ONLY_WARNING : undefined,
      extraWarning,
    ].filter((item): item is string => Boolean(item));
    const warning = warnings.length ? warnings.join('；') : undefined;
    const bos: BosSettingsStatusView = {
      source: resolved.source,
      configured: resolved.source !== 'none',
      uiSaved: { gatewayKey: summarize(uiPair.gatewayKey), bosToken: summarize(uiPair.bosToken) },
      environment: {
        gatewayKey: { hasValue: Boolean((deps.processEnvSnapshot.IMEDWAY_GATEWAY_KEY || '').trim()) },
        bosToken: { hasValue: Boolean((deps.processEnvSnapshot.IMEDWAY_BOS_TOKEN || '').trim()) },
      },
      encryptionAvailable: deps.encryptionAvailable(),
      sessionOnly: sessionOnlySecrets !== null,
      ...(warning ? { warning } : {}),
    };
    return { revision, workspace, bos };
  };

  return {
    getEffectiveBosEnv: () => effective().env,

    async getView() {
      return buildView();
    },

    async saveWorkspace(input) {
      const validated = validateTabPreferences(input.workspace);
      const result = await deps.store.save({ expectedRevision: input.expectedRevision, workspace: validated });
      workspace = result.settings.workspace;
      revision = result.settings.revision;
      loadWarning = undefined;
      return buildView();
    },

    async saveBosCredentials(input) {
      const gatewayInput = cleanSecretInput(input.gatewayKey, 'IMEDWAY_GATEWAY_KEY');
      const tokenInput = cleanSecretInput(input.bosToken, 'IMEDWAY_BOS_TOKEN');
      if (gatewayInput === undefined && tokenInput === undefined) {
        throw new SettingsUserError('请至少填写一项要保存的 BOS 凭据（留空表示不修改该项）。');
      }
      const base = sessionOnlySecrets ?? savedSecrets;
      const pair = {
        gatewayKey: gatewayInput || base.gatewayKey,
        bosToken: tokenInput || base.bosToken,
      };
      if (!pair.gatewayKey || !pair.bosToken) {
        throw new SettingsUserError('Gateway Key 和 BOS Token 需同时完整填写后才能保存。');
      }

      if (deps.encryptionAvailable()) {
        const result = await deps.store.save({ expectedRevision: input.expectedRevision, bosPatch: pair });
        savedSecrets = { ...result.settings.secrets };
        sessionOnlySecrets = null;
        workspace = result.settings.workspace;
        revision = result.settings.revision;
      } else {
        const result = await deps.store.save({ expectedRevision: input.expectedRevision, omitPersistedSecrets: true });
        savedSecrets = { gatewayKey: '', bosToken: '' };
        sessionOnlySecrets = pair;
        workspace = result.settings.workspace;
        revision = result.settings.revision;
      }
      loadWarning = undefined;
      return buildView(await pushBosEnv());
    },

    async clearBosCredentials(input) {
      const result = await deps.store.save({ expectedRevision: input.expectedRevision, bosPatch: { clear: true } });
      savedSecrets = { gatewayKey: '', bosToken: '' };
      sessionOnlySecrets = null;
      loadWarning = undefined;
      workspace = result.settings.workspace;
      revision = result.settings.revision;
      return buildView(await pushBosEnv());
    },
  };
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SettingsUserError('请求参数格式不正确');
  return value as Record<string, unknown>;
}

function requireRevision(body: Record<string, unknown>): string {
  const revision = body.expectedRevision;
  if (typeof revision !== 'string' || revision.length > 128) throw new SettingsUserError('缺少有效的设置版本号');
  return revision;
}

async function runSafely<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof SettingsUserError) throw new Error(error.message);
    throw new Error('桌面设置操作失败，请稍后重试');
  }
}

export function createSettingsIpcHandlers(service: SettingsService) {
  return {
    getSettings: () => runSafely(() => service.getView()),
    saveWorkspace: (payload: unknown) => runSafely(() => {
      const body = requireRecord(payload);
      const workspace = validateTabPreferences(body.workspace);
      return service.saveWorkspace({ workspace, expectedRevision: requireRevision(body) });
    }),
    saveBosCredentials: (payload: unknown) => runSafely(() => {
      const body = requireRecord(payload);
      for (const key of ['gatewayKey', 'bosToken']) {
        if (body[key] !== undefined && typeof body[key] !== 'string') throw new SettingsUserError('凭据参数格式不正确');
      }
      return service.saveBosCredentials({
        ...(body.gatewayKey !== undefined ? { gatewayKey: body.gatewayKey as string } : {}),
        ...(body.bosToken !== undefined ? { bosToken: body.bosToken as string } : {}),
        expectedRevision: requireRevision(body),
      });
    }),
    clearBosCredentials: (payload: unknown) => runSafely(() => {
      const body = requireRecord(payload);
      return service.clearBosCredentials({ expectedRevision: requireRevision(body) });
    }),
  };
}
