import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { SettingsStore } from '../settings.mjs';

const run = promisify(execFile);

test('concurrent cross-process saveProject calls never lose projects and release locks cleanly', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-settings-mp-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const settingsDir = join(base, 'settings');

  const workers = Array.from({ length: 8 }, (_, i) => {
    const script = `
      import { SettingsStore } from ${JSON.stringify(new URL('../settings.mjs', import.meta.url).href)};
      const store = new SettingsStore({ dir: process.argv[1] });
      await store.saveProject({ root: process.argv[2], project_name: '项目' + process.argv[3] });
    `;
    return run(process.execPath, ['--input-type=module', '-e', script, settingsDir, join(base, `proj-${i}`), String(i)], { timeout: 30_000 });
  });
  await Promise.all(workers);

  const store = new SettingsStore({ dir: settingsDir });
  const loaded = await store.load();
  for (let i = 0; i < 8; i++) {
    const found = Object.values(loaded.projects).some(p => p.root.toLowerCase() === join(base, `proj-${i}`).toLowerCase());
    assert.equal(found, true, `project ${i} survived concurrent saves from separate processes`);
  }
  const files = await readdir(settingsDir);
  assert.ok(!files.some(name => name.endsWith('.lock') || name.endsWith('.tmp')), 'no leftover lock or temp files');
});

test('saveProject optimistic expectedRevision detects concurrent writer and stale locks are reclaimed', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-settings-rev-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, 'settings');
  const storeA = new SettingsStore({ dir });
  const storeB = new SettingsStore({ dir });

  const initial = await storeA.load();
  const first = await storeA.saveProject({ root: join(base, 'p1'), project_name: 'first', expectedRevision: initial.revision });
  assert.ok(first.revision);
  await assert.rejects(
    storeB.saveProject({ root: join(base, 'p2'), project_name: 'second', expectedRevision: initial.revision }),
    /已在其他进程修改/,
  );
  // Without expectedRevision concurrent update still merges both projects
  await storeB.saveProject({ root: join(base, 'p2'), project_name: 'second' });
  const loaded = await storeB.load();
  assert.equal(Object.keys(loaded.projects).length, 2);

  // Simulate abandoned lock: pre-create lock file with old mtime
  const storeFast = new SettingsStore({ dir: join(base, 'lock-test'), lockTimeoutMs: 150 });
  await storeFast.saveProject({ root: join(base, 'base'), project_name: 'base' });
  const lockPath = join(base, 'lock-test', 'panel-settings.lock');
  await writeFile(lockPath, '{"token":"stale","pid":999999}', 'utf8');
  // Fresh lock blocks writer until timeout
  const { utimes } = await import('node:fs/promises');
  const now = new Date();
  await utimes(lockPath, now, now);
  await assert.rejects(storeFast.saveProject({ root: join(base, 'blocked'), project_name: 'blocked' }), /其他窗口写入/);
  // Stale lock (older than staleMs) is reclaimed automatically
  const past = new Date(Date.now() - 120_000);
  await utimes(lockPath, past, past);
  await storeFast.saveProject({ root: join(base, 'after-stale'), project_name: 'ok' });
  assert.equal(Object.keys((await storeFast.load()).projects).length, 2);
});

test('cross-process prompt savePromptPreferences with same revision yields exactly one winner and releases locks', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-prompt-mp-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const settingsDir = join(base, 'settings');
  const store = new SettingsStore({ dir: settingsDir });

  // Spawn 10 separate Node processes racing on the same initial empty revision.
  const workers = Array.from({ length: 10 }, (_, i) => {
    const script = `
      import { SettingsStore } from ${JSON.stringify(new URL('../settings.mjs', import.meta.url).href)};
      const store = new SettingsStore({ dir: process.argv[1] });
      try {
        await store.savePromptPreferences({ remember: true, selected: ${i} % 2 ? 'general' : 'codex', templates: [], revision: '' });
        process.stdout.write('WIN');
      } catch (err) {
        if (!/其他窗口更新/.test(err.message)) { console.error(err); process.exit(2); }
        process.stdout.write('CONFLICT');
      }
    `;
    return run(process.execPath, ['--input-type=module', '-e', script, settingsDir], { timeout: 30_000 });
  });
  const results = await Promise.all(workers);
  const winners = results.filter(r => r.stdout.trim() === 'WIN').length;
  assert.equal(winners, 1, 'exactly one process may commit a given prompt revision');
  const prefs = await store.loadPromptPreferences();
  assert.ok(prefs.revision, 'winning preferences persisted with new revision');

  // Sequential in-process same-store saves also keep working and leave no lock files behind.
  const next = await store.savePromptPreferences({ remember: true, selected: 'qoder', templates: [], revision: prefs.revision });
  assert.equal(next.selected, 'qoder');
  const files = await readdir(settingsDir);
  assert.ok(!files.some(name => name.includes('.lock') || name.endsWith('.tmp')), 'no leftover prompt lock or temp files');
});

test('project-level expectedProjectRevision merges different projects but rejects stale same-project writes', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-proj-rev-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, 'settings');
  const storeA = new SettingsStore({ dir });
  const storeB = new SettingsStore({ dir });
  const rootA = join(base, 'A');
  const rootB = join(base, 'B');

  await storeA.saveProject({ root: rootA, project_name: 'A0' });
  const loadedA = await storeA.load();
  const keyA = Object.keys(loadedA.projects)[0];
  const revA0 = loadedA.project_revisions[keyA];

  // Process B saves another project; A's project revision stays unchanged while file revision changes.
  await storeB.saveProject({ root: rootB, project_name: 'B0', expectedProjectRevision: '', expectedRevision: loadedA.revision });
  const savedA = await storeA.saveProject({ root: rootA, project_name: 'A1', expectedProjectRevision: revA0, expectedRevision: loadedA.revision });
  assert.ok(savedA.projects[keyA] && Object.keys(savedA.projects).length === 2, 'different-project changes merged despite stale file revision');

  // Now A's project changed underneath A2 (stale expectedProjectRevision) -> must reject and not overwrite.
  const revA1 = savedA.project_revisions[keyA];
  await storeB.saveProject({ root: rootA, project_name: 'B-wrote-A', expectedProjectRevision: revA1 });
  await assert.rejects(
    storeA.saveProject({ root: rootA, project_name: 'A-stale-overwrite', expectedProjectRevision: revA1 }),
    /已在其他进程修改/,
  );
  const final = await storeA.load();
  assert.equal(final.projects[keyA].project_name, 'B-wrote-A', 'stale same-project write did not overwrite other process');

  // Legacy project file without project_revisions still compatible and upgrades on save.
  const legacyDir = join(base, 'legacy');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(legacyDir, { recursive: true }));
  await writeFile(join(legacyDir, 'panel-settings.json'), JSON.stringify({ version: 1, projects: {}, recent_roots: [] }));
  const legacyStore = new SettingsStore({ dir: legacyDir });
  await legacyStore.saveProject({ root: rootA, project_name: '兼容旧文件' });
  assert.equal((await legacyStore.load()).projects[keyA].project_name, '兼容旧文件');
});

test('release never removes a replacement holder token file or non-empty lock directory', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-lock-release-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { acquireFileLock } = await import('../settings.mjs');
  const { readdir, readFile } = await import('node:fs/promises');
  const lockPath = join(base, 'panel-settings.lock');
  const release1 = await acquireFileLock(lockPath, { timeoutMs: 500 });
  // Simulate old token removed and a new holder token placed inside the directory.
  const existing = await readdir(lockPath);
  assert.equal(existing.length, 1);
  await rm(join(lockPath, existing[0]));
  const newTokenFile = 'replacement-token.owner';
  await writeFile(join(lockPath, newTokenFile), JSON.stringify({ token: 'new-holder-token', pid: process.pid, createdAt: Date.now() }), 'utf8');
  await release1();
  const afterNames = await readdir(lockPath);
  assert.deepEqual(afterNames, [newTokenFile], 'replacement holder token survived old owner release and rmdir');
});


test('live holder lock is never stolen when mtime is artificially aged; crashed holder lock is recoverable', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-lock-alive-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { acquireFileLock } = await import('../settings.mjs');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { utimes, readFile } = await import('node:fs/promises');

  const lockPath = join(base, 'live.lock');
  const childScript = `
    import { acquireFileLock } from ${JSON.stringify(new URL('../settings.mjs', import.meta.url).href)};
    const release = await acquireFileLock(process.argv[1], { staleMs: 60_000 });
    process.on('message', async msg => {
      if (msg === 'release') { await release(); process.send({ done: true }); process.exit(0); }
    });
    process.send({ locked: true });
    setInterval(() => {}, 1000);
  `;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', childScript, lockPath], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  await once(holder, 'message');
  t.after(() => { if (holder.exitCode === null) holder.kill('SIGKILL'); });

  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(lockPath, old, old);
  await assert.rejects(
    acquireFileLock(lockPath, { timeoutMs: 600, staleMs: 60_000 }),
    err => err.code === 'ESETTINGSLOCK',
    'live process holding lock must not be stolen by mtime aging',
  );

  const msgP = once(holder, 'message');
  holder.send('release');
  await msgP;
  await new Promise(r => holder.once('exit', r));

  const crashLock = join(base, 'crash.lock');
  const crasher = spawn(process.execPath, ['--input-type=module', '-e', childScript, crashLock], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  await once(crasher, 'message');
  crasher.kill('SIGKILL');
  await once(crasher, 'exit');
  const past = new Date(Date.now() - 10 * 60_000);
  await utimes(crashLock, past, past);
  const releaseAfterCrash = await acquireFileLock(crashLock, { timeoutMs: 2000, staleMs: 60_000 });
  await releaseAfterCrash();
  await assert.rejects(readFile(crashLock, 'utf8'), { code: 'ENOENT' }, 'lock removed cleanly after post-crash recovery');
});

test('concurrent contenders on one dead stale lock serialize without overlapping critical sections', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-lock-contend-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { acquireFileLock } = await import('../settings.mjs');
  const { utimes } = await import('node:fs/promises');
  const lockPath = join(base, 'shared.lock');
  await writeFile(lockPath, JSON.stringify({ pid: 999999, token: 'dead-token', createdAt: Date.now() - 300000 }), 'utf8');
  const past = new Date(Date.now() - 10 * 60_000);
  await utimes(lockPath, past, past);

  let inside = 0;
  let maxInside = 0;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await Promise.all(Array.from({ length: 6 }, async () => {
    const release = await acquireFileLock(lockPath, { timeoutMs: 8000, staleMs: 60_000 });
    inside++;
    maxInside = Math.max(maxInside, inside);
    await sleep(25);
    inside--;
    await release();
  }));
  assert.equal(maxInside, 1, 'no two holders inside critical section at once after stale recovery');
  const files = await readdir(base);
  assert.deepEqual(files, [], 'no leftover quarantine or lock files after all releases');
});


test('paused reclaimer rmdir cannot remove a live holder token created concurrently, preventing double entry', async t => {
  const base = await mkdtemp(join(tmpdir(), 'si-rmdir-race-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { default: fsDefault } = await import('node:fs/promises');
  const { mkdir, readdir, utimes, writeFile: writeFs } = fsDefault;
  const { syncBuiltinESMExports } = await import('node:module');
  const lockPath = join(base, 'rmdir-race.lock');

  await mkdir(lockPath);
  const past = new Date(Date.now() - 10 * 60_000);
  await utimes(lockPath, past, past);

  const { acquireFileLock } = await import('../settings.mjs');
  const origRmdir = fsDefault.rmdir;
  let intercepted = false;
  let releasePause;
  const pauseGate = new Promise(r => { releasePause = r; });
  let reachedRmdir;
  const reached = new Promise(r => { reachedRmdir = r; });

  fsDefault.rmdir = async function (target) {
    if (target === lockPath && !intercepted) {
      intercepted = true;
      reachedRmdir();
      await pauseGate;
    }
    return origRmdir.apply(this, arguments);
  };
  syncBuiltinESMExports();

  const aOutcome = acquireFileLock(lockPath, { timeoutMs: 1500, staleMs: 60_000 }).catch(err => err);
  try {
    await reached;
    assert.equal(intercepted, true, 'reclaimer A reached paused rmdir on stale directory');

    // While A is stalled before rmdir, place live holder B's fresh token inside the directory.
    const holderToken = 'holder-b-live-token.owner';
    await writeFs(join(lockPath, holderToken), JSON.stringify({ pid: process.pid, token: 'holder-b', createdAt: Date.now() }), 'utf8');

    // Third contender C must also fail to enter while B's token is inside the directory.
    await assert.rejects(acquireFileLock(lockPath, { timeoutMs: 250, staleMs: 60_000 }), err => err.code === 'ESETTINGSLOCK');

    // Resume A's delayed rmdir: must fail ENOTEMPTY because B's token file is inside.
    releasePause();
    const aResult = await aOutcome;
    assert.ok(aResult && aResult.code === 'ESETTINGSLOCK', 'A could not acquire by evicting B lock');

    const remaining = await readdir(lockPath);
    assert.deepEqual(remaining, [holderToken], 'B token file and lock directory remained intact after A and C');
  } finally {
    fsDefault.rmdir = origRmdir;
    syncBuiltinESMExports();
    releasePause();
  }
});
