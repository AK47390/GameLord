'use strict';

// Preload for the process monitor window. It can read the live session and nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('monitorAPI', {
  getSnapshot: () => ipcRenderer.invoke('get-monitor-snapshot'),
  minimize: () => ipcRenderer.invoke('monitor-minimize'),
  close: () => ipcRenderer.invoke('monitor-close'),
  onSnapshot: (callback) => ipcRenderer.on('playtime-monitor', (_e, payload) => callback(payload))
});
