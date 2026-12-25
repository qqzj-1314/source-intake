import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type SourceIntakeDesktopApi } from '../shared/ipc';

const api: SourceIntakeDesktopApi = {
  callTool(name, args = {}) {
    return ipcRenderer.invoke(IPC_CHANNELS.callTool, { name, arguments: args });
  },
  getRuntimeInfo() {
    return ipcRenderer.invoke(IPC_CHANNELS.getRuntimeInfo);
  },
};

contextBridge.exposeInMainWorld('sourceIntakeDesktop', api);
