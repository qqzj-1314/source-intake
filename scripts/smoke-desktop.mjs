import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const project = fileURLToPath(new URL('../', import.meta.url));
const { _electron: electron } = require('playwright-core');

const exeArg = process.argv[2] || process.env.DESKTOP_EXE;
const exePath = exeArg ? resolve(exeArg) : resolve(project, 'release', 'win-unpacked', '源码导入.exe');
if (!existsSync(exePath)) {
  console.error(`找不到桌面可执行文件：${exePath}（请先运行 npm run package）`);
  process.exit(1);
}

// Isolated temp directories for APPDATA/LOCALAPPDATA/USERPROFILE/HOME plus a fresh
// --user-data-dir keep Chromium, plugin settings, remote config and single-instance lock
// away from real personal profiles without disabling Electron's sandbox or opening ports.
const base = await mkdtemp(join(tmpdir(), 'si-electron-smoke-'));
const local = join(base, 'Local');
const roaming = join(base, 'Roaming');
const projectA = join(base, '项目A');
const projectB = join(base, '项目B');
for (const dir of [local, roaming, projectA, projectB]) await mkdir(dir, { recursive: true });
await mkdir(join(projectA, 'one'), { recursive: true });
await writeFileSafe(join(projectA, 'one', 'note.txt'), 'child of one');

async function writeFileSafe(path, text) {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, text, 'utf8');
}

const env = {
  ...process.env,
  APPDATA: roaming,
  LOCALAPPDATA: local,
  USERPROFILE: base,
  HOME: base,
  SOURCE_INTAKE_PYTHON: join(base, 'missing-python.exe'),
};
for (const key of Object.keys(env)) {
  if (/^(IMEDWAY_|ORCA_|ELECTRON_RUN_AS_NODE|ELECTRON_RENDERER_URL|SOURCE_INTAKE_ENGINE|NODE_OPTIONS)/i.test(key)) delete env[key];
}

const result = {
  ok: false,
  exePath,
  checks: [],
  screenshot: resolve(project, 'build', 'desktop-smoke.png'),
  narrowScreenshot: resolve(project, 'build', 'desktop-smoke-narrow.png'),
};
const record = name => { result.checks.push(name); console.log(`[smoke] OK: ${name}`); };

let app = null;
let page = null;
try {
  app = await electron.launch({
    executablePath: exePath,
    args: [`--user-data-dir=${join(base, 'profile')}`, '--disable-gpu'],
    env,
    timeout: 60_000,
  });
  page = await app.firstWindow({ timeout: 30_000 });
  page.on('pageerror', err => console.error('[renderer pageerror]', err.message));
  await page.locator('[data-testid="connection-label"]').filter({ hasText: '已连接' }).waitFor({ timeout: 60_000 });
  record('Windows 免安装目录启动成功（_electron.launch 隔离 profile 与 APPDATA/LOCALAPPDATA，沙箱开启，由 Playwright 自动分配临时本机调试端口），后端连接并使用打包内核 EXE');

  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.evaluate(() => location.protocol.startsWith('si-panel')), false);
  record('界面不存在 iframe、无 si-panel 协议加载');

  await page.click('[data-testid="open-settings-button"]');
  const settingsDialog = page.locator('.rs-modal[role="dialog"][aria-label="设置"]');
  await settingsDialog.locator('input[aria-label="IMEDWAY_GATEWAY_KEY"]').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await settingsDialog.locator('input[aria-label="IMEDWAY_GATEWAY_KEY"]').getAttribute('type'), 'password');
  await settingsDialog.locator('input[aria-label="IMEDWAY_GATEWAY_KEY"]').fill('smoke-gateway-last-1234');
  await settingsDialog.locator('input[aria-label="IMEDWAY_BOS_TOKEN"]').fill('smoke-token-last-5678');
  await settingsDialog.locator('[data-testid="save-bos-credentials"]').click();
  await settingsDialog.locator('[data-testid="bos-save-notice"]').filter({ hasText: /已加密保存|仅本次会话有效/ }).waitFor({ timeout: 15_000 });
  assert.equal((await page.evaluate(() => document.body.textContent || '')).includes('smoke-gateway-last-1234'), false);
  await settingsDialog.locator('[data-testid="clear-bos-credentials"]').click();
  await settingsDialog.locator('[data-testid="bos-source-badge"]').filter({ hasText: '未配置' }).waitFor({ timeout: 15_000 });
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await settingsDialog.waitFor({ state: 'detached', timeout: 10_000 });
  record('设置弹窗可加密保存并清除 BOS 凭据（密码框输入、无明文回显、即时生效）');

  await page.click('button[title="新增项目"]');
  await page.fill('input[aria-label="新增项目路径"]', projectA);
  await page.locator('.rs-modal input.rs-input').first().fill('项目A');
  await page.click('.rs-modal button:has-text("保存并打开")');
  await page.waitForFunction(expected => document.querySelector('.ws-footer-project')?.textContent?.includes(expected), projectA, { timeout: 30_000 });
  record('通过新增项目弹窗保存并打开临时项目 A');

  // Tree expansion per project and preservation on refresh (verified before import adds routes dirs)
  await page.locator('.rs-tree-row.file, .rs-tree-row').filter({ hasText: 'one' }).first().click();
  await page.locator('.rs-tree-row.file').filter({ hasText: 'note.txt' }).waitFor({ timeout: 15_000 });
  await page.locator('.rs-tree-pane button', { hasText: '刷新' }).click();
  await page.locator('.rs-tree-row.file').filter({ hasText: 'note.txt' }).waitFor({ timeout: 15_000 });
  record('同根目录刷新后目录树展开保持');

  await page.click('[data-tab-id="requirement"]');
  await page.fill('input[aria-label="需求编号"]', 'SMOKE-9001');
  await page.fill('input[aria-label="需求标题"]', '冒烟导入需求');
  await page.click('[data-tab-id="paste"]');
  await page.fill('input[aria-label="粘贴文件名"]', 'smoke.js');
  await page.fill('textarea[aria-label="粘贴代码或图片"]', 'console.log("desktop-smoke-v1");\n');
  await page.click('button:has-text("追加到清单")');
  await page.waitForFunction(() => document.querySelector('.ws-footer-count')?.textContent?.includes('1 项来源'));
  record('粘贴代码页追加来源并同步到底栏计数');

  await page.click('.ws-footer button:has-text("预览导入")');
  await page.waitForFunction(() => document.querySelector('[data-testid="preview-summary"]')?.textContent?.includes('预览完成'), null, { timeout: 90_000 });
  const footerConflict = page.locator('select[aria-label="底栏同名文件策略"]');
  const planConflict = page.locator('select[aria-label="计划同名文件策略"]');
  await footerConflict.selectOption('backup-replace');
  assert.equal(await planConflict.inputValue(), 'backup-replace');
  await planConflict.selectOption('skip');
  assert.equal(await footerConflict.inputValue(), 'skip');
  await footerConflict.selectOption('backup-replace');
  record('底栏与预览页冲突策略双向同步为同一状态');

  const footer = page.locator('footer');
  await footer.getByRole('button', { name: '导入', exact: true }).click();
  await page.waitForSelector('[data-testid="import-result"]:has-text("导入完成")', { timeout: 90_000 });
  const importedFile = join(projectA, 'frontend', 'scripts', 'dhcnewpro', 'dhcemc', 'smoke.js');
  assert.equal(await readFile(importedFile, 'utf8'), 'console.log("desktop-smoke-v1");\n');
  await page.waitForFunction(() => document.querySelector('.rs-tree-pane')?.textContent?.includes('frontend'), null, { timeout: 30_000 });
  assert.equal(await page.locator('.rs-tree-row.file').filter({ hasText: 'note.txt' }).count(), 1, '导入刷新后项目原有目录展开仍保留');
  record('点击导入使用真实内核 EXE 写入磁盘文件，右侧目录树刷新且原有展开保留');

  await page.click('[data-tab-id="paste"]');
  await page.fill('textarea[aria-label="粘贴代码或图片"]', 'A-UNCOMMITTED-DRAFT');
  await page.click('button[title="新增项目"]');
  await page.fill('input[aria-label="新增项目路径"]', projectB);
  await page.click('.rs-modal button:has-text("保存并打开")');
  await page.waitForFunction(expected => document.querySelector('.ws-footer-project')?.textContent?.includes(expected), projectB);
  await page.click('[data-tab-id="paste"]');
  assert.equal(await page.inputValue('textarea[aria-label="粘贴代码或图片"]'), '');
  await page.fill('textarea[aria-label="粘贴代码或图片"]', 'B-DRAFT');
  await page.locator('.rs-project-item', { hasText: projectA }).click();
  await page.waitForFunction(expected => document.querySelector('.ws-footer-project')?.textContent?.includes(expected), projectA);
  await page.click('[data-tab-id="paste"]');
  assert.equal(await page.inputValue('textarea[aria-label="粘贴代码或图片"]'), 'A-UNCOMMITTED-DRAFT');
  await page.click('button:has-text("一键清屏")');
  await page.click('button:has-text("展开粘贴输入框")');
  assert.equal(await page.inputValue('textarea[aria-label="粘贴代码或图片"]'), '');
  assert.ok((await page.textContent('.ws-footer-count')).includes('0 项来源'));
  record('A→B→A 草稿隔离与一键清屏清净在真实 Electron 界面验证通过');

  await page.click('[data-tab-id="remote"]');
  await page.click('details summary:has-text("发送需求清单给院内")');
  const inputs = page.locator('details input.rs-input');
  await inputs.nth(0).fill('测试医院');
  await inputs.nth(1).fill('HIS');
  await page.fill('details textarea.rs-textarea', 'web.Test.cls');
  await page.click('button:has-text("发送需求清单")');
  await page.waitForFunction(() => document.querySelector('[data-testid="remote-req-status"]')?.textContent?.includes('发送需求清单失败'), null, { timeout: 30_000 });
  const reqStatus = await page.textContent('[data-testid="remote-req-status"]');
  assert.ok(reqStatus.includes('发送需求清单失败') && !reqStatus.includes('已发送'));
  record('未配置远端时严格按 sent!==true 展示失败原因，未显示发送成功');

  await page.click('button[title="打开更多页签"]');
  await page.getByRole('menuitem', { name: '已有需求', exact: true }).click();
  await page.click('button:has-text("查找已有需求")');
  await page.waitForSelector('button:has-text("重新生成提示词")', { timeout: 60_000 });
  await page.click('button:has-text("重新生成提示词")');
  await page.waitForSelector('textarea[aria-label="提示词预览"]', { timeout: 15_000 });
  record('已有需求检索并通过重新生成提示词打开 AI 提示词目标');

  const rememberCheckbox = page.locator('label:has-text("记住上次选择") input[type="checkbox"]');
  await rememberCheckbox.uncheck();
  assert.equal(await rememberCheckbox.isChecked(), false);
  const picker = page.locator('select[aria-label="提示词模板"]');
  await picker.selectOption('qoder');
  await page.waitForTimeout(300);
  assert.equal(await picker.inputValue(), 'qoder');
  assert.ok((await page.inputValue('textarea[aria-label="提示词预览"]')).includes('Qoder'));
  record('关闭记忆后临时切换模板保持 qoder 并刷新提示词预览');

  // Narrow 960x640 layout: active back tab scrolled into view; footer buttons & summary fit cleanly
  // Shrink directly while AI 提示词 is active (without re-clicking) -> ResizeObserver must keep it visible
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
  await page.waitForTimeout(300);
  await page.evaluate(() => { const el = document.querySelector('.ws-tabs'); if (el) el.scrollLeft = 0; });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 640));
  await page.waitForTimeout(400);
  const afterShrinkOnly = await page.locator('.ws-tab.active').evaluate(t => {
    const r = t.getBoundingClientRect(), bar = t.parentElement.getBoundingClientRect();
    return { visible: r.left >= bar.left - 1 && r.right <= bar.right + 1, text: t.textContent || '' };
  });
  assert.ok(afterShrinkOnly.visible, `从宽窗直接缩窄时激活页签保持可见：${JSON.stringify(afterShrinkOnly)}`);
  record('从宽窗口直接缩窄到 960×640 时 ResizeObserver 保持当前激活页签可见');

  await page.getByRole('tab').filter({ hasText: '已有需求' }).first().click();
  await page.waitForTimeout(200);
  // Force tab strip scroll back to start, then activate back tab via + menu to verify auto scroll-into-view
  await page.evaluate(() => { const el = document.querySelector('.ws-tabs'); if (el) el.scrollLeft = 0; });
  await page.click('button[title="打开更多页签"]');
  await page.getByRole('menuitem', { name: /^AI 提示词/ }).click();
  await page.waitForTimeout(400);
  const geometry = await page.evaluate(() => {
    const footerEl = document.querySelector('footer');
    const tabsEl = document.querySelector('.ws-tabs');
    const activeTab = tabsEl?.querySelector('.ws-tab.active');
    const summaryEl = document.querySelector('[data-testid="footer-summary"]');
    const fr = footerEl.getBoundingClientRect();
    const tr = tabsEl.getBoundingClientRect();
    const ar = activeTab?.getBoundingClientRect();
    const sr = summaryEl.getBoundingClientRect();
    const buttons = [...footerEl.querySelectorAll('button, select')].map(el => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent || '', left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
    });
    return {
      innerWidth, innerHeight,
      footerScrollWidth: footerEl.scrollWidth, footerClientWidth: footerEl.clientWidth,
      footerHeight: fr.height, footerLeft: fr.left, footerRight: fr.right, footerTop: fr.top, footerBottom: fr.bottom,
      activeTabText: activeTab?.textContent || '', activeLeft: ar?.left, activeRight: ar?.right, tabsLeft: tr.left, tabsRight: tr.right,
      summaryWidth: sr.width,
      buttons,
    };
  });
  assert.ok(geometry.activeTabText.includes('AI 提示词'), 'AI 提示词 页签应为激活状态');
  assert.ok(geometry.activeLeft >= geometry.tabsLeft - 2 && geometry.activeRight <= geometry.tabsRight + 2,
    `选中的后方页签应在可视标签栏内：active=${geometry.activeLeft}-${geometry.activeRight}, bar=${geometry.tabsLeft}-${geometry.tabsRight}`);
  assert.ok(geometry.footerScrollWidth <= geometry.footerClientWidth + 1, '底栏无横向溢出');
  assert.ok(geometry.summaryWidth >= 120, `摘要宽度充足（实际 ${geometry.summaryWidth}）`);
  assert.ok(geometry.footerHeight <= 130, `底栏高度紧凑（实际 ${geometry.footerHeight}）`);
  for (const b of geometry.buttons) {
    assert.ok(b.left >= geometry.footerLeft - 1 && b.right <= geometry.footerRight + 1, `按钮 ${b.text} 水平不越出底栏`);
    assert.ok(b.top >= geometry.footerTop - 1 && b.bottom <= geometry.footerBottom + 1, `按钮 ${b.text} 垂直不越出底栏`);
    assert.ok(b.width >= 24, `按钮 ${b.text} 宽度不被压缩消失`);
  }
  await mkdir(resolve(project, 'build'), { recursive: true });
  await page.screenshot({ path: result.narrowScreenshot });
  record('960×640 双侧栏窄窗口下选中后方页签可见、底栏按钮全部在界内且摘要宽度充足');

  await mkdir(resolve(project, 'build'), { recursive: true });
  await page.screenshot({ path: result.screenshot });

  // Packaged extraResources must not carry Python bytecode caches or personal config files
  const resourceRoot = join(resolve(exePath, '..'), 'resources', 'source-intake');
  const offenders = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name === '.local') offenders.push(full);
        else await walk(full);
      } else if (/\.(pyc|env)$/.test(entry.name) || ['panel-settings.json', 'prompt-preferences.json', 'remote-reader.json', 'desktop-settings.json'].includes(entry.name)) {
        offenders.push(full);
      }
    }
  };
  for (const sub of ['plugin', 'skill']) {
    const p = join(resourceRoot, sub);
    if (existsSync(p)) await walk(p);
  }
  assert.deepEqual(offenders, []);
  record('打包 extraResources 不含 __pycache__、*.pyc、.env 或个人配置');

  result.ok = true;
} catch (error) {
  result.error = error?.message || String(error);
  if (page) {
    try {
      await page.screenshot({ path: result.screenshot }).catch(() => {});
      result.diagnostics = {
        status: await page.locator('[data-testid="global-status"]').textContent().catch(() => ''),
        summary: await page.locator('[data-testid="preview-summary"]').textContent().catch(() => ''),
      };
    } catch { /* Window already closed. */ }
  }
  console.error(error);
} finally {
  if (app) await app.close().catch(() => {});
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exit(1);
