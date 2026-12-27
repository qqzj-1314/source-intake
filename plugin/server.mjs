import { previewSchema, importSchema, saveSettingsSchema, buildRequest, fsListSchema, fsReadSchema } from './contracts.mjs';
export { buildRequest } from './contracts.mjs';
import { readFile, mkdtemp, writeFile, rm, realpath, open, lstat, stat } from 'node:fs/promises';
import { decodeRaster, inspectRaster, MAX_IMAGE_BYTES } from './image-format.mjs';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join, dirname, basename, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DEFAULT_ENGINE, EngineError, applyPlan, detectPython, planRequest, listRequirementPackages } from './engine.mjs';
import { NativeError, createNativeBridge } from './native.mjs';
import { PreviewCache, PreviewError } from './preview-cache.mjs';
import { SettingsStore } from './settings.mjs';
import { createOrcaTargets } from './orca-targets.mjs';
import { bosQuerySchema, createBosClient, normalizeBosRequirement } from './bos-client.mjs';
import { buildBosRawRecordSnapshot, collectBosMaterials, safeExtension } from './bos-materials.mjs';
import { createRemoteReader } from './remote-reader.mjs';
import { createRemoteV2Client } from './remote-v2-client.mjs';
import { createRemoteV2Admin } from './remote-v2-admin.mjs';
import { listProjectDirectory, readProjectFile, readPreviewTarget } from './file-browser.mjs';

export const PANEL_URI = 'ui://source-intake/panel/v1';
export const mimeType = 'text/html;profile=mcp-app';
const ui = { prefersBorder: false, csp: {} };
const KINDS = ['csp', 'js', 'css', 'cls'];
const promptPreferencesSchema = z.object({
  remember: z.boolean(),
  selected: z.string(),
  templates: z.array(z.object({
    id: z.string(),
    name: z.string(),
    body: z.string(),
  }).strict()),
  revision: z.string(),
}).strict();
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const toolError = error => ({ isError: true, content: [{ type: 'text', text: error?.message || '操作失败，请重试。' }] });

let builtHtml;
export async function panelHtml() {
  return builtHtml ??= buildHtml();
}

async function buildHtml() {
  const [html, bridge, panel] = await Promise.all(['panel.html', 'panel-bridge.js', 'panel.js']
    .map(name => readFile(new URL(name, import.meta.url), 'utf8')));
  const script = `${normalizeBosRequirement.toString()};\n${bridge}\n${panel}`.replace(/<\/script/gi, '<\\/script');
  return html
    .replace('<script src="/panel-bridge.js" defer></script>', '')
    .replace('<script src="/panel.js" defer></script>', `<script type="module">${script}</script>`);
}

function sanitizeNote(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : undefined;
}

function sanitizePaths(value) {
  return Array.isArray(value)
    ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
    : [];
}

export async function createServer({
  python, engine, settingsDir, native, previewTtlMs, now, randomId, serverName = 'source_intake', bos, bosMaterials, remote, remoteV2, remoteV2Admin,
  orcaLauncher = async input => (await import('./orca-launch.mjs')).launchOrca(input),
} = {}) {
  const orca = createOrcaTargets(orcaLauncher);
  const remoteReader = createRemoteReader({ ...(remote || {}), ...(now ? { now } : {}) });
  const remoteV2Client = createRemoteV2Client({ ...(remoteV2 || {}), ...(now ? { now } : {}) });
  const remoteV2AdminClient = createRemoteV2Admin({ ...(remoteV2?.configDir ? { configDir: remoteV2.configDir } : {}), ...(remoteV2Admin || {}) });
  const bosClient = bos || createBosClient();
  const bosMaterialOptions = { ...(bosMaterials || {}) };
  const pythonPath = python || await detectPython();
  const enginePath = engine || process.env.SOURCE_INTAKE_ENGINE || DEFAULT_ENGINE;
  const store = new SettingsStore(settingsDir ? { dir: settingsDir } : {});
  const nativeBridge = native || createNativeBridge({ python: pythonPath });
  const previews = new PreviewCache({ ttlMs: previewTtlMs, now, randomId });
  const screenshotDirs = new Set();
  const imageFiles = new Map();
  let stagedImageBytes = 0;
  const bosMaterialDirs = new Map();
  const bosSessionDirs = new Map();
  const pendingCollections = new Map();
  let stagedBosBytes = 0;
  const projectRoots = new Map();
  const previewablePaths = new Map();
  const stagedPaths = new Set();
  const stageTokens = new Map();
  const rootPath = value => resolve(value.trim().replace(/^~(?=$|[\\/])/, homedir()));
  const rootKey = path => process.platform === 'win32' ? path.toLowerCase() : path;

  // Pin the nearest existing ancestor as well, since a new project may not exist yet.
  async function canonicalTarget(path) {
    let current = path;
    const missing = [];
    for (;;) {
      try { return join(await realpath(current), ...missing); }
      catch (error) {
        if (error.code !== 'ENOENT' || dirname(current) === current) throw error;
        missing.unshift(basename(current));
        current = dirname(current);
      }
    }
  }
  async function registerProjectRoot(path) {
    if (typeof path !== 'string' || !path.trim()) return;
    const absolute = rootPath(path);
    let pinned;
    try { pinned = await canonicalTarget(absolute); } catch { /* Report inaccessible trees on expansion. */ }
    projectRoots.set(rootKey(absolute), { absolute, pinned });
  }
  async function lookupProjectRoot(value) {
    const entry = projectRoots.get(rootKey(rootPath(value)));
    if (!entry) return null;
    const info = await lstat(entry.absolute).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (info?.isSymbolicLink()) throw new Error('项目根目录是符号链接或目录联接，请选择实际目录。');
    const actual = await canonicalTarget(entry.absolute);
    if (entry.pinned && rootKey(actual) !== rootKey(entry.pinned)) throw new Error('项目真实目录已变化，请重新选择目录。');
    entry.pinned = actual;
    return actual;
  }
  function registerSavedRoots(settings) {
    // Listing projects must not probe every disk or offline network share at startup.
    const roots = Object.values(settings?.projects || {}).map(project => project?.root);
    for (const path of [...roots, ...(settings?.recent_roots || [])]) {
      if (!path?.trim()) continue;
      const absolute = rootPath(path);
      if (!projectRoots.has(rootKey(absolute))) projectRoots.set(rootKey(absolute), { absolute });
    }
  }
  async function registerStagedFile(filePath) {
    const absolute = resolve(filePath);
    try {
      const actual = await realpath(absolute);
      previewablePaths.set(absolute, actual);
      stagedPaths.add(absolute);
      const stageId = randomUUID();
      stageTokens.set(stageId, { path: absolute, realPath: actual });
      while (stageTokens.size > 5000) stageTokens.delete(stageTokens.keys().next().value);
      return stageId;
    } catch { return undefined; }
  }
  async function authorizeImages(paths) {
    for (const path of paths) {
      try {
        const actual = await realpath(path);
        imageFiles.set(resolve(path), actual);
        previewablePaths.set(resolve(path), actual);
      } catch { /* Selection remains usable even if the file later disappears. */ }
    }
  }
  async function stageImage(bytes, format) {
    if (screenshotDirs.size >= 50 || stagedImageBytes + bytes.length > 64 * 1024 * 1024) throw new Error('本连接暂存图片已达上限，请先导入已收集的材料，再重启插件连接。');
    const dir = await mkdtemp(join(tmpdir(), 'source-intake-screenshot-'));
    screenshotDirs.add(dir);
    const path = join(dir, `粘贴图片-${randomUUID().slice(0, 8)}.${format.extension}`);
    await writeFile(path, bytes);
    stagedImageBytes += bytes.length;
    await authorizeImages([path]);
    return { canceled: false, path, mime_type: format.mime_type, bytes: bytes.length };
  }
  const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  const server = new McpServer({ name: serverName, version });
  async function removeTempDir(directory, prefix) {
    try {
      const actual = await realpath(directory);
      const temp = await realpath(tmpdir());
      if (dirname(actual).toLowerCase() !== temp.toLowerCase() || !basename(actual).startsWith(prefix)) return;
      await rm(actual, { recursive: true, force: true });
    } catch { /* Already removed or no longer safe to clean. */ }
  }
  async function cleanupBosDir(directory) {
    const bytes = bosMaterialDirs.get(directory) || 0;
    for (const [session, dir] of bosSessionDirs) {
      if (dir === directory) bosSessionDirs.delete(session);
    }
    const prefix = `${resolve(directory)}${sep}`.toLowerCase();
    for (const key of [...imageFiles.keys()]) {
      if (key.toLowerCase().startsWith(prefix)) imageFiles.delete(key);
    }
    for (const path of stagedPaths) {
      if (path.toLowerCase().startsWith(prefix)) {
        stagedPaths.delete(path);
        previewablePaths.delete(path);
      }
    }
    for (const [token, entry] of stageTokens) {
      if (entry.path.toLowerCase().startsWith(prefix)) stageTokens.delete(token);
    }
    await removeTempDir(directory, 'source-intake-bos-');
    if (bosMaterialDirs.delete(directory)) stagedBosBytes = Math.max(0, stagedBosBytes - bytes);
  }
  async function cleanupScreenshots() {
    const temp = await realpath(tmpdir());
    await Promise.allSettled([...screenshotDirs].map(async path => {
      const actual = await realpath(path);
      if (dirname(actual).toLowerCase() !== temp.toLowerCase() || !basename(actual).startsWith('source-intake-screenshot-')) return;
      await rm(actual, { recursive: true, force: true });
      screenshotDirs.delete(path);
    }));
  }
  async function cleanupBosMaterials() {
    pendingCollections.clear();
    await Promise.allSettled([...bosMaterialDirs.keys()].map(path => cleanupBosDir(path)));
  }
  async function collectPanelBosMaterials({ record, truncated, session_id }, checkCurrent) {
    const snapshot = buildBosRawRecordSnapshot(record, { truncated });
    const collected = await collectBosMaterials(record, { ...bosMaterialOptions, truncated });
    checkCurrent();
    if (session_id) {
      const previous = bosSessionDirs.get(session_id);
      if (previous) await cleanupBosDir(previous);
    }
    const totalBytes = snapshot.bytes.length + collected.items.reduce((sum, item) => sum + item.bytes.length, 0);
    if (bosMaterialDirs.size >= 50 || stagedBosBytes + totalBytes > 128 * 1024 * 1024) {
      throw new Error('本连接暂存的 BOS 材料已达上限，请先导入已收集的材料，再重启插件连接。');
    }
    const dir = await mkdtemp(join(tmpdir(), 'source-intake-bos-'));
    try {
      const writeStaged = async (localName, bytes) => {
        const target = join(dir, localName);
        await writeFile(target, bytes);
        await authorizeImages([target]);
        const stageId = await registerStagedFile(target);
        return { target, stageId };
      };
      const stagedSnapshot = await writeStaged(`0000-${randomUUID().slice(0, 8)}.json`, snapshot.bytes);
      const snapshotPath = stagedSnapshot.target;
      const materials = [];
      for (let index = 0; index < collected.items.length; index++) {
        const item = collected.items[index];
        const localName = `${String(index + 1).padStart(4, '0')}-${randomUUID().slice(0, 8)}${safeExtension(item.filename)}`;
        const { target: path, stageId } = await writeStaged(localName, item.bytes);
        materials.push({
          path,
          filename: item.filename,
          source: item.source,
          source_url: item.url,
          bytes: item.bytes.length,
          ...(stageId ? { stage_id: stageId } : {}),
          ...(item.attachment_index !== undefined ? { attachment_index: item.attachment_index } : {}),
        });
      }
      checkCurrent();
      bosMaterialDirs.set(dir, totalBytes);
      stagedBosBytes += totalBytes;
      if (session_id) bosSessionDirs.set(session_id, dir);
      return {
        snapshot: { path: snapshotPath, filename: snapshot.filename, bytes: snapshot.bytes.length,
          ...(stagedSnapshot.stageId ? { stage_id: stagedSnapshot.stageId } : {}) },
        materials,
        failures: collected.failures,
        warnings: collected.warnings,
        truncated: snapshot.truncated,
      };
    } catch (error) {
      await cleanupBosDir(dir);
      throw error;
    }
  }
  const close = server.close.bind(server);
  server.close = async () => {
    await close();
    await Promise.all([cleanupScreenshots(), cleanupBosMaterials(), remoteReader.close(), remoteV2Client.close(), remoteV2AdminClient.close(), bosClient.close()]);
  };
  server.server.onclose = () => {
    void cleanupScreenshots();
    void cleanupBosMaterials();
    void remoteReader.close();
    void remoteV2Client.close();
    void bosClient.close();
  };

  server.registerTool('panel_screenshot', {
    title: '收集剪贴板截图',
    description: '仅响应用户点击读取剪贴板截图，暂存PNG供需求附件导入。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async () => {
    try {
      const captured = await nativeBridge.screenshot();
      if (!captured?.png_base64) return result({ canceled: true, note: captured?.note || '剪贴板中没有截图，可选择已保存的图片。' });
      const image = decodeRaster(captured.png_base64, 'image/png');
      return result(await stageImage(image.bytes, image));
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_add_image', {
    title: '添加本次粘贴的图片', description: '仅接收用户在输入区本次paste事件提供的图片字节，暂存为附件；不读取系统剪贴板。App-only。',
    inputSchema: z.object({ image_base64: z.string().min(1).max(28_000_000), mime_type: z.string().max(100) }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ image_base64, mime_type }) => {
    try {
      const image = decodeRaster(image_base64, mime_type);
      return result(await stageImage(image.bytes, image));
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_image_preview', {
    title: '预览已收集的图片', description: '仅只读本面板用户已选择、复制文件列表或暂存的栅格图片。图片不会作为HTML执行。App-only。',
    inputSchema: z.object({ path: z.string().min(1).max(4096) }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ path }) => {
    let handle;
    try {
      const actual = await realpath(path);
      if (imageFiles.get(resolve(path)) !== actual) throw new Error('只能预览本面板已收集的图片；文件变化后请重新选择。');
      const info = await lstat(actual);
      if (!info.isFile() || info.size > MAX_IMAGE_BYTES) throw new Error('图片不是普通文件或超过 20 MiB 预览上限。');
      handle = await open(actual, 'r');
      const buffer = Buffer.alloc(Math.min(info.size + 1, MAX_IMAGE_BYTES + 1));
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > MAX_IMAGE_BYTES || (await handle.stat()).size !== used) throw new Error('图片在读取时发生变化或过大，请重新选择。');
      const bytes = buffer.subarray(0, used);
      const format = inspectRaster(bytes);
      return { content: [{ type: 'text', text: '已读取所选图片供面板预览。' }], structuredContent: {
        mime_type: format.mime_type, bytes: used, data_url: `data:${format.mime_type};base64,${bytes.toString('base64')}`,
      } };
    } catch (error) { return toolError(error); }
    finally { await handle?.close(); }
  });

  server.registerResource('source-intake-panel', PANEL_URI, {
    title: '源码导入',
    mimeType,
    _meta: { ui },
  }, async () => ({
    contents: [{
      uri: PANEL_URI,
      mimeType,
      text: await panelHtml(),
      _meta: {
        ui,
        'openai/ui': { availableDisplayModes: ['fullscreen'], preferredDisplayMode: 'fullscreen' },
      },
    }],
  }));

  server.registerTool('open_panel', {
    title: '源码导入',
    description: '在 Codex 中打开源码导入面板，将用户提供的源码文件或粘贴代码导入本地项目并关联需求编号。只打开面板，不写入任何文件。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI }, 'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] } },
  }, async () => ({ content: [{ type: 'text', text: '源码导入面板已打开。预览确认后再由用户点击导入。' }] }));

  server.registerTool('panel_state', {
    title: '读取面板设置',
    description: '读取源码导入面板的最近项目目录、目录规则与提示词模板偏好，合并旧桌面版设置中的导入偏好。只读，不读取剪贴板或项目文件。App-only；模型不可见。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async () => {
    try {
      const [settings, promptPreferences] = await Promise.all([store.load(), store.loadPromptPreferences()]);
      registerSavedRoots(settings);
      return result({
        settings,
        prompt_preferences: promptPreferences,
        defaults: {
          profile: 'hisui',
          routes: {
            csp: 'frontend/csp',
            js: 'frontend/scripts/dhcnewpro/dhcemc',
            css: 'frontend/scripts/dhcnewpro/dhcemc/css',
            cls: 'backend',
          },
          cls_layout: 'package',
        },
        platform: process.platform,
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_list_requirements', {
    title: '浏览已有需求', description: '只读按项目目录搜索已有需求工作包。App-only。',
    inputSchema: z.object({ root: z.string().trim().min(1).max(4096), query: z.string().max(500).default('') }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ root, query }) => {
    try {
      const response = await listRequirementPackages({ python: pythonPath, root, query, limit: 30 });
      for (const item of response.items || []) {
        item.orca_ticket = orca.issue(response.project_root, item.directory);
      }
      return result(response);
    }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_send_orca', {
    title: '发送到 Orca 并启动 Codex',
    description: '仅供面板明确点击发送时调用。使用本连接已导入或查询的需求绑定项目路径，匹配本机工作区并向新 Codex 会话提交当前预览。未登记时按原路径添加项目。',
    inputSchema: z.object({ ticket: z.string().uuid(), prompt: z.string() }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ ticket, prompt }) => result(await orca.send(ticket, prompt)));

  server.registerTool('panel_bos_status', {
    title: '读取 BOS 配置与连接状态',
    description: '只读显示服务端两个 BOS 环境变量是否均已配置，以及本连接是否已成功连接上游。configured 不代表已连接；本工具不会主动联网。App-only。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async () => {
    try { return result(bosClient.status()); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_bos_query', {
    title: '只读查询 BOS 需求',
    description: '按数字 id 精确查询，或提供至少一个按组/按人条件查询；id 有值时忽略其他业务筛选条件。explain 是自然中文日志元字段，缺省为“源码导入插件查询需求”。date/date2 均缺省时上游默认当日到次日，历史查询须明确放宽日期；支持中文姓名和组名，组名精确匹配。limit 仅限制返回记录数，body 为可选上游请求对象。返回受限记录，不推定业务字段映射。App-only。',
    inputSchema: bosQuerySchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async (input, extra) => {
    try { return result(await bosClient.query(input, { signal: extra?.signal })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_bos_collect', {
    title: '收集 BOS 原始记录与附件',
    description: '仅在用户显式带入 BOS 需求时调用：把所选原始记录暂存为 UTF-8 JSON 附件，并只从可信 https://xt.imedway.com/ylxt/FtpFile/ 路径下载描述 img src 与附件数组中的文件作为需求附件；拒绝跳转和越界路径，限制体积、数量与超时，不携带上游凭据。App-only；模型不可见。',
    inputSchema: z.object({
      record: z.record(z.string(), z.unknown()),
      truncated: z.boolean().default(false),
      session_id: z.string().min(8).max(128).optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async input => {
    // A response from before a clear must never remove the newer files.
    const key = input.session_id || randomUUID();
    pendingCollections.set(key, input);
    const checkCurrent = () => {
      if (pendingCollections.get(key) !== input) throw new Error('本次 BOS 材料收集已失效。');
    };
    try { return result(await collectPanelBosMaterials(input, checkCurrent)); }
    catch (error) { return toolError(error); }
    finally {
      if (pendingCollections.get(key) === input) pendingCollections.delete(key);
    }
  });

  server.registerTool('panel_remote_status', {
    title: '读取远程拉取配置状态',
    description: '只读检查本机 ~/.source-intake/remote-reader.json 是否已配置，返回说明与配置路径；不联网、不返回凭据或密钥。App-only；模型不可见。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async () => {
    try { return result(await remoteReader.status()); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_manifest', {
    title: '获取远程源码清单',
    description: '从固定远程交换服务拉取并解密当前清单（AES-256-GCM + AAD），校验会话、有效期、字段长度、文件类型与数量/体积上限。凭据仅从本机配置文件读取。App-only；模型不可见。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async (_input, extra) => {
    try { return result(await remoteReader.fetchManifest({ signal: extra?.signal })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_fetch', {
    title: '批量拉取所选远程源码',
    description: '仅从当前已验证清单会话中拉取指定文件，校验密文长度、AES-256-GCM 认证标签、SHA-256 与原始大小后写入安全 basename 的隔离临时目录；任一项失败整批不返回并清理临时文件。App-only；模型不可见。',
    inputSchema: z.object({
      session: z.string().regex(/^[0-9a-f]{32}$/),
      ids: z.array(z.string().regex(/^[0-9a-f]{32}$/)).min(1),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ session, ids }, extra) => {
    try {
      const value = await remoteReader.fetchFiles({ session, ids }, { signal: extra?.signal });
      const items = [];
      for (const item of value.items || []) {
        const stageId = await registerStagedFile(item.path);
        items.push({ ...item, ...(stageId ? { stage_id: stageId } : {}) });
      }
      return result({ ...value, items });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_request', {
    title: '发送需求清单给院内',
    description: '仅在用户显式点击发送时调用：把目标医院项目、命名空间及源名称/限定 Web 目录前缀规则按 AES-256-GCM 加密后 PUT 到 /request/{expiresAt}（expiresAt=当前 Unix 秒+900）。只发送名称，不含源码或命令；需院内手动接收清单、预览后发布。App-only；模型不可见。',
    inputSchema: z.object({
      project: z.string().min(1).max(100),
      namespace: z.string().min(1).max(100),
      patterns: z.array(z.string().min(1).max(500)).min(1),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ project, namespace, patterns }, extra) => {
    try { return result(await remoteReader.sendRequest({ project, namespace, patterns }, { signal: extra?.signal })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_status', {
    title: '读取 v2 无人值守路由与在线状态',
    description: '读取本机 ~/.source-intake/remote-v2/routes/ 下配置的路由（或指定 routeId），查询医院/院区/环境/命名空间与设备在线状态。密钥与令牌仅留在服务端，绝不返回前端。App-only。',
    inputSchema: z.object({ routeId: z.string().regex(/^[0-9a-f]{16}$/).optional() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ routeId }, extra) => {
    try { return result(await remoteV2Client.status({ routeId, signal: extra?.signal })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_submit', {
    title: '一键提交 v2 无人值守源码任务',
    description: '使用指定路由独立令牌与端到端密钥加密文件清单，绑定目标路由、设备和任务 ID 提交到 v2 中转队列。只提交名称，不含源码、命令或密钥。App-only。',
    inputSchema: z.object({
      routeId: z.string().regex(/^[0-9a-f]{16}$/),
      deviceId: z.string().regex(/^[0-9a-f]{32}$/),
      patterns: z.array(z.string().min(1).max(500)).min(1).max(500),
      timeoutSeconds: z.number().int().min(60).max(1800).optional(),
      projectRoot: z.string().max(4096).optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ routeId, deviceId, patterns, timeoutSeconds, projectRoot }, extra) => {
    try { return result(await remoteV2Client.submitTask({ routeId, deviceId, patterns, timeoutSeconds, projectRoot, signal: extra?.signal })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_wait', {
    title: '跟踪并自动接收校验 v2 任务结果',
    description: '在限定时间窗口内跟踪指定 taskId 进度；完成后自动下载密文并核验 AES-256-GCM AAD、任务/目标/来源绑定、大小和 SHA-256，写入隔离临时目录后向云端确认清理，返回可预览的暂存路径供加入待导入清单。不写入业务项目。App-only。',
    inputSchema: z.object({
      routeId: z.string().regex(/^[0-9a-f]{16}$/),
      taskId: z.string().regex(/^[0-9a-f]{32}$/),
      waitSeconds: z.number().int().min(1).max(60).default(20),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ routeId, taskId, waitSeconds }, extra) => {
    try {
      const value = await remoteV2Client.waitTask({ routeId, taskId, waitMs: waitSeconds * 1000, signal: extra?.signal });
      if (!value.items?.length) return result(value);
      const items = [];
      for (const item of value.items) {
        const stageId = await registerStagedFile(item.path);
        items.push({ ...item, ...(stageId ? { stage_id: stageId } : {}) });
      }
      return result({ ...value, items });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_admin_overview', {
    title: '医院管理：待审申请、站点与设备总览',
    description: '读取云端待审核申请数量、申请核验信息、历史决定与路由/设备在线状态。仅面板可见；管理令牌与密钥绝不返回前端。App-only。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async (_input, extra) => {
    try { return result(await remoteV2AdminClient.overview({ signal: extra?.signal })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_admin_approve', {
    title: '医院管理：现场核验后通过并自动配对',
    description: '校验核验码与现场核对确认后审批申请；插件后台生成/复用路由密钥并加密密封给目标设备公钥，自动写入本机受保护路由配置并刷新拉取列表，可同时绑定项目目录。管理令牌、私钥与 routeKey 不返回前端。App-only。',
    inputSchema: z.object({
      appId: z.string().regex(/^[0-9a-f]{24}$/),
      verificationCode: z.string().min(4).max(32),
      confirmedOnSite: z.literal(true),
      routeId: z.string().regex(/^[0-9a-f]{16}$/).or(z.literal('')).optional(),
      standardName: z.string().max(100).optional(),
      reason: z.string().max(300).optional(),
      replaceDeviceId: z.string().regex(/^[0-9a-f]{32}$/).or(z.literal('')).optional(),
      projectRoot: z.string().max(4096).optional(),
      reissue: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async (args) => {
    try { return result(await remoteV2AdminClient.approveAndProvision(args)); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_admin_reject', {
    title: '医院管理：拒绝接入申请',
    description: '拒绝待审核申请并记录原因（必填）；被拒绝申请永不发放任何凭据。仅面板可见。App-only。',
    inputSchema: z.object({
      appId: z.string().regex(/^[0-9a-f]{24}$/),
      reason: z.string().trim().min(1).max(300),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async (args) => {
    try { return result(await remoteV2AdminClient.reject(args)); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_admin_set_status', {
    title: '医院管理：停用/启用/撤销设备或路由',
    description: '对指定路由或院内设备执行停用、恢复启用或永久撤销；撤销/停用立即清理云端未完成任务与待取结果密文。仅面板可见。App-only。',
    inputSchema: z.object({
      kind: z.enum(['device', 'route']),
      id: z.string().min(16).max(32),
      action: z.enum(['disable', 'enable', 'revoke']),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async (args) => {
    try { return result(await remoteV2AdminClient.setStatus(args)); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_bind_project', {
    title: '医院管理/拉取代码：关联本地项目目录与路由',
    description: '手工将本地项目目录绑定到指定路由（routeId 为空则解除绑定），切换项目时自动选取并阻止跨院错路由提交。仅面板可见。App-only。',
    inputSchema: z.object({
      root: z.string().min(1).max(4096),
      routeId: z.string().regex(/^[0-9a-f]{16}$/).or(z.literal('')),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ root, routeId }) => {
    try { return result(await remoteV2AdminClient.bindProject({ root, routeId })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_remote_v2_get_binding', {
    title: '拉取代码：查询项目目录绑定的路由',
    description: '查询本地项目目录绑定的 v2 路由（只返回 routeId，不含密钥或令牌）。仅面板可见。App-only。',
    inputSchema: z.object({ root: z.string().min(1).max(4096) }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ root }) => {
    try { return result(await remoteV2AdminClient.getBinding({ root })); }
    catch (error) { return toolError(error); }
  });

  server.registerTool('panel_choose_directory', {
    title: '选择项目目录',
    description: '响应用户点击，短暂显示系统目录选择框并返回所选目录；取消时返回 canceled=true。不创建目录、不写入文件。App-only；模型不可见。',
    inputSchema: z.object({ initial: z.string().max(4096).optional() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ initial }) => {
    try {
      const value = await nativeBridge.chooseDirectory(initial?.trim() || '');
      const canceled = value?.canceled !== false;
      if (!canceled && value?.path) await registerProjectRoot(String(value.path));
      return result({ canceled, path: canceled ? null : String(value.path) });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_choose_files', {
    title: '选择来源文件',
    description: '响应用户点击，短暂显示系统文件选择框并返回所选文件路径；取消时返回空列表。只选择，不读取内容、不写入文件。App-only；模型不可见。',
    inputSchema: z.object({ initial: z.string().max(4096).optional(), purpose: z.enum(['source', 'attachment']).optional() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ initial, purpose }) => {
    try {
      const value = await nativeBridge.chooseFiles(initial?.trim() || '', purpose);
      const canceled = value?.canceled !== false;
      const paths = canceled ? [] : sanitizePaths(value.paths);
      await authorizeImages(paths);
      return result({ canceled, paths });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_clipboard', {
    title: '收集剪贴板',
    description: '仅在用户点击“收集剪贴板”时调用：优先读取 Windows CF_HDROP 文件列表，否则读取 Unicode 文本。不启动监听、不保存剪贴板历史。App-only；模型不可见。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async () => {
    try {
      const value = await nativeBridge.clipboard();
      const note = sanitizeNote(value?.note);
      if (value?.kind === 'files') {
        const files = sanitizePaths(value.files);
        await authorizeImages(files);
        if (files.length) return result({ kind: 'files', files, ...(note ? { note } : {}) });
        return result({ kind: 'empty', ...(note ? { note } : {}) });
      }
      if (value?.kind === 'text' && typeof value.text === 'string' && value.text) {
        return result({ kind: 'text', text: value.text, ...(note ? { note } : {}) });
      }
      return result({ kind: 'empty', ...(note ? { note } : {}) });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_preview', {
    title: '预览导入',
    description: '校验项目目录、目录规则和来源清单，调用固定 Python 内核生成导入计划并缓存请求与计划，返回随机 preview_id。不创建项目目录、不写入文件。面板任何编辑后必须重新预览。App-only；模型不可见。',
    inputSchema: previewSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async input => {
    try {
      const request = buildRequest(input);
      const plan = await planRequest({ python: pythonPath, engine: enginePath, request });
      await registerProjectRoot(request.root);
      const token = previews.create({ sessionId: input.session_id || null, request, plan });
      return result({ ...token, plan });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_import', {
    title: '执行导入',
    description: '仅使用服务端缓存的预览请求与 expected-plan 执行导入；只接受 preview_id 和冲突策略，不接收页面提供的清单、路径或计划。令牌单次使用且会过期，来源或目标在预览后变化时内核拒绝覆盖。App-only；模型不可见。',
    inputSchema: importSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ preview_id, conflict }) => {
    try {
      const entry = previews.take(preview_id);
      const { payload, exitCode } = await applyPlan({
        python: pythonPath, engine: enginePath, request: entry.request, plan: entry.plan, conflict,
      });
      if (exitCode === 2 || payload.ok === false && !payload.status) {
        throw new EngineError(payload.error?.message || '导入被内核拒绝，请重新预览。', {
          type: payload.error?.type || 'ImportError', payload,
        });
      }
      if (payload.ok && payload.work_package?.dir) {
        payload.work_package.orca_ticket = orca.issue(payload.root, payload.work_package.dir);
      }
      return result(payload);
    } catch (error) {
      return toolError(error);
    }
  });

  server.registerTool('panel_save_settings', {
    title: '保存目录规则',
    description: '保存用户选择的最近项目目录、项目名称、hisui/flat 布局与四类目录规则到个人设置文件；不覆盖旧桌面版设置，不保存需求内容或剪贴板历史。App-only；模型不可见。',
    inputSchema: saveSettingsSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async input => {
    try {
      const settings = await store.saveProject({
        root: input.root,
        project_name: input.project_name || '',
        profile: input.profile,
        routes: input.routes ?? {},
        cls_layout: input.cls_layout,
      });
      await registerProjectRoot(input.root);
      let rootExists = false;
      try { rootExists = (await stat(rootPath(input.root))).isDirectory(); } catch { rootExists = false; }
      return result({ settings, root_exists: rootExists });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_save_prompts', {
    title: '保存提示词模板偏好',
    description: '保存面板的提示词模板偏好（记忆开关、当前选择与自定义模板）到独立的个人设置文件，使用 revision 乐观并发控制防止旧面板覆盖；不修改项目偏好或需求内容。App-only；模型不可见。',
    inputSchema: promptPreferencesSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async input => {
    try {
      const prompt_preferences = await store.savePromptPreferences(input);
      return result({ prompt_preferences });
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_fs_list', {
    title: '只读列出项目目录',
    description: '仅列出已保存、由目录选择器确认或经预览确认的项目根目录下的单层目录项；目录优先、分页返回，拒绝越界与符号链接/联接逃逸，不创建目录、不联网。App-only；模型不可见。',
    inputSchema: fsListSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ root, relative_path, offset, limit }) => {
    try {
      const confirmed = await lookupProjectRoot(root);
      if (!confirmed) throw new Error('该目录不是已确认的项目根目录；请先选择、保存项目或完成一次预览确认。');
      return result(await listProjectDirectory({ root: confirmed, relativePath: relative_path, offset, limit }));
    } catch (error) { return toolError(error); }
  });

  server.registerTool('panel_fs_read', {
    title: '只读预览源码或图片',
    description: '只读读取已确认项目根目录内的相对路径文件，或本面板选择/暂存文件的 path、stage_id 标识；拒绝任意路径、越界、符号链接、超大、二进制与异常编码文件，返回纯文本或栅格图片，不执行、不写盘、不加入导入清单。App-only；模型不可见。',
    inputSchema: fsReadSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
  }, async ({ root, relative_path, path, stage_id }) => {
    try {
      if (stage_id) {
        const entry = stageTokens.get(stage_id);
        if (!entry) throw new Error('暂存文件标识无效或已过期，请重新拉取文件。');
        let actual;
        try { actual = await realpath(entry.path); }
        catch { throw new Error('暂存文件已过期或被清理，请重新拉取文件。'); }
        if (actual !== entry.realPath) throw new Error('暂存文件已变化，请重新拉取文件后再预览。');
        return result(await readPreviewTarget({ targetPath: actual, relativePath: basename(actual), origin: 'staged' }));
      }
      if (path) {
        const key = resolve(path);
        const expected = previewablePaths.get(key);
        if (!expected || (await realpath(path).catch(() => null)) !== expected) {
          throw new Error('只能预览本面板已选择或本次暂存的文件；文件已变化时请重新选择。');
        }
        return result(await readPreviewTarget({
          targetPath: expected,
          relativePath: basename(expected),
          origin: stagedPaths.has(key) ? 'staged' : 'local',
        }));
      }
      if (!root || !relative_path) throw new Error('请提供已确认项目 root 与 relative_path，或有效的暂存标识。');
      const confirmed = await lookupProjectRoot(root);
      if (!confirmed) throw new Error('该目录不是已确认的项目根目录，请先选择、保存项目或完成一次预览确认。');
      return result(await readProjectFile({ root: confirmed, relativePath: relative_path }));
    } catch (error) { return toolError(error); }
  });

  return server;
}

async function main() {
  const server = await createServer();
  await server.connect(new StdioServerTransport());
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invoked === import.meta.url) {
  main().catch(error => {
    console.error(`source-intake panel server: ${error.message}`);
    process.exit(1);
  });
}

export { EngineError, NativeError, PreviewError, KINDS, fileURLToPath };
