'use strict';

const path = require('path');
const { BrowserWindow } = require('electron');

let mainWindow = null;
let allowClose = false;
const FORCE_CLOSE_MS = 2500; // the renderer's fade-out takes about 240 ms

function getWindow() { return mainWindow; }

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function windowFrom(event) { return BrowserWindow.fromWebContents(event.sender); }

/** Let the renderer finish its fade-out, then really close. */
function confirmClose() {
  allowClose = true;
  if (mainWindow) mainWindow.close();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    fullscreen: true,
    show: false,
    backgroundColor: '#0b0e14',
    title: 'Game Lord',
    frame: false,
    thickFrame: true, // keeps Windows resize and snap behaviour without the native title bar
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('enter-full-screen', () => sendToRenderer('window-state', { fullscreen: true }));
  mainWindow.on('leave-full-screen', () => sendToRenderer('window-state', { fullscreen: false }));
  mainWindow.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    sendToRenderer('window-closing');
    // If the page never answers (for example, it is frozen), still close after a short wait.
    setTimeout(() => confirmClose(), FORCE_CLOSE_MS);
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

module.exports = { createWindow, getWindow, sendToRenderer, windowFrom, confirmClose };
