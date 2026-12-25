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
  fs.cpSync(lib.gamesRoot, dest, { recursive: true, errorOnExist: true, force: false });
  return dest;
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

module.exports = { exportLibrary, importLibrary };
