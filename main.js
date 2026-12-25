'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');

// ---------------------------------------------------------------------------
// Where things live
// ---------------------------------------------------------------------------
// The user picks a location on first launch and Game Lord creates a folder
// named "Game" there. Every game gets its own subfolder, named after the game,
// holding its metadata, pictures, and playtime history. That folder sits
// outside the install directory, so uninstalling the app leaves it intact;
// reinstalling and choosing the same location restores the library.
//
// A small pointer file (config.json) in the per-user app data directory
// remembers which "Game" folder to use, so the app reopens it automatically.
const GAME_FOLDER_NAME = 'Game';
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');
const CHECKPOINT_MS = 60 * 1000; // playtime is saved this often while a game runs

let gamesRoot = null; // absolute path of the "Game" folder once configured
let games = [];
let mainWindow = null;
let activeLaunch = null; // { id, start, savedUntil, child, timer }
let allowClose = false;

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
// Folder naming: each game's folder is named after its title
// ---------------------------------------------------------------------------
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

function safeFolderName(title) {
  let name = String(title)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80);
  if (!name) return 'Game';
  if (RESERVED_NAME.test(name)) name = `${name}_`;
  return name;
}

/** A folder name under the Game folder that no other game is using. */
function uniqueFolderName(base, ownFolder = null) {
  let name = base;
  let n = 2;
  while (name !== ownFolder && fs.existsSync(path.join(gamesRoot, name))) {
    name = `${base} (${n++})`;
  }
  return name;
}

// ---------------------------------------------------------------------------
// Per-game storage helpers
// ---------------------------------------------------------------------------
function gameDir(game) {
  return path.join(gamesRoot, game.folder);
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
  return fileToDataUrl(path.join(gameDir(game), game[field]));
}

function totalSecondsOf(game) {
  const historySeconds = Object.values(game.history || {}).reduce((a, b) => a + b, 0);
  return (game.archivedSeconds || 0) + historySeconds;
}

function serialize(game) {
  return {
    id: game.id,
    folder: game.folder,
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
  const dir = gameDir(game);
  fs.mkdirSync(dir, { recursive: true });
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
  const target = path.join(dir, 'meta.json');
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(temp, target);
}

/** Rename the game's folder so it matches the current title. */
function renameFolderForTitle(game) {
  const wanted = safeFolderName(game.title);
  if (wanted === game.folder) return;
  const target = uniqueFolderName(wanted, game.folder);
  try {
    fs.renameSync(gameDir(game), path.join(gamesRoot, target));
    game.folder = target;
  } catch {
    // If the folder is open elsewhere (e.g. in Explorer), keep the old name.
  }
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

    const game = {
      id: meta.id,
      folder: entry.name,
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
    };
    games.push(game);
    // Older builds named folders by id; bring them in line with the title.
    renameFolderForTitle(game);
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

function requireFolder() {
  if (!gamesRoot) throw new Error('Choose where to create the Game folder first.');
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

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** Save the time played since the last checkpoint. Called periodically and at exit. */
function checkpointLaunch() {
  if (!activeLaunch) return;
  const now = Date.now();
  const game = byId(activeLaunch.id);
  if (game && now > activeLaunch.savedUntil) {
    recordSession(game, [{ start: activeLaunch.savedUntil, end: now }]);
  }
  activeLaunch.savedUntil = now;
}

function finalizeLaunch() {
  if (!activeLaunch) return;
  clearInterval(activeLaunch.timer);
  const id = activeLaunch.id;
  checkpointLaunch();
  activeLaunch = null;
  sendToRenderer('playtime-updated', id);
}

// ---------------------------------------------------------------------------
// Executable icon -> profile picture
// ---------------------------------------------------------------------------
async function extractIconToGame(game) {
  if (!game.installPath || !/\.exe$/i.test(game.installPath) || !fs.existsSync(game.installPath)) return false;
  try {
    const img = await app.getFileIcon(game.installPath, { size: 'large' });
    if (!img || img.isEmpty()) return false;
    const dir = gameDir(game);
    removeOldImage(dir, game.pfp);
    fs.writeFileSync(path.join(dir, 'pfp.png'), img.toPNG());
    game.pfp = 'pfp.png';
    saveGame(game);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// IPC handlers
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('window-minimize', (e) => { BrowserWindow.fromWebContents(e.sender)?.minimize(); });
  ipcMain.handle('window-toggle-fullscreen', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w) w.setFullScreen(!w.isFullScreen());
  });
  ipcMain.handle('window-close', (e) => { BrowserWindow.fromWebContents(e.sender)?.close(); });
  ipcMain.handle('window-confirm-close', (e) => {
    allowClose = true;
    BrowserWindow.fromWebContents(e.sender)?.close();
  });
  ipcMain.handle('get-window-state', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    return { fullscreen: Boolean(w && w.isFullScreen()) };
  });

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

  ipcMain.handle('add-game', async (_e, fields = {}) => {
    requireFolder();
    const title = String(fields.title || '').trim();
    if (!title) throw new Error('A game name is required.');
    const id = `game-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const folder = uniqueFolderName(safeFolderName(title));
    const dir = path.join(gamesRoot, folder);
    fs.mkdirSync(dir, { recursive: true });

    let pfp = null, background = null;
    if (fields.pfpSrc && fs.existsSync(fields.pfpSrc)) pfp = copyImage(fields.pfpSrc, dir, 'pfp');
    if (fields.backgroundSrc && fs.existsSync(fields.backgroundSrc)) background = copyImage(fields.backgroundSrc, dir, 'bg');

    const game = {
      id,
      folder,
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
    // No picture chosen: use the icon from the game's executable.
    if (!pfp) await extractIconToGame(game);
    return serialize(game);
  });

  ipcMain.handle('extract-exe-icon', async (_e, id) => {
    requireFolder();
    const game = byId(id);
    if (!game) throw new Error('Game not found.');
    const ok = await extractIconToGame(game);
    if (!ok) throw new Error('Could not read an icon from this executable.');
    return serialize(game);
  });

  ipcMain.handle('update-game', (_e, id, fields = {}) => {
    requireFolder();
    const game = byId(id);
    if (!game) throw new Error('Game not found.');

    if (typeof fields.title === 'string' && fields.title.trim()) {
      game.title = fields.title.trim().slice(0, 80);
      renameFolderForTitle(game);
    }
    if (fields.genre && VALID_GENRES.includes(fields.genre)) game.genre = fields.genre;
    if (fields.theme && VALID_THEMES.includes(fields.theme)) game.theme = fields.theme;
    if (typeof fields.description === 'string') game.description = fields.description.slice(0, 2000);
    if (typeof fields.installPath === 'string') game.installPath = fields.installPath.trim();
    if (typeof fields.favorite === 'boolean') game.favorite = fields.favorite;

    const dir = gameDir(game);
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
    try { fs.rmSync(gameDir(game), { recursive: true, force: true }); } catch {}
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
      const now = Date.now();
      activeLaunch = { id, start: now, savedUntil: now, child, timer: null };
      activeLaunch.timer = setInterval(() => {
        checkpointLaunch();
        sendToRenderer('playtime-saved', id);
      }, CHECKPOINT_MS);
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
    fullscreen: true,
    show: false,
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

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('enter-full-screen', () => sendToRenderer('window-state', { fullscreen: true }));
  mainWindow.on('leave-full-screen', () => sendToRenderer('window-state', { fullscreen: false }));

  // Let the renderer fade out before the window really closes.
  mainWindow.on('close', (e) => {
    if (!allowClose) {
      e.preventDefault();
      sendToRenderer('window-closing');
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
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
