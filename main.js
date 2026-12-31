'use strict';

// Entry point. The work is split across src/:
//   config.js    pointer to the Game folder, custom genres, saved window state
//   library.js   reading and writing games on disk
//   playtime.js  launching games and recording time
//   scan.js      finding executables in a folder
//   transfer.js  backup export and import, playtime export
//   window.js    the frameless window
//   ipc.js       every channel the renderer can call
const { app, Menu, BrowserWindow } = require('electron');
const library = require('./src/library');
const playtime = require('./src/playtime');
const { readConfig } = require('./src/config');
const { registerIpc } = require('./src/ipc');
const { createWindow, sendToRenderer, getWindow, closeMonitor, sendToMonitor } = require('./src/window');
const fs = require('fs');

// Windows groups windows, notifications and the taskbar entry under this id.
app.setAppUserModelId('com.gamelord.app');

// One copy of the app at a time: two would write the same Game folder and both track sessions.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = getWindow();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  // Playtime events go to the renderer. The renderer decides whether to open the process monitor.
  playtime.setNotifier((channel, payload) => {
    if (channel === 'playtime-updated') closeMonitor();
    else if (channel === 'playtime-monitor') { sendToMonitor(channel, payload); return; }
    sendToRenderer(channel, payload);
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null); // no File / Edit / View menu

    const saved = readConfig();
    library.setCustomGenres(saved.customGenres);
    // Reopen the Game folder used last time, if it still exists.
    if (saved.gamesRoot && fs.existsSync(saved.gamesRoot)) library.activateGamesRoot(saved.gamesRoot);

    registerIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => playtime.stopAndSave());
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}