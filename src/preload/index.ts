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
  getSettings() {
    return ipcRenderer.invoke(IPC_CHANNELS.getSettings);
  },
  saveWorkspaceSettings(input) {
    return ipcRenderer.invoke(IPC_CHANNELS.saveWorkspaceSettings, input);
  },
  saveBosCredentials(input) {
    return ipcRenderer.invoke(IPC_CHANNELS.saveBosCredentials, input);
  },
  clearBosCredentials(input) {
    return ipcRenderer.invoke(IPC_CHANNELS.clearBosCredentials, input);
  },
};

contextBridge.exposeInMainWorld('sourceIntakeDesktop', api);
