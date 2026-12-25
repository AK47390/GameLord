'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');

// ---------------------------------------------------------------------------
// Where things live
// ---------------------------------------------------------------------------
// The user picks a location on first launch and Game Lord creates a folder
// named "Game" there. Every game lives in its own subfolder of it, together
// with its name, pictures, and playtime history. Because that folder is
// outside the app's install directory, uninstalling the app leaves it intact;
// reinstalling and choosing the same location restores the whole library.
//
// A small pointer file (config.json) in the per-user app data directory
// remembers which "Game" folder to use, so the app reopens it automatically.
const GAME_FOLDER_NAME = 'Game';
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');

let gamesRoot = null; // absolute path of the "Game" folder once configured
let games = [];
let mainWindow = null;
let activeLaunch = null;

const VALID_GENRES = ['RPG', 'Action', 'Adventure', 'Strategy', 'Racing', 'Visual Novel'];
const VALID_THEMES = ['ember', 'neon', 'gold', 'ocean', 'shadow', 'space'];

// ---------------------------------------------------------------------------
// Config pointer
// ---------------------------------------------------------------------------
function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeConfig(value) {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(value, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------
function dateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Per-game storage helpers
// ---------------------------------------------------------------------------
function gameDir(id) {
  return path.join(gamesRoot, id);
}

function metaPath(id) {
  return path.join(gameDir(id), 'meta.json');
}

function sanitizeHistory(value) {
  const history = {};
  if (!value || typeof value !== 'object') return history;
  Object.entries(value).forEach(([key, seconds]) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(seconds) && seconds >= 0) {
      history[key] = Math.floor(seconds);
    }
  });
  return history;
}

function fileToDataUrl(file) {
  try {
    const buf = fs.readFileSync(file);
    const ext = (path.extname(file) || '').slice(1).toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
      : ext === 'gif' ? 'image/gif'
      : ext === 'webp' ? 'image/webp'
      : ext === 'bmp' ? 'image/bmp'
      : 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function readImageField(game, field) {
  if (!game[field]) return null;
  return fileToDataUrl(path.join(gameDir(game.id), game[field]));
}

function totalSecondsOf(game) {
  const historySeconds = Object.values(game.history || {}).reduce((a, b) => a + b, 0);
  return (game.archivedSeconds || 0) + historySeconds;
}

function serialize(game) {
  return {
    id: game.id,
    title: game.title,
    genre: game.genre,
    theme: game.theme,
    description: game.description || '',
    source: game.source,
    favorite: Boolean(game.favorite),
    added: game.added,
    installPath: game.installPath || '',
    pfp: game.pfp || null,
    background: game.background || null,
    history: game.history || {},
    archivedSeconds: game.archivedSeconds || 0,
    totalSeconds: totalSecondsOf(game),
    pfpDataUrl: readImageField(game, 'pfp'),
    backgroundDataUrl: readImageField(game, 'background')
  };
}

function saveGame(game) {
  fs.mkdirSync(gameDir(game.id), { recursive: true });
  const meta = {
    id: game.id,
    title: game.title,
    genre: game.genre,
    theme: game.theme,
    description: game.description,
    source: game.source,
    favorite: game.favorite,
    added: game.added,
    installPath: game.installPath,
    pfp: game.pfp,
    background: game.background,
    history: game.history,
    archivedSeconds: game.archivedSeconds
  };
  // Write to a temp file first so an interrupted save cannot corrupt meta.json.
  const target = metaPath(game.id);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(temp, target);
}

function copyImage(srcPath, dir, baseName) {
  const ext = (path.extname(srcPath) || '.png').toLowerCase();
  const destName = baseName + ext;
  fs.copyFileSync(srcPath, path.join(dir, destName));
  return destName;
}

function removeOldImage(dir, oldName) {
  if (oldName) {
    try { fs.unlinkSync(path.join(dir, oldName)); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Loading the library from the "Game" folder
// ---------------------------------------------------------------------------
function loadGamesFromDisk() {
  games = [];
  if (!gamesRoot || !fs.existsSync(gamesRoot)) return;

  for (const entry of fs.readdirSync(gamesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const mp = path.join(gamesRoot, entry.name, 'meta.json');
    if (!fs.existsSync(mp)) continue;
    let meta;
    try { meta = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch { continue; }
    if (!meta || typeof meta.id !== 'string' || typeof meta.title !== 'string') continue;

    games.push({
      id: meta.id,
      title: meta.title.trim().slice(0, 80) || 'Untitled',
      genre: VALID_GENRES.includes(meta.genre) ? meta.genre : 'Adventure',
      theme: VALID_THEMES.includes(meta.theme) ? meta.theme : 'neon',
      description: typeof meta.description === 'string' ? meta.description : '',
      source: meta.source === 'built-in' ? 'built-in' : 'imported',
      favorite: Boolean(meta.favorite),
      added: Number(meta.added) || Date.now(),
      installPath: typeof meta.installPath === 'string' ? meta.installPath : '',
      pfp: typeof meta.pfp === 'string' ? meta.pfp : null,
      background: typeof meta.background === 'string' ? meta.background : null,
      history: sanitizeHistory(meta.history),
      archivedSeconds: Math.max(0, Number(meta.archivedSeconds) || 0)
    });
  }
}

/** Make `root` the active Game folder, create it if needed, and load its games. */
function activateGamesRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  gamesRoot = root;
  writeConfig({ gamesRoot: root });
  loadGamesFromDisk();
  return games.length;
}

function byId(id) {
  return games.find((g) => g.id === id) || null;
}

// ---------------------------------------------------------------------------
// Playtime recording (splits a session across calendar days)
// ---------------------------------------------------------------------------
function recordSession(game, segments) {
  let added = 0;
  for (const seg of segments) {
    if (!seg || !Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end < seg.start) continue;
    let cursor = seg.start;
    while (cursor < seg.end) {
      const d = new Date(cursor);
      const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      const end = Math.min(seg.end, nextMidnight);
      const secs = Math.floor((end - cursor) / 1000);
      if (secs > 0) {
        const key = dateKey(d);
        game.history[key] = (game.history[key] || 0) + secs;
        added += secs;
      }
      cursor = end;
    }
  }
  if (added > 0) saveGame(game);
  return added;
}

function finalizeLaunch() {
  if (!activeLaunch) return;
  const { id, start } = activeLaunch;
  const end = Date.now();
  const game = byId(id);
  activeLaunch = null;
  if (game && end > start) recordSession(game, [{ start, end }]);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('playtime-updated', id);
  }
}

function requireFolder() {
  if (!gamesRoot) throw new Error('Choose where to create the Game folder first.');
}

// ---------------------------------------------------------------------------
// IPC handlers
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('window-minimize', (e) => { BrowserWindow.fromWebContents(e.sender)?.minimize(); });
  ipcMain.handle('window-toggle-maximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w) return;
    if (w.isMaximized()) w.unmaximize(); else w.maximize();
  });
  ipcMain.handle('window-close', (e) => { BrowserWindow.fromWebContents(e.sender)?.close(); });

  ipcMain.handle('get-setup-state', () => ({
    configured: Boolean(gamesRoot),
    gamesRoot: gamesRoot || ''
  }));

  ipcMain.handle('choose-games-location', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose where to create the "Game" folder',
      buttonLabel: 'Use this location',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { cancelled: true };

    const root = path.join(result.filePaths[0], GAME_FOLDER_NAME);
    if (fs.existsSync(root) && !fs.statSync(root).isDirectory()) {
      throw new Error(`"${root}" exists and is not a folder.`);
    }
    const existed = fs.existsSync(root);
    const recovered = activateGamesRoot(root);
    return { cancelled: false, gamesRoot: root, existed, recovered };
  });

  ipcMain.handle('get-games', () => games.map(serialize));

  ipcMain.handle('get-game', (_e, id) => {
    const g = byId(id);
    return g ? serialize(g) : null;
  });

  ipcMain.handle('add-game', (_e, fields = {}) => {
    requireFolder();
    const title = String(fields.title || '').trim();
    if (!title) throw new Error('A game name is required.');
    const id = `game-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const dir = gameDir(id);
    fs.mkdirSync(dir, { recursive: true });

    let pfp = null, background = null;
    if (fields.pfpSrc && fs.existsSync(fields.pfpSrc)) pfp = copyImage(fields.pfpSrc, dir, 'pfp');
    if (fields.backgroundSrc && fs.existsSync(fields.backgroundSrc)) background = copyImage(fields.backgroundSrc, dir, 'bg');

    const game = {
      id,
      title: title.slice(0, 80),
      genre: VALID_GENRES.includes(fields.genre) ? fields.genre : 'Adventure',
      theme: VALID_THEMES.includes(fields.theme) ? fields.theme : 'neon',
      description: String(fields.description || '').slice(0, 2000),
      source: 'imported',
      favorite: false,
      added: Date.now(),
      installPath: String(fields.installPath || '').trim(),
      pfp,
      background,
      history: {},
      archivedSeconds: 0
    };
    games.push(game);
    saveGame(game);
    return serialize(game);
  });

  ipcMain.handle('update-game', (_e, id, fields = {}) => {
    requireFolder();
    const game = byId(id);
    if (!game) throw new Error('Game not found.');
    const dir = gameDir(id);

    if (typeof fields.title === 'string' && fields.title.trim()) game.title = fields.title.trim().slice(0, 80);
    if (fields.genre && VALID_GENRES.includes(fields.genre)) game.genre = fields.genre;
    if (fields.theme && VALID_THEMES.includes(fields.theme)) game.theme = fields.theme;
    if (typeof fields.description === 'string') game.description = fields.description.slice(0, 2000);
    if (typeof fields.installPath === 'string') game.installPath = fields.installPath.trim();
    if (typeof fields.favorite === 'boolean') game.favorite = fields.favorite;

    if (fields.pfpSrc !== undefined) {
      if (fields.pfpSrc && fs.existsSync(fields.pfpSrc)) {
        removeOldImage(dir, game.pfp);
        game.pfp = copyImage(fields.pfpSrc, dir, 'pfp');
      } else if (fields.pfpSrc === null) {
        removeOldImage(dir, game.pfp);
        game.pfp = null;
      }
    }
    if (fields.backgroundSrc !== undefined) {
      if (fields.backgroundSrc && fs.existsSync(fields.backgroundSrc)) {
        removeOldImage(dir, game.background);
        game.background = copyImage(fields.backgroundSrc, dir, 'bg');
      } else if (fields.backgroundSrc === null) {
        removeOldImage(dir, game.background);
        game.background = null;
      }
    }

    saveGame(game);
    return serialize(game);
  });

  ipcMain.handle('remove-game', (_e, id) => {
    requireFolder();
    const game = byId(id);
    if (!game) return false;
    try { fs.rmSync(gameDir(id), { recursive: true, force: true }); } catch {}
    games = games.filter((g) => g.id !== id);
    return true;
  });

  ipcMain.handle('set-favorite', (_e, id, value) => {
    const game = byId(id);
    if (!game) return false;
    game.favorite = Boolean(value);
    saveGame(game);
    return true;
  });

  ipcMain.handle('record-session', (_e, id, segments) => {
    const game = byId(id);
    if (!game || !Array.isArray(segments)) return 0;
    return recordSession(game, segments);
  });

  ipcMain.handle('launch-game', (_e, id) => {
    const game = byId(id);
    if (!game || !game.installPath || !fs.existsSync(game.installPath)) {
      return { launched: false, error: 'No launchable executable for this game.' };
    }
    if (activeLaunch) {
      return { launched: false, error: 'A game is already running.' };
    }
    try {
      const { spawn } = require('child_process');
      const useShell = /\.(bat|cmd)$/i.test(game.installPath);
      const child = spawn(game.installPath, [], { detached: false, stdio: 'ignore', shell: useShell });
      activeLaunch = { id, start: Date.now(), child };
      child.on('exit', () => finalizeLaunch());
      child.on('error', () => finalizeLaunch());
      return { launched: true };
    } catch (err) {
      return { launched: false, error: String(err && err.message ? err.message : err) };
    }
  });

  ipcMain.handle('pick-executable', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select the game executable',
      properties: ['openFile'],
      filters: [
        { name: 'Executables', extensions: ['exe', 'bat', 'cmd'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('pick-image', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select an image',
      properties: ['openFile'],
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('get-games-folder', () => gamesRoot || '');

  ipcMain.handle('open-games-folder', () => {
    if (!gamesRoot) return 'The Game folder has not been created yet.';
    return shell.openPath(gamesRoot);
  });

  ipcMain.handle('get-active-session', () =>
    activeLaunch ? { gameId: activeLaunch.id, startedAt: activeLaunch.start } : null
  );
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0b0e14',
    title: 'Game Lord',
    frame: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(() => {
  // No File / Edit / View menu bar.
  Menu.setApplicationMenu(null);

  // Reopen the previously chosen Game folder if it still exists. Otherwise the
  // renderer asks the user to choose a location on first launch.
  const config = readConfig();
  if (config.gamesRoot && fs.existsSync(config.gamesRoot)) {
    gamesRoot = config.gamesRoot;
    loadGamesFromDisk();
  }

  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (activeLaunch) finalizeLaunch();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
