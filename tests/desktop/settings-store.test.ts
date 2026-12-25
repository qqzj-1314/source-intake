import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopSettingsStore, type SecretCipher } from '../../src/main/settings-store';
import { defaultTabPreferences, normalizeTabPreferences, validateTabPreferences } from '../../src/shared/workspace/tab-preferences';
import { ALL_TAB_IDS, DEFAULT_TABS } from '../../src/shared/workspace/constants';

function fakeCipher() {
  return {
    isAvailable: () => true,
    encrypt: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8').toString('base64'),
    decrypt: (encoded: string) => {
      const text = Buffer.from(encoded, 'base64').toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('corrupt ciphertext');
      return text.slice(4);
    },
  } satisfies SecretCipher;
}

describe('DesktopSettingsStore', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function makeStore(cipher: SecretCipher = fakeCipher()) {
    dir = await mkdtemp(join(tmpdir(), 'si-settings-store-'));
    const filePath = join(dir, 'nested', 'desktop-settings.json');
    return { store: new DesktopSettingsStore({ filePath, cipher }), filePath };
  }

  it('loads defaults for a missing file without writing it, then saves atomically with encrypted secrets', async () => {
    const { store, filePath } = await makeStore();
    const initial = await store.load();
    expect(initial.revision).toBe('');
    expect(initial.workspace).toEqual(defaultTabPreferences());
    await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const saved = await store.save({
      expectedRevision: '',
      bosPatch: { gatewayKey: 'gateway-secret-12345', bosToken: 'token-secret-67890' },
    });
    expect(saved.settings.revision).not.toBe('');
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('gateway-secret-12345');
    expect(raw).not.toContain('token-secret-67890');

    const reloaded = await new DesktopSettingsStore({ filePath, cipher: fakeCipher() }).load();
    expect(reloaded.secrets).toEqual({ gatewayKey: 'gateway-secret-12345', bosToken: 'token-secret-67890' });
    expect(reloaded.workspace).toEqual(defaultTabPreferences());
    expect((await readdir(join(dir!, 'nested'))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps secrets on workspace-only saves and workspace on secret-only saves, rejecting stale revisions', async () => {
    const { store, filePath } = await makeStore();
    const first = await store.save({
      expectedRevision: '',
      bosPatch: { gatewayKey: 'gk-1111', bosToken: 'bt-2222' },
    });
    const customWorkspace = normalizeTabPreferences({
      defaultActiveTab: 'bos',
      defaultOpenTabs: ['bos', 'sources'],
      tabOrder: ['sources', 'bos', ...ALL_TAB_IDS.filter(id => id !== 'sources' && id !== 'bos')],
    });
    const wsSaved = await store.save({ expectedRevision: first.settings.revision, workspace: customWorkspace });
    expect(wsSaved.settings.secrets).toEqual({ gatewayKey: 'gk-1111', bosToken: 'bt-2222' });
    expect(wsSaved.settings.workspace).toEqual(customWorkspace);

    const secretSaved = await store.save({ expectedRevision: wsSaved.settings.revision, bosPatch: { gatewayKey: 'gk-9999' } });
    expect(secretSaved.settings.secrets).toEqual({ gatewayKey: 'gk-9999', bosToken: 'bt-2222' });
    expect(secretSaved.settings.workspace).toEqual(customWorkspace);

    const before = await readFile(filePath, 'utf8');
    await expect(store.save({ expectedRevision: first.settings.revision, workspace: defaultTabPreferences() })).rejects.toThrow('设置已发生更新');
    expect(await readFile(filePath, 'utf8')).toBe(before);
  });

  it('omits secrets from disk for session-only fallback and never writes plaintext', async () => {
    const { store, filePath } = await makeStore();
    const first = await store.save({ expectedRevision: '', bosPatch: { gatewayKey: 'gk-old', bosToken: 'bt-old' } });
    const second = await store.save({
      expectedRevision: first.settings.revision,
      omitPersistedSecrets: true,
      bosPatch: { gatewayKey: 'session-gk-777', bosToken: 'session-bt-888' },
    });
    expect(second.secretsPersisted).toBe(false);
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('session-gk-777');
    expect(raw).not.toContain('bt-old');
    expect(JSON.parse(raw).secrets).toEqual({});
  });

  it('degrades per-field when decryption fails and recovers on subsequent save', async () => {
    const { store, filePath } = await makeStore();
    await store.save({ expectedRevision: '', bosPatch: { gatewayKey: 'gk-real-1234', bosToken: 'bt-real-5678' } });
    const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
    onDisk.secrets.gatewayKey.data = Buffer.from('not-cipher', 'utf8').toString('base64');
    await writeFile(filePath, JSON.stringify(onDisk), 'utf8');

    const loaded = await store.load();
    expect(loaded.secrets.gatewayKey).toBe('');
    expect(loaded.secrets.bosToken).toBe('bt-real-5678');
    expect(loaded.secretWarning).toContain('无法解密');
    expect(loaded.workspace).toEqual(defaultTabPreferences());

    const repaired = await store.save({
      expectedRevision: loaded.revision,
      bosPatch: { gatewayKey: 'gk-new-9999', bosToken: 'bt-real-5678' },
    });
    expect(repaired.settings.secrets.gatewayKey).toBe('gk-new-9999');
    expect((await store.load()).secretWarning).toBeUndefined();
  });

  it('recovers from corrupt JSON with defaults and warnings', async () => {
    dir = await mkdtemp(join(tmpdir(), 'si-settings-corrupt-'));
    const filePath = join(dir, 'desktop-settings.json');
    await writeFile(filePath, '{broken json', 'utf8');
    const store = new DesktopSettingsStore({ filePath, cipher: fakeCipher() });
    const loaded = await store.load();
    expect(loaded.revision).toBe('');
    expect(loaded.warnings.length).toBeGreaterThan(0);
    const saved = await store.save({ expectedRevision: '', workspace: defaultTabPreferences() });
    expect(saved.settings.revision).not.toBe('');
  });

  it('validates and normalizes tab preferences strictly on save and leniently on load', () => {
    const normalized = normalizeTabPreferences({
      defaultActiveTab: 'sources',
      defaultOpenTabs: ['sources', 'bogus', 'sources'],
      tabOrder: ['bos', 'sources', 'bogus'],
    });
    expect(normalized.tabOrder).toEqual(['bos', 'sources', ...ALL_TAB_IDS.filter(id => id !== 'bos' && id !== 'sources')]);
    expect(normalized.defaultOpenTabs).toEqual(['sources']);
    expect(normalized.defaultActiveTab).toBe('sources');
    expect(normalizeTabPreferences({ defaultOpenTabs: [], defaultActiveTab: 'bos' }).defaultOpenTabs).toEqual(DEFAULT_TABS);

    expect(() => validateTabPreferences({ defaultOpenTabs: [], defaultActiveTab: 'bos' })).toThrow('至少保留一个');
    expect(() => validateTabPreferences(null)).toThrow('格式不正确');
  });
});
