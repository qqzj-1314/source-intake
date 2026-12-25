import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type SourceIntakeDesktopApi } from '../shared/ipc';

const api: SourceIntakeDesktopApi = {
  callTool(name, args = {}) {
    return ipcRenderer.invoke(IPC_CHANNELS.callTool, { name, arguments: args });
  },
  getRuntimeInfo() {
    return ipcRenderer.invoke(IPC_CHANNELS.getRuntimeInfo);
  },
  writeClipboard(text) {
    return ipcRenderer.invoke(IPC_CHANNELS.writeClipboard, text);
  },
};

contextBridge.exposeInMainWorld('sourceIntakeDesktop', api);
