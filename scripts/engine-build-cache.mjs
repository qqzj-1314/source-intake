import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

export const ENGINE_ENTRIES = ['source_intake.py', 'requirement_context.py', 'requirement_index.py', 'requirement_handoff.py'];

export async function readBuildStamp(stampPath) {
  try {
    const parsed = JSON.parse(await readFile(stampPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.sha256 !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function computeEngineStamp(scriptsDir, pyinstallerReq, hash = createHash('sha256')) {
  hash.update(String(pyinstallerReq));
  const pythonFiles = (await readdir(scriptsDir)).filter(name => name.endsWith('.py')).sort();
  for (const name of pythonFiles) {
    hash.update(name);
    hash.update(await readFile(join(scriptsDir, name)));
  }
  return hash.digest('hex');
}

export async function isEngineCacheValid({ distDir, stampPath, stamp, entries = ENGINE_ENTRIES, suffix = process.platform === 'win32' ? '.exe' : '', exists = existsSync }) {
  if (!entries.every(name => exists(join(distDir, basename(name, '.py') + suffix)))) return false;
  const previous = await readBuildStamp(stampPath);
  return Boolean(previous && previous.sha256 === stamp);
}
