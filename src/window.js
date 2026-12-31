'use strict';

const path = require('path');
const { BrowserWindow, screen } = require('electron');
const { readConfig, writeConfig } = require('./config');

let mainWindow = null;
let monitorWindow = null;
let closeRequested = false;
let closeTimer = null;
const FORCE_CLOSE_MS = 30000; // the renderer may be showing a "still playing" confirmation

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
      sandbox: true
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

/* ---------- window state: size, position and fullscreen survive a restart ---------- */

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const fullscreen = mainWindow.isFullScreen();
  const maximized = mainWindow.isMaximized();
  const bounds = fullscreen || maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  const value = {
    x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    fullscreen, maximized
  };
  try { writeConfig({ ...readConfig(), window: value }); } catch { /* not fatal */ }
}

let saveTimer = null;
function scheduleSaveWindowState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWindowState, 400);
}

/** The saved window state, if it is sane and still on a screen. */
function savedWindowState() {
  const saved = readConfig().window;
  if (!saved || typeof saved !== 'object') return null;
  const { x, y, width, height } = saved;
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 400 || height < 300) return null;
  try {
    const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
    const visible = x + width > area.x && y + height > area.y && x < area.x + area.width && y < area.y + area.height;
    if (!visible) return null;
  } catch { /* screen unavailable: fall back to the default window */ }
  return saved;
}

/* ---------- closing: the renderer answers window-closing, then confirms ---------- */

/** Really close the window. Safe to call more than once. */
function confirmClose() {
  if (closeRequested) return;
  closeRequested = true;
  clearTimeout(closeTimer);
  closeTimer = null;
  saveWindowState();
  // The monitor is its own window: without this it would keep the app alive after the main window is gone.
  closeMonitor();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy(); // skips 'close', so no loop
}

/** The renderer decided to stay open (for example: a game is still running). */
function cancelClose() {
  if (closeRequested) return;
  clearTimeout(closeTimer);
  closeTimer = null;
}

function createWindow() {
  closeRequested = false;
  closeTimer = null;
  const saved = savedWindowState();
  const options = {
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
      sandbox: true
    }
  };
  if (saved) {
    options.x = saved.x;
    options.y = saved.y;
    options.width = Math.max(options.minWidth, Math.round(saved.width));
    options.height = Math.max(options.minHeight, Math.round(saved.height));
    options.fullscreen = Boolean(saved.fullscreen);
  }

  mainWindow = new BrowserWindow(options);
  if (saved && saved.maximized && !saved.fullscreen) {
    mainWindow.once('ready-to-show', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.maximize(); });
  }

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('enter-full-screen', () => { sendToRenderer('window-state', { fullscreen: true }); scheduleSaveWindowState(); });
  mainWindow.on('leave-full-screen', () => { sendToRenderer('window-state', { fullscreen: false }); scheduleSaveWindowState(); });
  mainWindow.on('resize', scheduleSaveWindowState);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('maximize', scheduleSaveWindowState);
  mainWindow.on('unmaximize', scheduleSaveWindowState);
  mainWindow.on('close', (e) => {
    if (closeRequested) return;
    e.preventDefault();
    if (closeTimer) return;
    sendToRenderer('window-closing');
    // The renderer answers with window-confirm-close or window-cancel-close. If it never answers
    // (for example, the page is frozen), close after a while anyway so the app is not stuck.
    closeTimer = setTimeout(() => confirmClose(), FORCE_CLOSE_MS);
  });
  mainWindow.on('closed', () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    mainWindow = null;
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

module.exports = {
  createWindow, getWindow, sendToRenderer, windowFrom, confirmClose, cancelClose,
  openMonitor, closeMonitor, minimizeMonitor, sendToMonitor
};