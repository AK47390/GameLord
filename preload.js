'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  minimizeWindow: () => ipcRenderer.invoke('window-minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window-toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('window-close'),
  getSetupState: () => ipcRenderer.invoke('get-setup-state'),
  chooseGamesLocation: () => ipcRenderer.invoke('choose-games-location'),
  getGames: () => ipcRenderer.invoke('get-games'),
  getGame: (id) => ipcRenderer.invoke('get-game', id),
  addGame: (fields) => ipcRenderer.invoke('add-game', fields),
  updateGame: (id, fields) => ipcRenderer.invoke('update-game', id, fields),
  removeGame: (id) => ipcRenderer.invoke('remove-game', id),
  setFavorite: (id, value) => ipcRenderer.invoke('set-favorite', id, value),
  recordSession: (id, segments) => ipcRenderer.invoke('record-session', id, segments),
  launchGame: (id) => ipcRenderer.invoke('launch-game', id),
  pickExecutable: () => ipcRenderer.invoke('pick-executable'),
  pickImage: () => ipcRenderer.invoke('pick-image'),
  getGamesFolder: () => ipcRenderer.invoke('get-games-folder'),
  openGamesFolder: () => ipcRenderer.invoke('open-games-folder'),
  getActiveSession: () => ipcRenderer.invoke('get-active-session'),
  onPlaytimeUpdated: (callback) => ipcRenderer.on('playtime-updated', (_e, id) => callback(id))
});
