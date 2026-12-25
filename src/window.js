'use strict';

const path = require('path');
const { BrowserWindow } = require('electron');

let mainWindow = null;
let monitorWindow = null;
let allowClose = false;
const FORCE_CLOSE_MS = 2500; // the renderer's fade-out takes about 240 ms

function getWindow() { return mainWindow; }

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function windowFrom(event) { return BrowserWindow.fromWebContents(event.sender); }

function monitorIsOpen() { return Boolean(monitorWindow && !monitorWindow.isDestroyed()); }

/** The process monitor: a small second window that shows the tracked session live. */
function openMonitor() {
  if (monitorIsOpen()) {
    if (monitorWindow.isMinimized()) monitorWindow.restore();
    monitorWindow.show();
    monitorWindow.focus();
    return;
  }
  monitorWindow = new BrowserWindow({
    width: 620,
    height: 700,
    minWidth: 460,
    minHeight: 420,
    show: false,
    backgroundColor: '#0b0e14',
    title: 'Game Lord - Process monitor',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    frame: false,       // the page draws its own title bar in the app's style
    thickFrame: true,   // keeps Windows resize and snap behaviour
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'monitor-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  monitorWindow.once('ready-to-show', () => monitorWindow && monitorWindow.show());
  monitorWindow.on('closed', () => { monitorWindow = null; });
  monitorWindow.loadFile(path.join(__dirname, '..', 'renderer', 'monitor.html'));
}

function closeMonitor() {
  if (monitorIsOpen()) monitorWindow.close();
}

function minimizeMonitor() {
  if (monitorIsOpen()) monitorWindow.minimize();
}

function sendToMonitor(channel, payload) {
  if (monitorIsOpen()) monitorWindow.webContents.send(channel, payload);
}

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

module.exports = { createWindow, getWindow, sendToRenderer, windowFrom, confirmClose, openMonitor, closeMonitor, minimizeMonitor, sendToMonitor };
