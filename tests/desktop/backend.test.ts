import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { startDesktopBackend, type DesktopBackend, type NativeBridge } from '../../src/main/backend';
import type { BosClientLike } from '../../src/main/bos-client-manager';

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

  }, 30_000);

  const engineBinDir = resolve(process.cwd(), 'build/engine-bin');
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const bundledReady = ['source_intake', 'requirement_context', 'requirement_index', 'requirement_handoff']
    .every(name => existsSync(join(engineBinDir, name + exeSuffix)));

  it('has all four bundled engine exes built so Python-free tests never silently skip', () => {
    expect(bundledReady).toBe(true);
  });

  it('runs preview, import, index and context through bundled exes with an invalid Python path', async () => {
    settingsDir = await mkdtemp(join(tmpdir(), 'si-desktop-bundled-'));
    const workRoot = join(settingsDir, 'workspace');
    const projectRoot = join(workRoot, 'project');
    const sourceFile = join(workRoot, 'demo.js');
    await mkdir(workRoot, { recursive: true });
    await writeFile(sourceFile, 'var bundled = 1;\n');

    backend = await startDesktopBackend({
      pluginDir,
      settingsDir: join(settingsDir, 'prefs'),
      engineBinDir,
      python: join(settingsDir, 'nonexistent-python-must-not-run'),
      native: fakeNative(),
    });

    const preview = await backend.callTool('panel_preview', {
      session_id: randomUUID(),
      root: projectRoot,
      project_name: '打包内核测试',
      profile: 'hisui',
      routes: { csp: 'frontend/csp', js: 'frontend/scripts/dhcnewpro/dhcemc', css: 'frontend/scripts/dhcnewpro/dhcemc/css', cls: 'backend' },
      cls_layout: 'package',
      work_package: true,
      requirement: { id: 'BUNDLED-1', title: '免Python导入', description: 'bundled exes only', url: '' },
      sources: [{ path: sourceFile }],
    }) as { isError?: boolean; structuredContent?: { preview_id: string } };
    expect(preview.isError, JSON.stringify(preview)).not.toBe(true);

    const imported = await backend.callTool('panel_import', {
      preview_id: preview.structuredContent!.preview_id,
      conflict: 'skip',
    }) as { isError?: boolean; structuredContent?: { ok?: boolean } };
    expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
    expect(imported.structuredContent?.ok).toBe(true);
    expect(existsSync(join(projectRoot, 'frontend/scripts/dhcnewpro/dhcemc/demo.js'))).toBe(true);

    const listed = await backend.callTool('panel_list_requirements', { root: projectRoot, query: '' }) as {
      isError?: boolean;
      structuredContent?: { items?: Array<{ directory: string }> };
    };
    expect(listed.isError).not.toBe(true);
    const dir = listed.structuredContent?.items?.[0]?.directory;
    expect(dir).toBeTruthy();

    const engine = await import('../../plugin/engine.mjs');
    const context = await engine.readRequirementContext({ python: 'nonexistent-python', directory: dir }) as { ok?: boolean };
    expect(context.ok).not.toBe(false);

    const { stdout } = await promisify(execFile)(join(engineBinDir, 'requirement_handoff' + exeSuffix), ['read', '--directory', dir!], { encoding: 'utf8' });
    expect(JSON.parse(stdout).ok).toBe(true);
  }, 90_000);

  it('injects BOS env via manager and hot-swaps client on updateBosEnv without mutating process.env', async () => {
    settingsDir = await mkdtemp(join(tmpdir(), 'si-desktop-bos-'));
    const beforeEnvGw = process.env.IMEDWAY_GATEWAY_KEY;
    const beforeEnvTk = process.env.IMEDWAY_BOS_TOKEN;
    const closedCounts: number[] = [];
    const usedEnvs: Array<{ IMEDWAY_GATEWAY_KEY: string; IMEDWAY_BOS_TOKEN: string }> = [];

    backend = await startDesktopBackend({
      pluginDir,
      settingsDir: join(settingsDir, 'prefs'),
      native: fakeNative(),
      bosEnv: { IMEDWAY_GATEWAY_KEY: '', IMEDWAY_BOS_TOKEN: '' },
      bosClientFactory: ({ env }) => {
        const index = closedCounts.length;
        closedCounts.push(0);
        usedEnvs.push(env);
        const client: BosClientLike = {
          status: () => ({ configured: Boolean(env.IMEDWAY_GATEWAY_KEY && env.IMEDWAY_BOS_TOKEN), connected: false }),
          query: async () => ({}),
          close: async () => { closedCounts[index] += 1; },
        };
        return client;
      },
    });

    const statusOf = async () => {
      const res = await backend!.callTool('panel_bos_status', {}) as { structuredContent?: { configured?: boolean } };
      return Boolean(res.structuredContent?.configured);
    };
    expect(await statusOf()).toBe(false);

    await backend.updateBosEnv({ IMEDWAY_GATEWAY_KEY: 'ui-gw-secret', IMEDWAY_BOS_TOKEN: 'ui-tk-secret' });
    expect(await statusOf()).toBe(true);
    expect(closedCounts).toEqual([1, 0]);
    expect(usedEnvs[1].IMEDWAY_GATEWAY_KEY).toBe('ui-gw-secret');
    expect(process.env.IMEDWAY_GATEWAY_KEY).toBe(beforeEnvGw);
    expect(process.env.IMEDWAY_BOS_TOKEN).toBe(beforeEnvTk);
  });
});
