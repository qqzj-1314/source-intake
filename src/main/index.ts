import { app, BrowserWindow, clipboard, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { IPC_CHANNELS, type RuntimeInfo } from '../shared/ipc';
import { startDesktopBackend, type DesktopBackend } from './backend';
import { createElectronNativeBridge } from './electron-native';
import { resolveDesktopPaths } from './paths';
import { DesktopSettingsStore } from './settings-store';
import { createSafeStorageCipher } from './safe-storage-cipher';
import { createSettingsIpcHandlers, createSettingsService, type SettingsService } from './settings-service';
import type { BosEnvValues } from './bos-client-manager';

let mainWindow: BrowserWindow | null = null;
let backendPromise: Promise<DesktopBackend> | null = null;
let settingsServicePromise: Promise<SettingsService> | null = null;
let lastBackendError: string | null = null;
const desktopPaths = resolveDesktopPaths({
  isPackaged: app.isPackaged,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
});
const processBosEnvSnapshot = {
  IMEDWAY_GATEWAY_KEY: process.env.IMEDWAY_GATEWAY_KEY,
  IMEDWAY_BOS_TOKEN: process.env.IMEDWAY_BOS_TOKEN,
};

function getSettingsService(): Promise<SettingsService> {
  if (!settingsServicePromise) {
    const cipher = createSafeStorageCipher();
    settingsServicePromise = createSettingsService({
      store: new DesktopSettingsStore({
        filePath: join(app.getPath('userData'), 'desktop-settings.json'),
        cipher,
      }),
      encryptionAvailable: () => cipher.isAvailable(),
      processEnvSnapshot: processBosEnvSnapshot,
      updateBackendBosEnv: async (env: BosEnvValues) => {
        const backend = await getBackend();
        await backend.updateBosEnv(env);
      },
    }).catch(error => {
      settingsServicePromise = null;
      throw error;
    });
  }
  return settingsServicePromise;
}

function getBackend(): Promise<DesktopBackend> {
  if (!backendPromise) {
    const native = createElectronNativeBridge(() => mainWindow);
    backendPromise = getSettingsService()
      .then(service => startDesktopBackend({
        pluginDir: desktopPaths.pluginDir,
        engineBinDir: desktopPaths.engineBinDir,
        native,
        bosEnv: service.getEffectiveBosEnv(),
      }))
      .then(backend => {
        lastBackendError = null;
        return backend;
      })
      .catch(error => {
        lastBackendError = error instanceof Error ? error.message : String(error);
        backendPromise = null;
        throw error;
      });
  }
  return backendPromise;
}

async function createMainWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    title: '源码导入',
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#f3f4f6',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) await mainWindow.loadURL(devUrl);
  else await mainWindow.loadFile(join(import.meta.dirname, '../renderer/index.html'));
}

function registerIpc(): void {
  ipcMain.handle(IPC_CHANNELS.getRuntimeInfo, async (): Promise<RuntimeInfo> => {
    let pythonPath: string | null = null;
    let backendReady = false;
    try {
      const backend = await getBackend();
      pythonPath = backend.pythonPath();
      backendReady = true;
    } catch (error) {
      lastBackendError = error instanceof Error ? error.message : String(error);
    }
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      pythonPath,
      pluginDir: desktopPaths.pluginDir,
      backendReady,
      backendError: lastBackendError,
      savedProjectCount: null,
    };
  });

  ipcMain.handle(IPC_CHANNELS.callTool, async (event, payload: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('仅主窗口可调用桌面接口');
    const body = payload as { name?: unknown; arguments?: unknown } | null;
    if (!body || typeof body.name !== 'string') throw new Error('工具名称不正确');
    const args = body.arguments ?? {};
    const backend = await getBackend();
    try {
      return await backend.callTool(body.name, args as Record<string, unknown>);
    } catch (error) {
      const message = error instanceof Error ? error.message : '面板调用失败';
      throw new Error(message);
    }
  });

  const settingsHandlersPromise = getSettingsService().then(service => createSettingsIpcHandlers(service));
  const withMainFrame = <T extends unknown[]>(fn: (service: Awaited<typeof settingsHandlersPromise>) => (...args: T) => Promise<unknown>) =>
    async (event: IpcMainInvokeEvent, ...args: T) => {
      if (event.senderFrame !== event.sender.mainFrame) throw new Error('仅主窗口可调用桌面接口');
      const handlers = await settingsHandlersPromise;
      return fn(handlers)(...args);
    };

  ipcMain.handle(IPC_CHANNELS.getSettings, withMainFrame(h => () => h.getSettings()));
  ipcMain.handle(IPC_CHANNELS.saveWorkspaceSettings, withMainFrame(h => (payload: unknown) => h.saveWorkspace(payload)));
  ipcMain.handle(IPC_CHANNELS.saveBosCredentials, withMainFrame(h => (payload: unknown) => h.saveBosCredentials(payload)));
  ipcMain.handle(IPC_CHANNELS.clearBosCredentials, withMainFrame(h => (payload: unknown) => h.clearBosCredentials(payload)));
}

async function main(): Promise<void> {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  await app.whenReady();

  registerIpc();
  ipcMain.handle(IPC_CHANNELS.writeClipboard, (event, text: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('仅主窗口可写入剪贴板');
    if (typeof text !== 'string' || text.length > 512 * 1024) throw new Error('剪贴板文本不合法');
    clipboard.writeText(text);
    return true;
  });
  await createMainWindow();
  void getBackend().catch(() => {});

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createMainWindow();
  });
}

let quitting = false;
app.on('before-quit', event => {
  if (quitting) return;
  quitting = true;
  if (backendPromise) {
    event.preventDefault();
    backendPromise
      .then(backend => backend.close())
      .catch(() => {})
      .finally(() => app.quit());
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

void main();
