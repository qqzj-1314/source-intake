import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDesktopPaths } from '../../src/main/paths';
import { resolveInitialDir } from '../../src/main/native-utils';
import { ENGINE_ENTRIES, computeEngineStamp, isEngineCacheValid, readBuildStamp } from '../../scripts/engine-build-cache.mjs';
import { writeFile, mkdir } from 'node:fs/promises';

describe('resolveDesktopPaths', () => {
  it('uses project root in development', () => {
    const paths = resolveDesktopPaths({ isPackaged: false, appPath: '/repo', resourcesPath: '/res' });
    expect(paths.pluginDir).toBe(join('/repo', 'plugin'));
    expect(paths.skillDir).toBe(join('/repo', 'skill'));
    expect(paths.engineBinDir).toBe(join('/repo', 'build', 'engine-bin'));
  });

  it('uses resourcesPath/source-intake when packaged', () => {
    const paths = resolveDesktopPaths({ isPackaged: true, appPath: '/app.asar', resourcesPath: '/res' });
    expect(paths.pluginDir).toBe(join('/res', 'source-intake', 'plugin'));
    expect(paths.engineBinDir).toBe(join('/res', 'source-intake', 'engine-bin'));
  });
});

describe('resolveInitialDir', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('walks up to the nearest existing parent directory', () => {
    dir = mkdtempSync(join(tmpdir(), 'si-initial-'));
    expect(resolveInitialDir(join(dir, 'a', 'b'))).toBe(dir);
    expect(resolveInitialDir(dir)).toBe(dir);
  });

  it('returns undefined for empty or invalid input', () => {
    expect(resolveInitialDir('')).toBeUndefined();
    expect(resolveInitialDir('   ')).toBeUndefined();
  });
});

describe('desktop main process and renderer source have no legacy DOM bridge', () => {
  it('contains no iframe, si-panel protocol or __siBridge usage', () => {
    const mainIndex = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8');
    const appTsx = readFileSync(join(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8');
    const html = readFileSync(join(process.cwd(), 'src/renderer/index.html'), 'utf8');
    const panelJs = readFileSync(join(process.cwd(), 'plugin/panel.js'), 'utf8');
    for (const text of [mainIndex, appTsx, panelJs]) {
      expect(text).not.toContain('__siBridge');
      expect(text).not.toContain('si-panel');
    }
    expect(mainIndex).not.toContain('protocol.handle');
    expect(appTsx.toLowerCase()).not.toContain('<iframe');
    expect(html).not.toContain('si-panel:');
  });
});

describe('engine build cache', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('reuses valid cache, rejects corrupt stamp or missing binaries, and detects source changes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'si-engine-cache-'));
    const distDir = join(dir, 'bin');
    const scriptsDir = join(dir, 'scripts');
    await mkdir(distDir, { recursive: true });
    await mkdir(scriptsDir, { recursive: true });
    for (const name of ENGINE_ENTRIES) {
      await writeFile(join(distDir, name.replace('.py', '.exe')), 'MZ');
      await writeFile(join(scriptsDir, name), `print('${name}')\n`);
    }
    await writeFile(join(scriptsDir, 'handoff_store.py'), 'HELPER = 1\n');
    const stampPath = join(distDir, '.build-stamp.json');
    const stamp1 = await computeEngineStamp(scriptsDir, 'pyinstaller>=6.0,<7.0');
    await writeFile(stampPath, JSON.stringify({ sha256: stamp1 }));

    expect(await isEngineCacheValid({ distDir, stampPath, stamp: stamp1, suffix: '.exe' })).toBe(true);

    await writeFile(stampPath, '{ broken json');
    expect(await readBuildStamp(stampPath)).toBeNull();
    expect(await isEngineCacheValid({ distDir, stampPath, stamp: stamp1, suffix: '.exe' })).toBe(false);

    await writeFile(stampPath, JSON.stringify({ sha256: stamp1 }));
    await writeFile(join(scriptsDir, 'handoff_store.py'), 'HELPER = 2\n');
    const stamp2 = await computeEngineStamp(scriptsDir, 'pyinstaller>=6.0,<7.0');
    expect(stamp2).not.toBe(stamp1);
    expect(await isEngineCacheValid({ distDir, stampPath, stamp: stamp2, suffix: '.exe' })).toBe(false);

    rmSync(join(distDir, 'requirement_context.exe'));
    expect(await isEngineCacheValid({ distDir, stampPath, stamp: stamp1, suffix: '.exe' })).toBe(false);
  });
});
