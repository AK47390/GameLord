'use strict';

// Entry point. The work is split across src/:
//   config.js    pointer to the Game folder
//   library.js   reading and writing games on disk
//   playtime.js  launching games and recording time
//   scan.js      finding executables in a folder
//   transfer.js  backup export and import
//   window.js    the frameless window
//   ipc.js       every channel the renderer can call
const { app, Menu, BrowserWindow } = require('electron');
const library = require('./src/library');
const playtime = require('./src/playtime');
const { readConfig } = require('./src/config');
const { registerIpc } = require('./src/ipc');
const { createWindow, sendToRenderer, openMonitor, closeMonitor, sendToMonitor } = require('./src/window');
const fs = require('fs');

// Playtime events go to the renderer, and the process monitor window opens and closes with a session.
playtime.setNotifier((channel, payload) => {
  if (channel === 'playtime-started') openMonitor();
  else if (channel === 'playtime-updated') closeMonitor();
  else if (channel === 'playtime-monitor') { sendToMonitor(channel, payload); return; }
  sendToRenderer(channel, payload);
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null); // no File / Edit / View menu

  // Reopen the Game folder used last time, if it still exists.
  const saved = readConfig().gamesRoot;
  if (saved && fs.existsSync(saved)) library.activateGamesRoot(saved);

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
