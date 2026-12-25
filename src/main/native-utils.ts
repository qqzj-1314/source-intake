import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';

export function resolveInitialDir(initial: string | undefined): string | undefined {
  if (!initial || !initial.trim()) return undefined;
  const expanded = initial.trim().replace(/^~(?=$|[\\/])/, homedir());
  let current = resolve(expanded);
  for (;;) {
    try {
      if (existsSync(current) && statSync(current).isDirectory()) return current;
    } catch {
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
