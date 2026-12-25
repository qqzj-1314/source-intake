import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveCliCommand } from '../engine.mjs';

const suffix = process.platform === 'win32' ? '.exe' : '';

test('resolveCliCommand prefers bundled executable when present and falls back to Python otherwise', t => {
  const dir = mkdtempSync(join(tmpdir(), 'si-bin-cmd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const script = join(dir, 'source_intake.py');
  writeFileSync(script, '# stub');
  const noExe = resolveCliCommand({ python: '/usr/bin/python3', script, args: ['history'], binDir: dir });
  assert.equal(noExe.command, '/usr/bin/python3');
  assert.deepEqual(noExe.argv, [script, 'history']);

  const exePath = join(dir, 'source_intake' + suffix);
  writeFileSync(exePath, '');
  const withExe = resolveCliCommand({ python: '/usr/bin/python3', script, args: ['history'], binDir: dir });
  assert.equal(withExe.command, exePath);
  assert.deepEqual(withExe.argv, ['history']);

  const unset = resolveCliCommand({ python: '/usr/bin/python3', script, args: ['plan'], binDir: undefined });
  assert.equal(unset.command, '/usr/bin/python3');
  assert.deepEqual(unset.argv, [script, 'plan']);
});

test('resolveCliCommand runs explicit executable engine path directly without Python', () => {
  const command = resolveCliCommand({ python: 'python', script: '/opt/si/source_intake.exe', args: ['history', '--root', 'x'] });
  assert.equal(command.command, '/opt/si/source_intake.exe');
  assert.deepEqual(command.argv, ['history', '--root', 'x']);
});
