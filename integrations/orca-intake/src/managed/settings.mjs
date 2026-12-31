import { lstat, mkdir, readFile, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Locks are atomic directories containing one immutable owner token file per holder.
// Mutual exclusion never relies on renaming lockPath: a holder only deletes its own
// specific token file and rmdir() only removes an EMPTY directory (ENOTEMPTY otherwise).
const OWNER_SUFFIX = '.owner';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function parseLockInfo(raw) {
  try {
    const value = JSON.parse(String(raw || ''));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { pid: Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null };
    }
  } catch { /* Damaged JSON */ }
  return { pid: null };
}

function stillOld(mtimeMs, staleMs) {
  return Date.now() - mtimeMs > staleMs;
}

async function cleanupStaleLockEntry(lockPath, staleMs) {
  const info = await lstat(lockPath).catch(() => null);
  if (!info) return;

  // Legacy plain-file lock from older versions: only reclaim when stale and holder dead/damaged.
  if (!info.isDirectory()) {
    if (!info.isFile() || !stillOld(info.mtimeMs, staleMs)) return;
    const { pid } = parseLockInfo(await readFile(lockPath, 'utf8').catch(() => ''));
    if (pid !== null && isPidAlive(pid)) return;
    const recheck = await lstat(lockPath).catch(() => null);
    if (!recheck || !recheck.isFile() || recheck.mtimeMs !== info.mtimeMs) return;
    await unlink(lockPath).catch(() => {});
    return;
  }

  // Lock directory: never touch a freshly created directory that may still be writing its token.
  if (!stillOld(info.mtimeMs, staleMs)) return;
  const names = await readdir(lockPath).catch(() => null);
  if (!names) return;
  for (const name of names) {
    if (!name.endsWith(OWNER_SUFFIX)) continue;
    const filePath = join(lockPath, name);
    const st = await stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;
    const { pid } = parseLockInfo(await readFile(filePath, 'utf8').catch(() => ''));
    if (pid !== null) {
      if (isPidAlive(pid)) continue; // Live token file is never deleted (even if mtime aged).
      // Confirmed dead process (ESRCH); token files are immutable (written once with wx).
    } else if (!stillOld(st.mtimeMs, staleMs)) {
      continue; // Damaged or half-written token: only clean once past staleMs.
    }
    await unlink(filePath).catch(() => {});
  }
  // Atomic rmdir only removes an empty directory; if any holder token remains it fails with ENOTEMPTY.
  await rmdir(lockPath).catch(() => {});
}

export async function acquireFileLock(lockPath, { timeoutMs = 15000, staleMs = 60_000, label = '项目设置' } = {}) {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let busyRetries = 0;
  for (;;) {
    try {
      await mkdir(lockPath);
    } catch (error) {
      // Windows can briefly return EPERM while another contender's unlink or
      // rmdir is still pending. Never claim the lock or remove anything on EPERM.
      if (process.platform === 'win32' && error?.code === 'EPERM' && busyRetries++ < 4 && Date.now() < deadline) {
        await sleep(25 * busyRetries);
        continue;
      }
      if (error?.code !== 'EEXIST') throw error;
      busyRetries = 0;
      await cleanupStaleLockEntry(lockPath, staleMs);
      if (Date.now() >= deadline) {
        const err = new Error(`${label}正被其他窗口写入，请稍后重试。`);
        err.code = 'ESETTINGSLOCK';
        throw err;
      }
      await sleep(25 + Math.floor(Math.random() * 50));
      continue;
    }

    // We own this freshly created directory; publish our unique immutable owner token inside it.
    const token = randomUUID();
    const ownerPath = join(lockPath, `${token}${OWNER_SUFFIX}`);
    try {
      await writeFile(ownerPath, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), { flag: 'wx' });
    } catch (error) {
      await rmdir(lockPath).catch(() => {});
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      // Delete only our own specific token file, then remove only if the directory is empty.
      await unlink(ownerPath).catch(() => {});
      await rmdir(lockPath).catch(() => {});
    };
  }
}
