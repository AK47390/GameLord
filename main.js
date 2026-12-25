'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
// The app keeps a persistent "games" folder. By default it lives inside the
// OS application-data directory (e.g. %APPDATA%/GameLord/games on Windows),
// so it survives restarts and updates. The built-in games are seeded there
// on first launch.
const USER_DATA = app.getPath('userData');
const GAMES_ROOT = path.join(USER_DATA, 'games');

const VALID_GENRES = ['RPG', 'Action', 'Adventure', 'Strategy', 'Racing'];
const VALID_THEMES = ['ember', 'neon', 'gold', 'ocean', 'shadow', 'space'];

// ---------------------------------------------------------------------------
// Sample-history seeding (so the built-in games have life-like statistics)
// ---------------------------------------------------------------------------
function dateKey(date) {
  const d = date || new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dayOffset(offset) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d;
}

function makeSampleHistory(hours, seed) {
  const history = {};
  if (hours <= 0) return history;
  const entries = [];
  for (let day = 0; day < 30; day++) {
    if ((day + seed) % 5 === 3 || (day + seed * 2) % 7 === 5) continue;
    entries.push({ day, minutes: 20 + ((day * 17 + seed * 29) % 70) });
  }
  const rawTotal = entries.reduce((sum, e) => sum + e.minutes * 60, 0);
  const recentTarget = hours * 3600 * 0.68;
  entries.forEach((e) => {
    history[dateKey(dayOffset(-e.day))] = Math.max(60, Math.round(e.minutes * 60 * recentTarget / rawTotal));
  });
  return history;
}

// ---------------------------------------------------------------------------
// Built-in games (placed into the "games" folder on first run)
// ---------------------------------------------------------------------------
const BUILT_IN = [
  { id: 'emberfall', title: 'Emberfall', genre: 'RPG', theme: 'ember', hours: 24.5,
    description: 'A dark fantasy journey through a fallen kingdom. Gather your allies, master forgotten magic, and reclaim the crown from the ashes.' },
  { id: 'neon-circuit', title: 'Neon Circuit', genre: 'Racing', theme: 'neon', hours: 12.8,
    description: 'Own the midnight streets in a futuristic racing playground. Tune your machine and chase the skyline.' },
  { id: 'crown-conquest', title: 'Crown & Conquest', genre: 'Strategy', theme: 'gold', hours: 6.2,
    description: 'Build an empire from its first stone. Forge alliances, defend your borders, and guide your kingdom through an age of discovery.' },
  { id: 'azure-depths', title: 'Azure Depths', genre: 'Adventure', theme: 'ocean', hours: 0,
    description: 'Dive into a luminous ocean filled with forgotten ruins and extraordinary creatures.' },
  { id: 'shadow-protocol', title: 'Shadow Protocol', genre: 'Action', theme: 'shadow', hours: 3.2,
    description: 'Move unseen through a city of secrets. Plan your route, outsmart your enemies, and disappear before the next alarm.' },
  { id: 'solar-frontier', title: 'Solar Frontier', genre: 'Adventure', theme: 'space', hours: 8.6,
    description: 'Chart a course beyond the familiar. Explore distant planets and find your own place among the stars.' }
].map((g, i) => ({
  ...g,
  source: 'built-in',
  favorite: i === 0 || i === 2,
  added: Date.now() - i * 86400000,
  installPath: '',
  pfp: null,
  background: null,
  history: makeSampleHistory(g.hours, i + 1),
  archivedSeconds: 0
})).map((g) => ({
  ...g,
  archivedSeconds: Math.max(0, Math.round(g.hours * 3600 - Object.values(g.history).reduce((a, b) => a + b, 0)))
}));

// ---------------------------------------------------------------------------
// In-memory store + disk helpers
// ---------------------------------------------------------------------------
let games = [];

function gameDir(id) {
  return path.join(GAMES_ROOT, id);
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
      : 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function readImageField(game, field) {
  if (!game[field]) return null;
  const file = path.join(gameDir(game.id), game[field]);
  return fileToDataUrl(file);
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
  const dir = gameDir(game.id);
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
  fs.writeFileSync(metaPath(game.id), JSON.stringify(meta, null, 2), 'utf8');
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

function loadGames() {
  fs.mkdirSync(GAMES_ROOT, { recursive: true });
  const ids = new Set();

  // Seed built-in games that do not yet exist on disk.
  for (const built of BUILT_IN) {
    const dir = gameDir(built.id);
    if (!fs.existsSync(metaPath(built.id))) {
      saveGame(built);
    }
    ids.add(built.id);
  }

  // Load everything present in the games folder.
  const entries = fs.readdirSync(GAMES_ROOT, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const mp = metaPath(entry.name);
    if (!fs.existsSync(mp)) continue;
    let meta;
    try { meta = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch { continue; }
    if (!meta || typeof meta.id !== 'string' || typeof meta.title !== 'string') continue;
    meta.genre = VALID_GENRES.includes(meta.genre) ? meta.genre : 'Adventure';
    meta.theme = VALID_THEMES.includes(meta.theme) ? meta.theme : 'neon';
    meta.history = sanitizeHistory(meta.history);
    meta.archivedSeconds = Math.max(0, Number(meta.archivedSeconds) || 0);
    meta.source = meta.source === 'built-in' ? 'built-in' : 'imported';
    meta.favorite = Boolean(meta.favorite);
    meta.added = Number(meta.added) || Date.now();
    meta.installPath = typeof meta.installPath === 'string' ? meta.installPath : '';
    meta.pfp = typeof meta.pfp === 'string' ? meta.pfp : null;
    meta.background = typeof meta.background === 'string' ? meta.background : null;
    meta.description = typeof meta.description === 'string' ? meta.description : '';
    games.push(meta);
    ids.add(meta.id);
  }

  // Ensure the built-in entries we just seeded are in memory.
  for (const built of BUILT_IN) {
    if (!games.some((g) => g.id === built.id)) games.push(built);
  }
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

// ---------------------------------------------------------------------------
// Game launching (real executables) with automatic tracking
// ---------------------------------------------------------------------------
let activeLaunch = null;
let mainWindow = null;

function finalizeLaunch() {
  if (!activeLaunch) return;
  const { id, start } = activeLaunch;
  const end = Date.now();
  const game = byId(id);
  if (game && end > start) recordSession(game, [{ start, end }]);
  activeLaunch = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('playtime-updated', id);
  }
}

// ---------------------------------------------------------------------------
// IPC handlers
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('get-games', () => games.map(serialize));

  ipcMain.handle('get-game', (_e, id) => {
    const g = byId(id);
    return g ? serialize(g) : null;
  });

  ipcMain.handle('add-game', (_e, fields = {}) => {
    const title = String(fields.title || '').trim();
    if (!title) throw new Error('A game title is required.');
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
      description: String(fields.description || 'A new world in the archive.').slice(0, 2000),
      source: 'imported',
      favorite: false,
      added: Date.now(),
      installPath: String(fields.installPath || '').trim(),
      pfp, background,
      history: {},
      archivedSeconds: 0
    };
    games.push(game);
    saveGame(game);
    return serialize(game);
  });

  ipcMain.handle('update-game', (_e, id, fields = {}) => {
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
    try {
      const { spawn } = require('child_process');
      const useShell = /\.(bat|cmd)$/i.test(game.installPath);
      const child = spawn(game.installPath, [], { detached: false, stdio: 'ignore', shell: useShell });
      const start = Date.now();
      activeLaunch = { id, start, child };
      child.on('exit', () => finalizeLaunch());
      child.on('error', () => finalizeLaunch());
      return { launched: true };
    } catch (err) {
      return { launched: false, error: String(err && err.message ? err.message : err) };
    }
  });

  ipcMain.handle('pick-executable', async () => {
    if (!mainWindow) return null;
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
    if (!mainWindow) return null;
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

  ipcMain.handle('get-games-folder', () => GAMES_ROOT);

  ipcMain.handle('open-games-folder', () => shell.openPath(GAMES_ROOT));

  ipcMain.handle('get-active-session', () => (activeLaunch ? { gameId: activeLaunch.id, startedAt: activeLaunch.start } : null));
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
    icon: path.join(__dirname, 'assets', 'icon.png'),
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
  loadGames();
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  // Record any still-running launch before we exit.
  if (activeLaunch) finalizeLaunch();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
