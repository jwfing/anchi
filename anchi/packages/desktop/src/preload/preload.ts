import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AnchiApi, ReleaseUpdate, ServerState } from '../shared.ts';

const api: AnchiApi = {
  call: (method, params) => ipcRenderer.invoke('anchi:call', method, params ?? {}),
  onNotify(listener) {
    const handler = (_e: IpcRendererEvent, name: string, params: unknown) => listener(name, params);
    ipcRenderer.on('anchi:notify', handler);
    return () => ipcRenderer.off('anchi:notify', handler);
  },
  server: () => ipcRenderer.invoke('anchi:server'),
  onServer(listener) {
    const handler = (_e: IpcRendererEvent, state: ServerState) => listener(state);
    ipcRenderer.on('anchi:server', handler);
    return () => ipcRenderer.off('anchi:server', handler);
  },
  reconnect: () => ipcRenderer.invoke('anchi:reconnect'),
  upgrade: () => ipcRenderer.invoke('anchi:upgrade'),
  openExternal: (url) => ipcRenderer.invoke('anchi:openExternal', url),
  update: () => ipcRenderer.invoke('anchi:update'),
  onUpdate(listener) {
    const handler = (_e: IpcRendererEvent, update: ReleaseUpdate | null) => listener(update);
    ipcRenderer.on('anchi:update', handler);
    return () => ipcRenderer.off('anchi:update', handler);
  },
  copyUpdateCommand: () => ipcRenderer.invoke('anchi:copyUpdateCommand'),
  copyAwsLogin: () => ipcRenderer.invoke('anchi:copyAwsLogin'),
  copySandboxLogin: (backend) => ipcRenderer.invoke('anchi:copySandboxLogin', backend),
  loginStartup: () => ipcRenderer.invoke('anchi:loginStartup'),
  setLoginStartup: (on) => ipcRenderer.invoke('anchi:setLoginStartup', on),
  addSkillFolder: () => ipcRenderer.invoke('anchi:addSkillFolder'),
  importGoogleClient: () => ipcRenderer.invoke('anchi:importGoogleClient'),
};

contextBridge.exposeInMainWorld('anchi', api);
