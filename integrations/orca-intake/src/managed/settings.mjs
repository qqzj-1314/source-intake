import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const MAX_RECENT = 8;
const KINDS = ['csp', 'js', 'css', 'cls'];

export const PROMPT_BUILTIN_IDS = Object.freeze([
  'general', 'codex', 'qoder', 'board',
  'orca-standard', 'orca-review', 'orca-parallel', 'orca-team',
  'analysis', 'resume',
]);
const MAX_CUSTOM_TEMPLATES = 30;
const MAX_TEMPLATE_NAME = 50;
const MAX_TEMPLATE_BODY = 12000;
const CUSTOM_PROMPT_ID = /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultPromptPreferences() {
  return { remember: true, selected: 'general', templates: [], revision: '' };
}

function normalizePromptTemplates(value) {
  if (!Array.isArray(value)) throw new Error('提示词模板列表格式无效。');
  if (value.length > MAX_CUSTOM_TEMPLATES) throw new Error(`自定义模板最多 ${MAX_CUSTOM_TEMPLATES} 个。`);
  const templates = [];
  const ids = new Set();
  const names = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('提示词模板格式无效。');
    if (Object.keys(item).some(key => !['id', 'name', 'body'].includes(key))) {
      throw new Error('提示词模板只能包含 id、name 和 body 字段。');
    }
    const { id, name, body } = item;
    if (typeof id !== 'string' || !CUSTOM_PROMPT_ID.test(id)) throw new Error('自定义模板 ID 格式无效。');
    const normalizedId = id.toLowerCase();
    if (ids.has(normalizedId)) throw new Error('模板 ID 不能重复。');
    ids.add(normalizedId);
    if (typeof name !== 'string') throw new Error(`模板名称需为 1-${MAX_TEMPLATE_NAME} 个字符。`);
    const normalizedName = name.trim();
    if (!normalizedName || normalizedName.length > MAX_TEMPLATE_NAME) {
      throw new Error(`模板名称需为 1-${MAX_TEMPLATE_NAME} 个字符。`);
    }
    const nameKey = normalizedName.toLowerCase();
    if (names.has(nameKey)) throw new Error('模板名称不能重复。');
    names.add(nameKey);
    if (typeof body !== 'string' || !body.trim()) throw new Error('模板正文不能为空。');
    if (body.length > MAX_TEMPLATE_BODY) throw new Error(`模板正文最多 ${MAX_TEMPLATE_BODY} 个字符。`);
    templates.push({ id: normalizedId, name: normalizedName, body });
  }
  return templates;
}

function normalizePromptSelected(selected, remember, templates) {
  if (!remember) return 'general';
  if (typeof selected !== 'string') throw new Error('所选提示词模板无效。');
  if (PROMPT_BUILTIN_IDS.includes(selected)) return selected;
  const normalized = selected.toLowerCase();
  if (CUSTOM_PROMPT_ID.test(normalized) && templates.some(item => item.id === normalized)) return normalized;
  throw new Error('所选提示词模板不存在。');
}

export function defaultSettingsDir(env = process.env) {
  const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'SourceIntake');
}

function asText(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function normalizeRoutes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const routes = {};
  for (const kind of KINDS) {
    if (typeof value[kind] === 'string') routes[kind] = value[kind];
  }
  return Object.keys(routes).length ? routes : null;
}

function normalizeProject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const profile = value.profile === 'flat' ? 'flat' : 'hisui';
  return {
    root: asText(value.root, 4096),
    project_name: asText(value.project_name, 200),
    profile,
    routes: normalizeRoutes(value.routes) || {},
    cls_layout: value.cls_layout === 'fullname' ? 'fullname' : 'package',
  };
}

async function readJson(path) {
  try {
    await access(path, constants.F_OK);
  } catch {
    return { value: null, error: null };
  }
  try {
    return { value: JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')), error: null };
  } catch (error) {
    return { value: null, error: `读取 ${path} 失败：${error.message}` };
  }
}

export async function canonicalRoot(root) {
  const text = String(root || '').trim();
  if (!text) return '';
  const expanded = text.replace(/^~(?=$|[\\/])/, homedir());
  const absolute = resolve(expanded);
  try {
    return (await realpath(absolute)).toLowerCase();
  } catch {
    return absolute.toLowerCase();
  }
}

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

export class SettingsStore {
  constructor({ dir = defaultSettingsDir(), lockTimeoutMs = 15000 } = {}) {
    this.dir = dir;
    this.panelPath = join(dir, 'panel-settings.json');
    this.panelLockPath = join(dir, 'panel-settings.lock');
    this.legacyPath = join(dir, 'settings.json');
    this.promptPath = join(dir, 'prompt-preferences.json');
    this.promptLockPath = join(dir, 'prompt-preferences.lock');
    this.promptSaveQueue = Promise.resolve();
    this.projectSaveQueue = Promise.resolve();
    this.lockTimeoutMs = lockTimeoutMs;
  }

  async load() {
    const [panelRead, legacyRead] = await Promise.all([readJson(this.panelPath), readJson(this.legacyPath)]);
    const warnings = [];
    if (panelRead.error) warnings.push(panelRead.error);
    if (legacyRead.error) warnings.push(legacyRead.error);
    const panel = panelRead.value && typeof panelRead.value === 'object' ? panelRead.value : {};
    const legacy = legacyRead.value && typeof legacyRead.value === 'object' ? legacyRead.value : {};

    const recent = [];
    const seen = new Set();
    for (const value of [...(Array.isArray(panel.recent_roots) ? panel.recent_roots : []),
      ...(Array.isArray(legacy.recent_roots) ? legacy.recent_roots : [])]) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const key = value.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      recent.push(value.trim());
      if (recent.length >= MAX_RECENT) break;
    }

    // Legacy keys may use different separators for the same saved directory.
    // Prefer panel settings by both stored key and project root.
    const projects = {};
    const panelRoots = new Set();
    for (const source of [panel.projects, legacy.projects]) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        const project = normalizeProject(value);
        if (!project || Object.hasOwn(projects, key)) continue;
        if (source === panel.projects) {
          if (project.root) panelRoots.add(project.root);
        } else if (panelRoots.has(project.root)) {
          continue;
        }
        projects[key] = project;
      }
    }
    const projectRevisions = {};
    if (panel.project_revisions && typeof panel.project_revisions === 'object' && !Array.isArray(panel.project_revisions)) {
      for (const [k, v] of Object.entries(panel.project_revisions)) {
        if (typeof v === 'string') projectRevisions[k] = v;
      }
    }
    return {
      recent_roots: recent,
      projects,
      project_revisions: projectRevisions,
      revision: typeof panel.revision === 'string' ? panel.revision : '',
      paths: {
        panel: this.panelPath,
        legacy: legacyRead.value ? this.legacyPath : null,
        legacy_exists: Boolean(legacyRead.value),
      },
      warnings,
    };
  }

  saveProject(input) {
    const run = this.projectSaveQueue.then(() => this.writeProject(input));
    this.projectSaveQueue = run.catch(() => {});
    return run;
  }

  async writeProject({
    root, project_name = '', profile = 'hisui', routes = {}, cls_layout = 'package',
    expectedRevision, expectedProjectRevision,
  }) {
    const displayRoot = resolve(String(root).trim().replace(/^~(?=$|[\\/])/, homedir()));
    if (!displayRoot || !isAbsolute(displayRoot)) throw new Error('项目目录无效。');
    const key = await canonicalRoot(displayRoot);
    const release = await acquireFileLock(this.panelLockPath, { timeoutMs: this.lockTimeoutMs, label: '项目设置' });
    try {
      const current = await readJson(this.panelPath);
      if (current.error) throw new Error(current.error);
      const panel = current.value && typeof current.value === 'object' ? current.value : {};
      const currentRevision = typeof panel.revision === 'string' ? panel.revision : '';
      const projectRevs = panel.project_revisions && typeof panel.project_revisions === 'object' ? panel.project_revisions : {};
      const currentProjectRevision = typeof projectRevs[key] === 'string' ? projectRevs[key] : '';
      // Same-project stale write is always rejected; changes to other projects merge inside the lock.
      const staleProject = expectedProjectRevision !== undefined
        ? expectedProjectRevision !== currentProjectRevision
        : (expectedRevision !== undefined && expectedRevision !== currentRevision);
      if (staleProject) {
        const err = new Error(`项目“${project_name || displayRoot}”的设置已在其他进程修改，请重新加载核对后再保存。`);
        err.code = 'EREVISION';
        throw err;
      }
      const previous = panel.projects && typeof panel.projects === 'object' ? panel.projects : {};
      const recent = (Array.isArray(panel.recent_roots) ? panel.recent_roots : [])
        .filter(value => typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== displayRoot.toLowerCase());
      recent.unshift(displayRoot);
      panel.version = 1;
      panel.revision = randomUUID();
      panel.project_revisions = { ...projectRevs, [key]: randomUUID() };
      panel.recent_roots = recent.slice(0, MAX_RECENT);
      panel.projects = {
        ...previous,
        [key]: {
          root: displayRoot,
          project_name: asText(project_name, 200),
          profile: profile === 'flat' ? 'flat' : 'hisui',
          routes: normalizeRoutes(routes) || {},
          cls_layout: cls_layout === 'fullname' ? 'fullname' : 'package',
        },
      };
      await mkdir(dirname(this.panelPath), { recursive: true });
      const temporary = `${this.panelPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await writeFile(temporary, `${JSON.stringify(panel, null, 2)}\n`, 'utf8');
      await rename(temporary, this.panelPath);
      return await this.load();
    } finally {
      await release();
    }
  }

  async loadPromptPreferences() {
    const read = await readJson(this.promptPath);
    if (read.error || !read.value) return defaultPromptPreferences();
    try {
      const value = read.value;
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid');
      if (typeof value.remember !== 'boolean') throw new Error('invalid');
      if (typeof value.revision !== 'string' || !value.revision) throw new Error('invalid');
      const templates = normalizePromptTemplates(value.templates);
      const selected = normalizePromptSelected(value.selected, value.remember, templates);
      return { remember: value.remember, selected, templates, revision: value.revision };
    } catch {
      return defaultPromptPreferences();
    }
  }

  savePromptPreferences(input) {
    const run = this.promptSaveQueue.then(() => this.writePromptPreferences(input));
    this.promptSaveQueue = run.catch(() => {});
    return run;
  }

  async writePromptPreferences({ remember, selected, templates, revision } = {}) {
    if (typeof revision !== 'string') throw new Error('revision 格式无效。');
    if (typeof remember !== 'boolean') throw new Error('记忆开关格式无效。');
    const release = await acquireFileLock(this.promptLockPath, { timeoutMs: this.lockTimeoutMs, label: '提示词模板设置' });
    try {
      const current = await this.loadPromptPreferences();
      if (revision !== current.revision) throw new Error('提示词模板已在其他窗口更新，请重新读取后再保存。');
      const normalizedTemplates = normalizePromptTemplates(templates);
      const normalizedSelected = normalizePromptSelected(selected, remember, normalizedTemplates);
      const saved = {
        remember,
        selected: normalizedSelected,
        templates: normalizedTemplates,
        revision: randomUUID(),
      };
      await mkdir(dirname(this.promptPath), { recursive: true });
      const temporary = `${this.promptPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
      await writeFile(temporary, `${JSON.stringify(saved, null, 2)}\n`, 'utf8');
      await rename(temporary, this.promptPath);
      return saved;
    } finally {
      await release();
    }
  }
}
