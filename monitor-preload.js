'use strict';

// Preload for the process monitor window. It can read the live session and nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('monitorAPI', {
  getSnapshot: () => ipcRenderer.invoke('get-monitor-snapshot'),
  onSnapshot: (callback) => ipcRenderer.on('playtime-monitor', (_e, payload) => callback(payload))
});
