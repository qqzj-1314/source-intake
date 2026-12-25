import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  defaultTabPreferences, normalizeTabPreferences, validateTabPreferences,
  type WorkspaceTabPreferences,
} from '../shared/workspace/tab-preferences';

export class SettingsUserError extends Error {}

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(encoded: string): string;
}

interface StoredSecret {
  alg: string;
  data: string;
}

interface DiskData {
  revision: string;
  workspace: WorkspaceTabPreferences;
  blobs: { gatewayKey?: StoredSecret; bosToken?: StoredSecret };
  decrypted: { gatewayKey: string; bosToken: string };
  warnings: string[];
  secretWarning?: string;
}

export interface LoadedDesktopSettings {
  workspace: WorkspaceTabPreferences;
  revision: string;
  warnings: string[];
  secretWarning?: string;
  secrets: { gatewayKey: string; bosToken: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class DesktopSettingsStore {
  private filePath: string;
  private cipher: SecretCipher;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { filePath: string; cipher: SecretCipher }) {
    this.filePath = options.filePath;
    this.cipher = options.cipher;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  private async readDisk(): Promise<DiskData> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { revision: '', workspace: defaultTabPreferences(), blobs: {}, decrypted: { gatewayKey: '', bosToken: '' }, warnings: [] };
      }
      return { revision: '', workspace: defaultTabPreferences(), blobs: {}, decrypted: { gatewayKey: '', bosToken: '' }, warnings: ['桌面设置读取失败，已临时恢复默认设置。'] };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!isRecord(parsed) || parsed.version !== 1) {
      return { revision: '', workspace: defaultTabPreferences(), blobs: {}, decrypted: { gatewayKey: '', bosToken: '' }, warnings: ['桌面设置文件无效或版本不受支持，已临时恢复默认设置，保存后会重新生成。'] };
    }

    const warnings: string[] = [];
    if (isRecord(parsed.workspace) && Array.isArray(parsed.workspace.defaultOpenTabs) && parsed.workspace.defaultOpenTabs.length === 0) {
      warnings.push('已保存的默认打开页签为空，已恢复默认页签。');
    }
    const workspace = normalizeTabPreferences(parsed.workspace);
    const blobs: DiskData['blobs'] = {};
    const decrypted = { gatewayKey: '', bosToken: '' };
    let secretFailed = false;

    const readSecret = (raw: unknown): string => {
      if (raw === undefined) return '';
      if (!isRecord(raw) || raw.alg !== 'safeStorage' || typeof raw.data !== 'string') {
        secretFailed = true;
        return '';
      }
      try {
        const plain = this.cipher.decrypt(raw.data);
        return plain;
      } catch {
        secretFailed = true;
        return '';
      }
    };

    decrypted.gatewayKey = readSecret(parsed.secrets && isRecord(parsed.secrets) ? parsed.secrets.gatewayKey : undefined);
    decrypted.bosToken = readSecret(parsed.secrets && isRecord(parsed.secrets) ? parsed.secrets.bosToken : undefined);
    if (parsed.secrets && isRecord(parsed.secrets)) {
      if (isRecord(parsed.secrets.gatewayKey) && parsed.secrets.gatewayKey.alg === 'safeStorage' && typeof parsed.secrets.gatewayKey.data === 'string' && decrypted.gatewayKey) {
        blobs.gatewayKey = { alg: 'safeStorage', data: parsed.secrets.gatewayKey.data };
      }
      if (isRecord(parsed.secrets.bosToken) && parsed.secrets.bosToken.alg === 'safeStorage' && typeof parsed.secrets.bosToken.data === 'string' && decrypted.bosToken) {
        blobs.bosToken = { alg: 'safeStorage', data: parsed.secrets.bosToken.data };
      }
    }

    const result: DiskData = {
      revision: typeof parsed.revision === 'string' ? parsed.revision : '',
      workspace,
      blobs,
      decrypted,
      warnings,
    };
    if (secretFailed) result.secretWarning = '部分已保存的 BOS 凭据无法解密，请重新输入并保存。';
    return result;
  }

  async load(): Promise<LoadedDesktopSettings> {
    const disk = await this.readDisk();
    return {
      workspace: disk.workspace,
      revision: disk.revision,
      warnings: disk.warnings,
      ...(disk.secretWarning ? { secretWarning: disk.secretWarning } : {}),
      secrets: disk.decrypted,
    };
  }

  save(input: {
    expectedRevision: string;
    workspace?: unknown;
    bosPatch?: { gatewayKey?: string; bosToken?: string } | { clear: true };
    omitPersistedSecrets?: boolean;
  }): Promise<{ settings: LoadedDesktopSettings; secretsPersisted: boolean }> {
    return this.enqueue(async () => {
      const current = await this.readDisk();
      if (input.expectedRevision !== current.revision) {
        throw new SettingsUserError('设置已发生更新，请重新读取后再保存。');
      }
      const workspace = input.workspace !== undefined ? validateTabPreferences(input.workspace) : current.workspace;
      let blobs: DiskData['blobs'] = { ...current.blobs };
      let secrets = { ...current.decrypted };
      const secretsPersisted = !input.omitPersistedSecrets && !(typeof input.bosPatch === 'object' && input.bosPatch && 'clear' in input.bosPatch);

      if (!secretsPersisted) {
        blobs = {};
        secrets = { gatewayKey: '', bosToken: '' };
      } else if (input.bosPatch && typeof input.bosPatch === 'object' && !('clear' in input.bosPatch)) {
        const patch = input.bosPatch as { gatewayKey?: string; bosToken?: string };
        if (patch.gatewayKey !== undefined) {
          blobs.gatewayKey = { alg: 'safeStorage', data: this.cipher.encrypt(patch.gatewayKey) };
          secrets.gatewayKey = patch.gatewayKey;
        }
        if (patch.bosToken !== undefined) {
          blobs.bosToken = { alg: 'safeStorage', data: this.cipher.encrypt(patch.bosToken) };
          secrets.bosToken = patch.bosToken;
        }
      }

      const revision = randomUUID();
      const payload = { version: 1, revision, workspace, secrets: blobs };
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        await rename(temporary, this.filePath);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }

      const settings: LoadedDesktopSettings = { workspace, revision, warnings: [], secrets };
      return { settings, secretsPersisted };
    });
  }
}
