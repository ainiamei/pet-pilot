import { contextBridge, ipcRenderer } from 'electron';
import type { Request } from './shared';
contextBridge.exposeInMainWorld('manager', {
  request: (request: Request) => ipcRenderer.invoke('intovo-issuer:request', request)
});
