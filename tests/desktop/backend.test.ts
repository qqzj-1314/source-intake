import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { startDesktopBackend, type DesktopBackend, type NativeBridge } from '../../src/main/backend';

const pluginDir = resolve(process.cwd(), 'plugin');

function fakeNative(overrides: Partial<NativeBridge> = {}): NativeBridge {
  return {
    clipboard: async () => ({ ok: true, kind: 'text', text: 'hello from electron' }),
    screenshot: async () => ({ ok: true, note: 'empty' }),
    chooseDirectory: async () => ({ ok: true, canceled: true, path: null }),
    chooseFiles: async () => ({ ok: true, canceled: true, paths: [] }),
    ...overrides,
  };
}

describe('startDesktopBackend', () => {
  let backend: DesktopBackend | undefined;
  let settingsDir: string | undefined;

  afterEach(async () => {
    await backend?.close();
    backend = undefined;
    if (settingsDir) await rm(settingsDir, { recursive: true, force: true });
    settingsDir = undefined;
  });

  it('loads the real plugin server, exposes only app-only tools and runs native bridge tools', async () => {
    settingsDir = await mkdtemp(join(tmpdir(), 'si-desktop-test-'));
    const chosenDir = join(settingsDir, 'chosen-project');
    backend = await startDesktopBackend({
      pluginDir,
      settingsDir,
      native: fakeNative({
        chooseDirectory: async () => ({ ok: true, canceled: false, path: chosenDir }),
      }),
    });

    const state = (await backend.callTool('panel_state', {})) as { structuredContent?: Record<string, unknown> };
    expect(state.structuredContent).toBeTruthy();
    expect(state.structuredContent).toHaveProperty('settings');

    const chosen = (await backend.callTool('panel_choose_directory', {})) as {
      structuredContent?: { canceled?: boolean; path?: string };
    };
    expect(chosen.structuredContent).toMatchObject({ canceled: false, path: chosenDir });

    await expect(backend.callTool('open_panel', {})).rejects.toThrow('该工具不属于面板');
    await expect(backend.callTool('panel_nonexistent', {})).rejects.toThrow('该工具不属于面板');

    const html = await backend.panelHtml();
    expect(html).toContain('<script type="module">');
    expect(html).not.toContain('<script src=');
  }, 30_000);
});
