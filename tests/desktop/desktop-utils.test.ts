import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDesktopPaths } from '../../src/main/paths';
import { resolveInitialDir } from '../../src/main/native-utils';
import { buildPanelHeaders } from '../../src/main/protocol';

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

describe('buildPanelHeaders', () => {
  it('emits a hash-pinned CSP for inline scripts without external network access', () => {
    const headers = buildPanelHeaders('<html><script type="module">const a = 1;</script></html>');
    expect(headers['Content-Security-Policy']).toContain('default-src');
    expect(headers['Content-Security-Policy']).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(headers['Content-Security-Policy']).toContain("connect-src 'none'");
  });
});
