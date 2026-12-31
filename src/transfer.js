'use strict';

// Backups: export the whole Game folder, or import games from a backup.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { lib, dateKey, uniqueFolderName, safeFolderName, loadGamesFromDisk } = require('./library');

/** Copy the Game folder into `parentDir` as "Game Lord backup <date>". */
function exportLibrary(parentDir) {
  if (!lib.gamesRoot) throw new Error('The Game folder has not been created yet.');
  let dest = path.join(parentDir, `Game Lord backup ${dateKey()}`);
  let n = 2;
  while (fs.existsSync(dest)) dest = path.join(parentDir, `Game Lord backup ${dateKey()} (${n++})`);
  // The PIN hash stays out of the backup: it protects this computer's vault, not the games.
  const vault = path.join(path.resolve(lib.gamesRoot), 'vault.json');
  fs.cpSync(lib.gamesRoot, dest, {
    recursive: true, errorOnExist: true, force: false,
    filter: (src) => path.resolve(src) !== vault && !/\.bak$|\.tmp$|\.new$/.test(src)
  });
  return dest;
}

const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * Every day of playtime as CSV rows: date, game, genre, source, seconds.
 * Hidden games are left out unless `includeHidden` is set (the stats unlock).
 */
function exportStatsCsv(includeHidden) {
  if (!lib.gamesRoot) throw new Error('The Game folder has not been created yet.');
  const rows = [['date', 'game', 'genre', 'source', 'seconds']];
  for (const game of lib.games) {
    if (game.hidden && !includeHidden) continue;
    const keys = Object.keys(game.history || {}).filter((k) => game.history[k] > 0).sort();
    for (const key of keys) {
      rows.push([key, game.title, game.genre, game.source, Math.floor(game.history[key])]);
    }
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/**
 * Import every game folder (one with meta.json) from `sourceDir`.
 * Copies are added next to the existing games. If an id already exists, the copy gets a new id.
 */
function importLibrary(sourceDir) {
  if (!lib.gamesRoot) throw new Error('The Game folder has not been created yet.');
  const src = path.resolve(sourceDir);
  if (src === path.resolve(lib.gamesRoot)) throw new Error('Choose a backup folder, not the Game folder itself.');

  const existingIds = new Set(lib.games.map((g) => g.id));
  let imported = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(src, entry.name, 'meta.json');
    if (!fs.existsSync(metaPath)) continue;
    let meta;
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { continue; }
    if (!meta || typeof meta.title !== 'string') continue;

    const folder = uniqueFolderName(safeFolderName(meta.title));
    const dest = path.join(lib.gamesRoot, folder);
    fs.cpSync(path.join(src, entry.name), dest, { recursive: true, errorOnExist: true, force: false });

    if (typeof meta.id !== 'string' || existingIds.has(meta.id)) {
      meta.id = `game-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      fs.writeFileSync(path.join(dest, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    }
    existingIds.add(meta.id);
    imported += 1;
  }
  loadGamesFromDisk();
  return imported;
}

/**
 * The same playtime data as JSON: one object per game with its daily history.
 * Hidden games are left out unless `includeHidden` is set (the stats unlock).
 */
function exportStatsJson(includeHidden) {
  if (!lib.gamesRoot) throw new Error('The Game folder has not been created yet.');
  const games = [];
  for (const game of lib.games) {
    if (game.hidden && !includeHidden) continue;
    const history = {};
    let totalSeconds = 0;
    for (const [key, value] of Object.entries(game.history || {})) {
      if (!(value > 0)) continue;
      const seconds = Math.floor(value);
      history[key] = seconds;
      totalSeconds += seconds;
    }
    games.push({
      title: game.title,
      genre: game.genre,
      source: game.source,
      status: game.status || 'none',
      favorite: Boolean(game.favorite),
      tags: game.tags || [],
      added: game.added ? new Date(game.added).toISOString() : null,
      totalSeconds,
      history
    });
  }
  games.sort((a, b) => a.title.localeCompare(b.title));
  return `${JSON.stringify({ exportedAt: new Date().toISOString(), app: 'Game Lord', games }, null, 2)}\n`;
}

module.exports = { exportLibrary, importLibrary, exportStatsCsv, exportStatsJson };
