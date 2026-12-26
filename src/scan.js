'use strict';

// Find game executables inside a folder. Nothing is created here: the user
// reviews the results in the app and approves each game first.
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = /^(redist|_?commonredist|directx|vcredist|dotnet|__installer|installer|support|crashhandler|engine|uninstall|driver|drivers|prerequisites|backup|_?temp)$/i;
const SKIP_EXE = /(unins|uninstall|setup|install|redist|vc_?redist|dxsetup|crash|helper|updater|benchmark|report|config)/i;

function cleanTitle(text) {
  return String(text).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Untitled game';
}

/**
 * Breadth-first search for .exe files, up to `maxDepth` folders deep.
 * Returns [{ path, title, file }] for executables that look like games.
 */
function scanForGames(root, { maxDepth = 4, maxResults = 300 } = {}) {
  const results = [];
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length && results.length < maxResults) {
    const { dir, depth } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !entry.name.startsWith('.') && !SKIP_DIRS.test(entry.name)) {
          queue.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.isFile() && /\.exe$/i.test(entry.name) && !SKIP_EXE.test(entry.name)) {
        // Name the game after its top-level folder (e.g. "Dark_Quest" for Dark_Quest/bin/Game.exe).
        // Loose executables at the root use the file name.
        const rel = path.relative(root, full).split(path.sep);
        const base = rel.length > 1 ? rel[0] : entry.name.replace(/\.exe$/i, '');
        results.push({ path: full, title: cleanTitle(base), file: entry.name });
      }
    }
  }
  return results;
}

/**
 * Every .exe file name under `root` (down to `maxDepth` folders), lower-cased, with no filtering by
 * name. Used to watch a launcher game: any of these running means the game is running. Installer
 * and redistributable folders are still skipped.
 */
function listFolderExecutables(root, { maxDepth = 4, maxFiles = 3000 } = {}) {
  const names = new Set();
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length && names.size < maxFiles) {
    const { dir, depth } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth < maxDepth && !entry.name.startsWith('.') && !SKIP_DIRS.test(entry.name)) {
          queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
      } else if (entry.isFile() && /\.exe$/i.test(entry.name)) {
        names.add(entry.name.toLowerCase());
      }
    }
  }
  return [...names];
}

module.exports = { scanForGames, cleanTitle, listFolderExecutables };
