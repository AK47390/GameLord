'use strict';

// Library state and the on-disk format of the "Game" folder.
// Layout: <chosen location>/Game/<game title>/meta.json plus pictures.
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { nativeImage } = require('electron');

const GAME_FOLDER_NAME = 'Game';
const VALID_GENRES = ['RPG', 'Action', 'Adventure', 'Strategy', 'Racing', 'Visual Novel'];
const VALID_THEMES = ['ember', 'neon', 'gold', 'ocean', 'shadow', 'space'];
const VALID_STATUSES = ['none', 'playing', 'backlog', 'completed', 'dropped'];
const MAX_TAGS = 12;
const MAX_CUSTOM_GENRES = 24;
const DEFAULT_FOCUS = { x: 50, y: 50, zoom: 1 };
const THUMB_WIDTH = 480;

const lib = { gamesRoot: null, games: [], problems: [], customGenres: [] };

/** Genres the user added on top of the built-in ones (kept in config.json). */
function setCustomGenres(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = String(raw || '').trim().slice(0, 24);
    if (!name || VALID_GENRES.some((g) => g.toLowerCase() === name.toLowerCase())) continue;
    if (out.some((g) => g.toLowerCase() === name.toLowerCase())) continue;
    out.push(name);
    if (out.length >= MAX_CUSTOM_GENRES) break;
  }
  lib.customGenres = out;
  return out;
}
const allGenres = () => [...VALID_GENRES, ...lib.customGenres];
const isValidGenre = (genre) => allGenres().some((g) => g.toLowerCase() === String(genre || '').toLowerCase());

/** A status the user gave a game: playing, backlog, completed, dropped, or none. */
function sanitizeStatus(value) {
  const v = String(value || '').toLowerCase();
  return VALID_STATUSES.includes(v) ? v : 'none';
}

function dateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** A Windows-safe folder name based on the game's title. */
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

/** A folder name inside the Game folder that no other game is using. */
function uniqueFolderName(base, ownFolder = null) {
  let name = base;
  let n = 2;
  while (name !== ownFolder && fs.existsSync(path.join(lib.gamesRoot, name))) {
    name = `${base} (${n++})`;
  }
  return name;
}

const gameDir = (game) => path.join(lib.gamesRoot, game.folder);
const byId = (id) => lib.games.find((g) => g.id === id) || null;

function requireFolder() {
  if (!lib.gamesRoot) throw new Error('Choose where to create the Game folder first.');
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

function sanitizeTags(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    const tag = String(raw).trim().slice(0, 24);
    if (tag && !out.some((t) => t.toLowerCase() === tag.toLowerCase())) out.push(tag);
  }
  return out.slice(0, MAX_TAGS);
}

/** Where an image is centred (x, y in percent) and how far it is zoomed (1 to 3). */
function sanitizeFocus(value) {
  const v = value && typeof value === 'object' ? value : {};
  const clamp = (n, lo, hi, fallback) => (Number.isFinite(Number(n)) ? Math.min(hi, Math.max(lo, Number(n))) : fallback);
  return {
    x: clamp(v.x, 0, 100, DEFAULT_FOCUS.x),
    y: clamp(v.y, 0, 100, DEFAULT_FOCUS.y),
    zoom: Math.round(clamp(v.zoom, 1, 3, DEFAULT_FOCUS.zoom) * 100) / 100
  };
}

function sanitizeRating(value) {
  const n = Math.round(Number(value));
  return n >= 1 && n <= 5 ? n : 0;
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

/** A file:// link to a picture. The renderer loads it directly, so nothing is copied over IPC. */
function imageLink(game, field) {
  if (!game[field]) return null;
  const file = path.join(gameDir(game), game[field]);
  try {
    // The version in the query makes the browser reload a picture after it is replaced.
    return `${pathToFileURL(file).href}?v=${Math.floor(fs.statSync(file).mtimeMs)}`;
  } catch {
    return null;
  }
}

function totalSecondsOf(game) {
  const historySeconds = Object.values(game.history || {}).reduce((a, b) => a + b, 0);
  return (game.archivedSeconds || 0) + historySeconds;
}

/** The shape the renderer receives. Cards use the small thumbnail when one exists. */
function serialize(game) {
  return {
    id: game.id,
    folder: game.folder,
    title: game.title,
    genre: game.genre,
    theme: game.theme,
    description: game.description || '',
    notes: game.notes || '',
    rating: game.rating || 0,
    tags: game.tags || [],
    hidden: Boolean(game.hidden),
    bgFocus: game.bgFocus || DEFAULT_FOCUS,
    pfpFocus: game.pfpFocus || DEFAULT_FOCUS,
    source: game.source,
    favorite: Boolean(game.favorite),
    added: game.added,
    installPath: game.installPath || '',
    launcher: Boolean(game.launcher),
    history: game.history || {},
    extraPaths: game.extraPaths || [],
    archivedSeconds: game.archivedSeconds || 0,
    totalSeconds: totalSecondsOf(game),
    status: game.status || 'none',
    pfpUrl: imageLink(game, 'pfp'),
    backgroundUrl: imageLink(game, 'background'),
    // Small copy for the grid, loaded straight from the Game folder. The colour extraction asks
    // for its pixels separately (get-thumb-data), so the library list itself stays small.
    thumbUrl: imageLink(game, 'thumb')
  };
}

/** The thumbnail as a data URL, so the renderer can read its pixels for the card colour. */
function thumbDataUrl(game) {
  if (!game || !game.thumb) return null;
  return fileToDataUrl(path.join(gameDir(game), game.thumb));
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
    notes: game.notes,
    rating: game.rating,
    tags: game.tags,
    hidden: game.hidden,
    bgFocus: game.bgFocus,
    pfpFocus: game.pfpFocus,
    source: game.source,
    favorite: game.favorite,
    added: game.added,
    installPath: game.installPath,
    launcher: Boolean(game.launcher),
    sessionLog: Array.isArray(game.sessionLog) ? game.sessionLog : [],
    extraPaths: Array.isArray(game.extraPaths) ? game.extraPaths : [],
    pfp: game.pfp,
    background: game.background,
    thumb: game.thumb,
    history: game.history,
    archivedSeconds: game.archivedSeconds,
    status: game.status || 'none'
  };
  // Keep the last good copy, so a damaged meta.json can be recovered from meta.json.bak.
  const target = path.join(dir, 'meta.json');
  const backup = `${target}.bak`;
  try {
    if (fs.existsSync(target)) {
      JSON.parse(fs.readFileSync(target, 'utf8')); // only back up a file that still parses
      fs.copyFileSync(target, backup);
    }
  } catch { /* the old file is unreadable: leave the existing backup alone */ }
  // Write to a temp file first so an interrupted save cannot corrupt meta.json.
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(`${target}.tmp`, target);
}

/** Rename the game's folder so it matches the current title. */
function renameFolderForTitle(game) {
  const wanted = safeFolderName(game.title);
  if (wanted === game.folder) return;
  const target = uniqueFolderName(wanted, game.folder);
  try {
    fs.renameSync(gameDir(game), path.join(lib.gamesRoot, target));
    game.folder = target;
  } catch {
    // The folder is open somewhere else (for example in Explorer). Keep the old name.
  }
}

function removeFile(dir, name) {
  if (name) {
    try { fs.unlinkSync(path.join(dir, name)); } catch {}
  }
}

/** Small JPEG copy of a background, so the library grid loads quickly. */
function makeThumb(srcPath, dir) {
  const ext = (path.extname(srcPath) || '.png').toLowerCase();
  try {
    const img = nativeImage.createFromPath(srcPath);
    if (!img.isEmpty()) {
      const { width } = img.getSize();
      const small = width > THUMB_WIDTH ? img.resize({ width: THUMB_WIDTH }) : img;
      fs.writeFileSync(path.join(dir, 'thumb.jpg'), small.toJPEG(82));
      return 'thumb.jpg';
    }
  } catch {
    // fall through to the copy below
  }
  // The system cannot decode some formats (WebP, GIF, BMP). Keep the file as it is, so the card still gets its effect.
  try {
    const name = `thumb${ext}`;
    fs.copyFileSync(srcPath, path.join(dir, name));
    return name;
  } catch {
    return null;
  }
}

/** Store a picture for a game. `field` is 'pfp' or 'background'. Replaces the old one. */
function setImage(game, field, srcPath) {
  const dir = gameDir(game);
  const ext = (path.extname(srcPath) || '.png').toLowerCase();
  const name = (field === 'pfp' ? 'pfp' : 'bg') + ext;
  const dest = path.join(dir, name);
  const sameFile = path.resolve(srcPath) === path.resolve(dest);
  if (!sameFile) {
    // Copy under a temporary name first. The source can be the game's own old picture, which
    // must not be deleted before the copy has succeeded.
    const tmp = path.join(dir, `.${name}.new`);
    fs.copyFileSync(srcPath, tmp);
    if (game[field] && game[field] !== name) removeFile(dir, game[field]);
    removeFile(dir, name);
    fs.renameSync(tmp, dest);
  }
  game[field] = name;
  if (field === 'background') {
    removeFile(dir, game.thumb);
    game.thumb = makeThumb(dest, dir);
  }
}

function clearImage(game, field) {
  removeFile(gameDir(game), game[field]);
  game[field] = null;
  if (field === 'background') {
    removeFile(gameDir(game), game.thumb);
    game.thumb = null;
  }
}

/** Read every game folder under the Game folder. */
function loadGamesFromDisk() {
  lib.games = [];
  lib.problems = [];
  if (!lib.gamesRoot || !fs.existsSync(lib.gamesRoot)) return;

  for (const entry of fs.readdirSync(lib.gamesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(lib.gamesRoot, entry.name);
    const mp = path.join(dir, 'meta.json');
    if (!fs.existsSync(mp)) continue;
    let meta = null;
    let recovered = false;
    try {
      meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
    } catch {
      // Damaged meta.json: fall back to the backup written by the last good save.
      try { meta = JSON.parse(fs.readFileSync(`${mp}.bak`, 'utf8')); recovered = Boolean(meta); } catch { meta = null; }
    }
    if (!meta || typeof meta !== 'object' || typeof meta.id !== 'string' || typeof meta.title !== 'string') {
      lib.problems.push({ folder: entry.name, reason: recovered ? 'backup unreadable' : 'meta.json unreadable' });
      continue;
    }
    if (recovered) lib.problems.push({ folder: entry.name, reason: 'meta.json was damaged; restored from meta.json.bak' });

    const game = {
      id: meta.id,
      folder: entry.name,
      title: meta.title.trim().slice(0, 80) || 'Untitled',
      genre: isValidGenre(meta.genre) ? meta.genre : 'Adventure',
      theme: VALID_THEMES.includes(meta.theme) ? meta.theme : 'neon',
      description: typeof meta.description === 'string' ? meta.description : '',
      notes: typeof meta.notes === 'string' ? meta.notes : '',
      rating: sanitizeRating(meta.rating),
      tags: sanitizeTags(meta.tags),
      status: sanitizeStatus(meta.status),
      hidden: Boolean(meta.hidden),
      bgFocus: sanitizeFocus(meta.bgFocus),
      pfpFocus: sanitizeFocus(meta.pfpFocus),
      source: meta.source === 'built-in' ? 'built-in' : 'imported',
      favorite: Boolean(meta.favorite),
      added: Number(meta.added) || Date.now(),
      installPath: typeof meta.installPath === 'string' ? meta.installPath : '',
      launcher: Boolean(meta.launcher),
      sessionLog: Array.isArray(meta.sessionLog) ? meta.sessionLog.slice(-40) : [],
      extraPaths: sanitizeExtraPaths(meta.extraPaths),
      pfp: typeof meta.pfp === 'string' ? meta.pfp : null,
      background: typeof meta.background === 'string' ? meta.background : null,
      thumb: typeof meta.thumb === 'string' ? meta.thumb : null,
      history: sanitizeHistory(meta.history),
      archivedSeconds: Math.max(0, Number(meta.archivedSeconds) || 0)
    };
    lib.games.push(game);
    // Older builds named folders by id. Bring them in line with the title.
    renameFolderForTitle(game);
    // Games saved before thumbnails existed get one now, so their card background and frame still show.
    if (game.background && !game.thumb) {
      game.thumb = makeThumb(path.join(gameDir(game), game.background), gameDir(game));
      if (game.thumb) saveGame(game);
    }
  }
}

/** Make `root` the active Game folder, create it if needed, and load its games. */
function activateGamesRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  lib.gamesRoot = root;
  loadGamesFromDisk();
  return lib.games.length;
}

const MAX_EXTRA_PATHS = 5;

/**
 * Extra folders for a launcher game: the folders the game's files live in, when they are not the
 * launcher's folder. Whole drives are refused, because watching a drive would count everything.
 */
function sanitizeExtraPaths(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    let p = String(raw || '').trim().slice(0, 260).replace(/[\\/]+$/, '');
    if (!/^([a-zA-Z]:[\\/]|\\\\)/.test(p)) continue; // must be an absolute Windows path
    if (/^[a-zA-Z]:$/.test(p)) continue;                   // a drive root, e.g. C:
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= MAX_EXTRA_PATHS) break;
  }
  return out;
}

/** Rename a tag on every game that has it. Returns how many games changed. */
function renameTag(oldName, newName) {
  const from = String(oldName || '').trim().toLowerCase();
  const to = String(newName || '').trim().slice(0, 24);
  if (!from || !to) return 0;
  let changed = 0;
  for (const game of lib.games) {
    if (!game.tags.some((t) => t.toLowerCase() === from)) continue;
    game.tags = sanitizeTags(game.tags.map((t) => (t.toLowerCase() === from ? to : t)));
    saveGame(game);
    changed += 1;
  }
  return changed;
}

/** Remove a tag from every game. Returns how many games changed. */
function deleteTag(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return 0;
  let changed = 0;
  for (const game of lib.games) {
    if (!game.tags.some((t) => t.toLowerCase() === key)) continue;
    game.tags = game.tags.filter((t) => t.toLowerCase() !== key);
    saveGame(game);
    changed += 1;
  }
  return changed;
}

/** Move every game's "from" tag onto "to" (which may already exist). Returns games changed. */
function mergeTags(fromName, toName) {
  const from = String(fromName || '').trim().toLowerCase();
  const to = String(toName || '').trim().slice(0, 24);
  if (!from || !to || from === to.toLowerCase()) return 0;
  let changed = 0;
  for (const game of lib.games) {
    if (!game.tags.some((t) => t.toLowerCase() === from)) continue;
    const next = game.tags.map((t) => (t.toLowerCase() === from ? to : t));
    game.tags = sanitizeTags(next);
    saveGame(game);
    changed += 1;
  }
  return changed;
}

module.exports = {
  sanitizeExtraPaths, MAX_EXTRA_PATHS,
  lib, GAME_FOLDER_NAME, VALID_GENRES, VALID_THEMES, VALID_STATUSES, MAX_TAGS, MAX_CUSTOM_GENRES,
  dateKey, safeFolderName, uniqueFolderName, gameDir, byId, requireFolder,
  sanitizeHistory, sanitizeTags, sanitizeRating, sanitizeFocus, sanitizeStatus, DEFAULT_FOCUS, totalSecondsOf,
  setCustomGenres, allGenres, isValidGenre,
  renameTag, deleteTag, mergeTags,
  serialize, thumbDataUrl, saveGame, renameFolderForTitle, setImage, clearImage,
  loadGamesFromDisk, activateGamesRoot
};
