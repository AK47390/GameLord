'use strict';

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { ipcMain, dialog, shell, app } = require('electron');
const library = require('./library');
const playtime = require('./playtime');
const { scanForGames } = require('./scan');
const { exportLibrary, importLibrary, exportStatsCsv, exportStatsJson } = require('./transfer');
const { readConfig, writeConfig } = require('./config');
const win = require('./window');
const vault = require('./vault');

const { lib, GAME_FOLDER_NAME, VALID_THEMES, byId, requireFolder, isValidGenre } = library;

const isImage = (p) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(p || '');

function fail(message) { throw new Error(message); }

function registerIpc() {
  // ----- window -----
  ipcMain.handle('window-minimize', (e) => { win.windowFrom(e)?.minimize(); });
  ipcMain.handle('window-toggle-fullscreen', (e) => {
    const w = win.windowFrom(e);
    if (w) w.setFullScreen(!w.isFullScreen());
  });
  ipcMain.handle('window-close', (e) => { win.windowFrom(e)?.close(); });
  ipcMain.handle('window-confirm-close', () => win.confirmClose());
  ipcMain.handle('window-cancel-close', () => win.cancelClose());
  ipcMain.handle('get-window-state', (e) => ({ fullscreen: Boolean(win.windowFrom(e)?.isFullScreen()) }));

  // ----- setup -----
  ipcMain.handle('get-setup-state', () => {
    const saved = readConfig().gamesRoot || '';
    return {
      configured: Boolean(lib.gamesRoot),
      gamesRoot: lib.gamesRoot || '',
      // Warn when the folder that was used last time has been moved or deleted.
      missing: Boolean(!lib.gamesRoot && saved)
    };
  });

  ipcMain.handle('choose-games-location', async () => {
    const result = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Choose where to create the "Game" folder',
      buttonLabel: 'Use this location',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { cancelled: true };

    const root = path.join(result.filePaths[0], GAME_FOLDER_NAME);
    if (fs.existsSync(root) && !fs.statSync(root).isDirectory()) fail(`"${root}" exists and is not a folder.`);
    const existed = fs.existsSync(root);
    const recovered = library.activateGamesRoot(root);
    writeConfig({ gamesRoot: root });
    return { cancelled: false, gamesRoot: root, existed, recovered };
  });

  ipcMain.handle('get-games-folder', () => lib.gamesRoot || '');
  ipcMain.handle('open-games-folder', () => {
    if (!lib.gamesRoot) return 'The Game folder has not been created yet.';
    return shell.openPath(lib.gamesRoot);
  });

  // ----- library -----
  ipcMain.handle('get-games', () => lib.games.map(library.serialize));
  ipcMain.handle('get-game', (_e, id) => {
    const g = byId(id);
    return g ? library.serialize(g) : null;
  });

  ipcMain.handle('add-game', async (_e, fields = {}) => {
    requireFolder();
    const title = String(fields.title || '').trim();
    if (!title) fail('A game name is required.');
    const installPath = String(fields.installPath || '').trim();
    // The same executable is already in the library: open that game instead of making a twin.
    if (installPath) {
      const existing = lib.games.find((g) => (g.installPath || '').toLowerCase() === installPath.toLowerCase());
      if (existing) return { duplicate: true, game: library.serialize(existing) };
    }
    const id = `game-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const folder = library.uniqueFolderName(library.safeFolderName(title));
    const game = {
      id, folder,
      title: title.slice(0, 80),
      genre: isValidGenre(fields.genre) ? fields.genre : 'Adventure',
      theme: VALID_THEMES.includes(fields.theme) ? fields.theme : 'neon',
      description: String(fields.description || '').slice(0, 2000),
      notes: String(fields.notes || '').slice(0, 5000),
      rating: library.sanitizeRating(fields.rating),
      tags: library.sanitizeTags(fields.tags),
      status: library.sanitizeStatus(fields.status),
      hidden: Boolean(fields.hidden),
      bgFocus: library.sanitizeFocus(fields.bgFocus),
      pfpFocus: library.sanitizeFocus(fields.pfpFocus),
      source: 'imported',
      favorite: false,
      added: Date.now(),
      installPath,
      launcher: Boolean(fields.launcher),
      extraPaths: library.sanitizeExtraPaths(fields.extraPaths),
      pfp: null, background: null, thumb: null,
      history: {}, archivedSeconds: 0
    };
    fs.mkdirSync(library.gameDir(game), { recursive: true });
    if (fields.pfpSrc && fs.existsSync(fields.pfpSrc)) library.setImage(game, 'pfp', fields.pfpSrc);
    if (fields.backgroundSrc && fs.existsSync(fields.backgroundSrc)) library.setImage(game, 'background', fields.backgroundSrc);
    lib.games.push(game);
    library.saveGame(game);
    if (!game.pfp) await extractIcon(game); // no picture chosen: use the executable's icon
    return library.serialize(game);
  });

  ipcMain.handle('update-game', (_e, id, fields = {}) => {
    requireFolder();
    const game = byId(id);
    if (!game) fail('Game not found.');
    if (typeof fields.title === 'string' && fields.title.trim()) {
      game.title = fields.title.trim().slice(0, 80);
      library.renameFolderForTitle(game);
    }
    if (isValidGenre(fields.genre)) game.genre = fields.genre;
    if (VALID_THEMES.includes(fields.theme)) game.theme = fields.theme;
    if (typeof fields.description === 'string') game.description = fields.description.slice(0, 2000);
    if (typeof fields.notes === 'string') game.notes = fields.notes.slice(0, 5000);
    if (fields.rating !== undefined) game.rating = library.sanitizeRating(fields.rating);
    if (Array.isArray(fields.tags)) game.tags = library.sanitizeTags(fields.tags);
    if (fields.status !== undefined) game.status = library.sanitizeStatus(fields.status);
    if (typeof fields.installPath === 'string') game.installPath = fields.installPath.trim();
    if (typeof fields.launcher === 'boolean') game.launcher = fields.launcher;
    if (Array.isArray(fields.extraPaths)) game.extraPaths = library.sanitizeExtraPaths(fields.extraPaths);
    if (typeof fields.favorite === 'boolean') game.favorite = fields.favorite;
    if (typeof fields.hidden === 'boolean') game.hidden = fields.hidden;
    if (fields.bgFocus) game.bgFocus = library.sanitizeFocus(fields.bgFocus);
    if (fields.pfpFocus) game.pfpFocus = library.sanitizeFocus(fields.pfpFocus);

    for (const [key, field] of [['pfpSrc', 'pfp'], ['backgroundSrc', 'background']]) {
      if (fields[key] === undefined) continue;
      if (fields[key] === null) library.clearImage(game, field);
      else if (fs.existsSync(fields[key])) {
        library.setImage(game, field, fields[key]);
        // A new picture starts centred, unless the editor sent a focus for it.
        if (!fields[field === 'pfp' ? 'pfpFocus' : 'bgFocus']) {
          game[field === 'pfp' ? 'pfpFocus' : 'bgFocus'] = { ...library.DEFAULT_FOCUS };
        }
      }
    }
    library.saveGame(game);
    return library.serialize(game);
  });

  ipcMain.handle('remove-game', (_e, id) => {
    requireFolder();
    const game = byId(id);
    if (!game) return false;
    try { fs.rmSync(library.gameDir(game), { recursive: true, force: true }); } catch {}
    lib.games = lib.games.filter((g) => g.id !== id);
    return true;
  });

  ipcMain.handle('set-favorite', (_e, id, value) => {
    const game = byId(id);
    if (!game) return false;
    game.favorite = Boolean(value);
    library.saveGame(game);
    return true;
  });

  ipcMain.handle('get-library-problems', () => library.lib.problems.slice());
  // Thumbnail pixels, on demand. One id returns one data URL; a list of ids returns { id: dataUrl }
  // so a page of cards costs one round trip instead of one per card.
  ipcMain.handle('get-thumb-data', (_e, ids) => {
    if (!Array.isArray(ids)) return library.thumbDataUrl(byId(ids));
    const out = {};
    for (const id of ids.slice(0, 400)) {
      const url = library.thumbDataUrl(byId(id));
      if (url) out[id] = url;
    }
    return out;
  });
  ipcMain.handle('get-game-sessions', (_e, id) => {
    const g = byId(id);
    return g && Array.isArray(g.sessionLog) ? g.sessionLog : [];
  });

  // ----- playtime editing: set, change or clear one day for one game -----
  ipcMain.handle('set-day-playtime', (_e, id, key, seconds) => {
    requireFolder();
    const game = byId(id);
    if (!game) fail('Game not found.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key || ''))) fail('That date is not valid.');
    const value = Math.round(Number(seconds));
    if (!Number.isFinite(value) || value < 0 || value > 86400) fail('Playtime must be between 0 seconds and 24 hours.');
    if (value <= 0) delete game.history[key];
    else game.history[key] = value;
    library.saveGame(game);
    return library.serialize(game);
  });

  // ----- tags -----
  ipcMain.handle('rename-tag', (_e, from, to) => library.renameTag(from, to));
  ipcMain.handle('delete-tag', (_e, tag) => library.deleteTag(tag));
  ipcMain.handle('merge-tag', (_e, from, to) => library.mergeTags(from, to));

  // ----- custom genres (kept in config.json, next to the Game folder pointer) -----
  ipcMain.handle('get-custom-genres', () => library.lib.customGenres.slice());
  ipcMain.handle('set-custom-genres', (_e, list) => {
    const custom = library.setCustomGenres(list);
    writeConfig({ ...readConfig(), customGenres: custom });
    return custom;
  });

  ipcMain.handle('extract-exe-icon', async (_e, id) => {
    requireFolder();
    const game = byId(id);
    if (!game) fail('Game not found.');
    if (!(await extractIcon(game))) fail('Could not read an icon from this executable.');
    return library.serialize(game);
  });

  // ----- vault -----
  ipcMain.handle('vault-state', () => ({ hasPin: vault.hasPin() }));
  ipcMain.handle('vault-create-pin', (_e, pin) => vault.setPin(pin));
  ipcMain.handle('vault-check-pin', (_e, pin) => vault.checkPin(pin));

  // ----- launching -----
  ipcMain.handle('launch-game', (_e, id) => playtime.launch(byId(id)));
  ipcMain.handle('get-active-session', () => playtime.getActiveSession());
  ipcMain.handle('get-monitor-snapshot', () => playtime.monitorSnapshot());
  ipcMain.handle('open-monitor', () => { win.openMonitor(); return true; });
  ipcMain.handle('monitor-minimize', () => win.minimizeMonitor());
  ipcMain.handle('monitor-close', () => win.closeMonitor());

  // ----- scan -----
  ipcMain.handle('scan-folder', async () => {
    requireFolder();
    const picked = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Choose a folder to scan for games',
      properties: ['openDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return { cancelled: true, candidates: [] };
    const known = new Set(lib.games.map((g) => g.installPath.toLowerCase()).filter(Boolean));
    const candidates = scanForGames(picked.filePaths[0])
      .filter((c) => !known.has(c.path.toLowerCase()));
    return { cancelled: false, folder: picked.filePaths[0], candidates };
  });

  // ----- backups -----
  ipcMain.handle('export-backup', async () => {
    requireFolder();
    const picked = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Choose where to save the backup',
      buttonLabel: 'Save backup here',
      properties: ['openDirectory', 'createDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return { cancelled: true };
    return { cancelled: false, path: exportLibrary(picked.filePaths[0]) };
  });

  ipcMain.handle('import-backup', async () => {
    requireFolder();
    const picked = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Choose a backup folder to import',
      buttonLabel: 'Import games',
      properties: ['openDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return { cancelled: true };
    return { cancelled: false, imported: importLibrary(picked.filePaths[0]) };
  });

  // ----- playtime export (CSV, one row per game per day) -----
  ipcMain.handle('export-stats', async (_e, includeHidden) => {
    requireFolder();
    const picked = await dialog.showSaveDialog(win.getWindow(), {
      title: 'Save playtime as CSV',
      buttonLabel: 'Save CSV',
      defaultPath: `Game Lord playtime ${library.dateKey()}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    });
    if (picked.canceled || !picked.filePath) return { cancelled: true };
    // The byte-order mark makes Excel open accented game names correctly.
    fs.writeFileSync(picked.filePath, '\uFEFF' + exportStatsCsv(Boolean(includeHidden)), 'utf8');
    return { cancelled: false, path: picked.filePath };
  });

  // ----- playtime export (JSON, one object per game with its daily history) -----
  ipcMain.handle('export-stats-json', async (_e, includeHidden) => {
    requireFolder();
    const picked = await dialog.showSaveDialog(win.getWindow(), {
      title: 'Save playtime as JSON',
      buttonLabel: 'Save JSON',
      defaultPath: `Game Lord playtime ${library.dateKey()}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (picked.canceled || !picked.filePath) return { cancelled: true };
    fs.writeFileSync(picked.filePath, exportStatsJson(Boolean(includeHidden)), 'utf8');
    return { cancelled: false, path: picked.filePath };
  });

  // ----- shortcuts (.lnk): the target is what Game Lord launches and watches -----
  ipcMain.handle('resolve-shortcut', async (_e, filePath) => {
    const p = String(filePath || '');
    if (!/\.lnk$/i.test(p) || !fs.existsSync(p)) return null;
    const script = '$ErrorActionPreference = "Stop"\n'
      + `try { $s = (New-Object -ComObject WScript.Shell).CreateShortcut('${p.replace(/'/g, "''")}'); $s.TargetPath } catch { "" }`;
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 15000 }, (err, stdout) => {
          if (err) return resolve(null);
          const target = String(stdout || '').trim();
          resolve(target && fs.existsSync(target) ? target : null);
        });
    });
  });

  // ----- pickers -----
  ipcMain.handle('pick-executable', async () => {
    const r = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Select the game executable',
      properties: ['openFile'],
      filters: [
        { name: 'Executables', extensions: ['exe', 'bat', 'cmd'] },
        { name: 'Shortcuts', extensions: ['lnk'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Choose a folder the game uses',
      properties: ['openDirectory']
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  ipcMain.handle('pick-image', async () => {
    const r = await dialog.showOpenDialog(win.getWindow(), {
      title: 'Select an image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }, { name: 'All files', extensions: ['*'] }]
    });
    return r.canceled || !r.filePaths.length || !isImage(r.filePaths[0]) ? null : r.filePaths[0];
  });
}

async function extractIcon(game) {
  if (!game.installPath || !/\.exe$/i.test(game.installPath) || !fs.existsSync(game.installPath)) return false;
  try {
    const img = await app.getFileIcon(game.installPath, { size: 'large' });
    if (!img || img.isEmpty()) return false;
    const tmp = path.join(library.gameDir(game), 'pfp.png');
    fs.writeFileSync(tmp, img.toPNG());
    if (game.pfp && game.pfp !== 'pfp.png') library.clearImage(game, 'pfp');
    game.pfp = 'pfp.png';
    library.saveGame(game);
    return true;
  } catch {
    return false;
  }
}

module.exports = { registerIpc };
