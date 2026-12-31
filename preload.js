'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (callback) => ipcRenderer.on(channel, (_e, payload) => callback(payload));

contextBridge.exposeInMainWorld('electronAPI', {
  // window
  minimizeWindow: () => ipcRenderer.invoke('window-minimize'),
  toggleFullscreen: () => ipcRenderer.invoke('window-toggle-fullscreen'),
  closeWindow: () => ipcRenderer.invoke('window-close'),
  confirmClose: () => ipcRenderer.invoke('window-confirm-close'),
  cancelClose: () => ipcRenderer.invoke('window-cancel-close'),
  getWindowState: () => ipcRenderer.invoke('get-window-state'),
  onWindowState: on('window-state'),
  onWindowClosing: on('window-closing'),

  // setup and library
  getSetupState: () => ipcRenderer.invoke('get-setup-state'),
  chooseGamesLocation: () => ipcRenderer.invoke('choose-games-location'),
  getGames: () => ipcRenderer.invoke('get-games'),
  getGame: (id) => ipcRenderer.invoke('get-game', id),
  addGame: (fields) => ipcRenderer.invoke('add-game', fields),
  updateGame: (id, fields) => ipcRenderer.invoke('update-game', id, fields),
  removeGame: (id) => ipcRenderer.invoke('remove-game', id),
  setFavorite: (id, value) => ipcRenderer.invoke('set-favorite', id, value),
  extractExeIcon: (id) => ipcRenderer.invoke('extract-exe-icon', id),
  getLibraryProblems: () => ipcRenderer.invoke('get-library-problems'),
  getThumbData: (id) => ipcRenderer.invoke('get-thumb-data', id),
  getGameSessions: (id) => ipcRenderer.invoke('get-game-sessions', id),
  setDayPlaytime: (id, key, seconds) => ipcRenderer.invoke('set-day-playtime', id, key, seconds),
  renameTag: (from, to) => ipcRenderer.invoke('rename-tag', from, to),
  deleteTag: (tag) => ipcRenderer.invoke('delete-tag', tag),
  mergeTag: (from, to) => ipcRenderer.invoke('merge-tag', from, to),
  getCustomGenres: () => ipcRenderer.invoke('get-custom-genres'),
  setCustomGenres: (list) => ipcRenderer.invoke('set-custom-genres', list),

  // launching and tracking
  launchGame: (id) => ipcRenderer.invoke('launch-game', id),
  getActiveSession: () => ipcRenderer.invoke('get-active-session'),
  onPlaytimeStarted: on('playtime-started'),
  onPlaytimeUpdated: on('playtime-updated'),
  onPlaytimeSaved: on('playtime-saved'),
  onPlaytimePhase: on('playtime-phase'),
  openMonitor: () => ipcRenderer.invoke('open-monitor'),

  // pickers and folders
  pickExecutable: () => ipcRenderer.invoke('pick-executable'),
  // the real path of a file dropped on the window (drag and drop hands over a File object)
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return null; } },
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  pickImage: () => ipcRenderer.invoke('pick-image'),
  resolveShortcut: (filePath) => ipcRenderer.invoke('resolve-shortcut', filePath),
  getGamesFolder: () => ipcRenderer.invoke('get-games-folder'),
  openGamesFolder: () => ipcRenderer.invoke('open-games-folder'),

  // vault
  getVaultState: () => ipcRenderer.invoke('vault-state'),
  createVaultPin: (pin) => ipcRenderer.invoke('vault-create-pin', pin),
  checkVaultPin: (pin) => ipcRenderer.invoke('vault-check-pin', pin),

  // folder scan and backups
  scanFolder: () => ipcRenderer.invoke('scan-folder'),
  exportBackup: () => ipcRenderer.invoke('export-backup'),
  importBackup: () => ipcRenderer.invoke('import-backup'),
  exportStats: (includeHidden) => ipcRenderer.invoke('export-stats', includeHidden),
  exportStatsJson: (includeHidden) => ipcRenderer.invoke('export-stats-json', includeHidden)
});
