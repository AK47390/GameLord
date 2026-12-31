'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { setup } = require('./helpers');

function newGame(library, title, extra = {}) {
  const game = {
    id: `game-${Math.random().toString(36).slice(2)}`,
    folder: library.uniqueFolderName(library.safeFolderName(title)),
    title, genre: 'RPG', theme: 'neon', description: '', notes: '', rating: 0, tags: [],
    source: 'imported', favorite: false, added: Date.now(), installPath: '',
    pfp: null, background: null, thumb: null, history: {}, archivedSeconds: 0, ...extra
  };
  fs.mkdirSync(library.gameDir(game), { recursive: true });
  library.lib.games.push(game);
  library.saveGame(game);
  return game;
}

test('folder names come from the title and avoid collisions', () => {
  const { library, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  assert.strictEqual(library.safeFolderName('Moon: Odyssey?'), 'Moon Odyssey');
  assert.strictEqual(library.safeFolderName('CON'), 'CON_');
  assert.strictEqual(library.safeFolderName('  '), 'Game');
  newGame(library, 'Moon Odyssey');
  assert.strictEqual(library.uniqueFolderName('Moon Odyssey'), 'Moon Odyssey (2)');
});

test('renaming a game renames its folder', () => {
  const { library, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  const game = newGame(library, 'Old Name');
  game.title = 'New Name';
  library.renameFolderForTitle(game);
  assert.strictEqual(game.folder, 'New Name');
  assert.ok(fs.existsSync(path.join(library.lib.gamesRoot, 'New Name', 'meta.json')));
  assert.ok(!fs.existsSync(path.join(library.lib.gamesRoot, 'Old Name')));
});

test('rating, tags and notes survive a reload', () => {
  const { library, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  newGame(library, 'Tagged', { rating: 4, tags: ['Co-op', 'co-op', 'Cozy'], notes: 'Finish chapter 3' });
  library.loadGamesFromDisk();
  const [g] = library.lib.games;
  assert.strictEqual(g.rating, 4);
  assert.deepStrictEqual(g.tags, ['Co-op', 'Cozy']);
  assert.strictEqual(g.notes, 'Finish chapter 3');
  assert.strictEqual(library.sanitizeRating(9), 0);
});

test('playtime is split at midnight', () => {
  const { library, playtime, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  const game = newGame(library, 'Night Owl');
  const midnight = new Date(2026, 11, 25, 0, 0, 0).getTime();
  const added = playtime.recordSession(game, [{ start: midnight - 600000, end: midnight + 300000 }]);
  assert.strictEqual(added, 900);
  assert.strictEqual(Object.values(game.history).reduce((a, b) => a + b, 0), 900);
  assert.strictEqual(Object.keys(game.history).length, 2);
});

test('sub-second remainders carry over, so checkpoints lose no playtime', () => {
  const { library, playtime, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  const game = newGame(library, 'Carry');
  const start = new Date(2026, 11, 25, 10, 0, 0).getTime();
  const carry = { ms: 0 };
  // Ten checkpoints of 60.5 s: 605 s in total, which flooring each one would lose 5 s of.
  for (let i = 1; i <= 10; i++) playtime.recordSession(game, [{ start: start + (i - 1) * 60500, end: start + i * 60500 }], carry);
  assert.strictEqual(Object.values(game.history).reduce((a, b) => a + b, 0), 605);
  assert.strictEqual(carry.ms, 0);
});

test('scan finds game executables and skips installers', () => {
  const { scan, tmp } = setup();
  const root = path.join(tmp, 'Games');
  const dirs = ['Dark_Quest/bin', 'Dark_Quest/_CommonRedist/vcredist', 'Other/Setup', 'Loose'];
  dirs.forEach((d) => fs.mkdirSync(path.join(root, d), { recursive: true }));
  fs.writeFileSync(path.join(root, 'Dark_Quest/bin/DarkQuest.exe'), '');
  fs.writeFileSync(path.join(root, 'Dark_Quest/_CommonRedist/vcredist/vc_redist.x64.exe'), '');
  fs.writeFileSync(path.join(root, 'Other/Setup/setup.exe'), '');
  fs.writeFileSync(path.join(root, 'Loose/Other.exe'), '');
  const found = scan.scanForGames(root).map((c) => c.title).sort();
  assert.deepStrictEqual(found, ['Dark Quest', 'Loose']);
});

test('export then import copies games with new ids when they collide', () => {
  const { library, transfer, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  const original = newGame(library, 'Keep Me', { rating: 5 });
  const backupParent = path.join(tmp, 'Backups');
  fs.mkdirSync(backupParent);
  const dest = transfer.exportLibrary(backupParent);
  assert.ok(fs.existsSync(path.join(dest, 'Keep Me', 'meta.json')));

  const imported = transfer.importLibrary(dest);
  assert.strictEqual(imported, 1);
  assert.strictEqual(library.lib.games.length, 2);
  const ids = new Set(library.lib.games.map((g) => g.id));
  assert.strictEqual(ids.size, 2, 'the imported copy must get a fresh id');
  assert.ok(ids.has(original.id));
  assert.ok(fs.existsSync(path.join(library.lib.gamesRoot, 'Keep Me (2)', 'meta.json')));
});

test('importing the Game folder itself is refused', () => {
  const { library, transfer, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  assert.throws(() => transfer.importLibrary(library.lib.gamesRoot), /backup folder/);
});
