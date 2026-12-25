import { execFile } from 'node:child_process';
import { clipboard, dialog, nativeImage, type BrowserWindow } from 'electron';
import { promisify } from 'node:util';
import type { NativeBridge } from './backend';
import { resolveInitialDir } from './native-utils';

const run = promisify(execFile);
const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;

async function readClipboardFilePaths(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'try { Get-Clipboard -Format FileDropList -ErrorAction Stop | ForEach-Object { $_.FullName } } catch {}',
  ].join('; ');
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 10000,
      encoding: 'utf8',
    });
    return String(stdout)
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function createElectronNativeBridge(getWindow: () => BrowserWindow | null): NativeBridge {
  return {
    async chooseDirectory(initial) {
      const win = getWindow();
      const options = {
        title: '选择项目目录（也可在面板中直接输入不存在的目录）',
        properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
      };
      const defaultPath = resolveInitialDir(initial);
      const result = win
        ? await dialog.showOpenDialog(win, { ...options, ...(defaultPath ? { defaultPath } : {}) })
        : await dialog.showOpenDialog({ ...options, ...(defaultPath ? { defaultPath } : {}) });
      if (result.canceled || !result.filePaths[0]) return { ok: true, canceled: true, path: null };
      return { ok: true, canceled: false, path: result.filePaths[0] };
    },

    async chooseFiles(initial, purpose) {
      const win = getWindow();
      const options = {
        title: purpose === 'attachment' ? '选择需求附件' : '选择源码文件',
        properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      };
      const defaultPath = resolveInitialDir(initial);
      const result = win
        ? await dialog.showOpenDialog(win, { ...options, ...(defaultPath ? { defaultPath } : {}) })
        : await dialog.showOpenDialog({ ...options, ...(defaultPath ? { defaultPath } : {}) });
      if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true, paths: [] };
      return { ok: true, canceled: false, paths: result.filePaths };
    },

    async clipboard() {
      const files = await readClipboardFilePaths();
      if (files.length) return { ok: true, kind: 'files', files };
      const text = await clipboard.readText();
      if (text) return { ok: true, kind: 'text', text };
      return { ok: true, kind: 'empty' };
    },

    async screenshot() {
      const items = await clipboard.read();
      const imageType = items.flatMap(item => item.types).find(type => type === 'image/png')
        ?? items.flatMap(item => item.types).find(type => type.startsWith('image/'));
      if (!imageType) {
        return { ok: true, note: '剪贴板中没有截图，请复制截图或选择图片文件。' };
      }
      const item = items.find(entry => entry.types.includes(imageType))!;
      const blob = (await item.getType(imageType)) as Blob;
      const bytes = Buffer.from(await blob.arrayBuffer());
      const png = imageType === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        ? bytes
        : nativeImage.createFromBuffer(bytes).toPNG();
      if (png.length > MAX_SCREENSHOT_BYTES) throw new Error('截图过大，请保存为图片后选择文件');
      return { ok: true, png_base64: png.toString('base64') };
    },
  };
}
