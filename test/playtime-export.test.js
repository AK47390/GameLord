'use strict';

// Playtime export: the same days the app shows, as CSV rows and as one JSON object per game.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { setup } = require('./helpers');

const GAME = (over = {}) => ({
  id: 'g1', folder: 'Alpha', title: 'Alpha', genre: 'RPG', theme: 'neon',
  description: '', notes: '', rating: 0, tags: ['indie'], status: 'playing',
  hidden: false, favorite: false, source: 'imported', added: Date.UTC(2026, 0, 5),
  installPath: '', pfp: null, background: null, thumb: null, history: {}, archivedSeconds: 0,
  ...over
});

test('JSON export lists every played day and leaves hidden games out unless asked', () => {
  const { tmp, library, transfer } = setup();
  library.activateGamesRoot(path.join(tmp, 'Game'));
  library.lib.games = [
    GAME(),
    GAME({ id: 'g2', folder: 'Beta', title: 'Beta', genre: 'Action', source: 'built-in',
      history: { '2026-12-31': 600, '2026-12-30': 0 } }),
    GAME({ id: 'g3', folder: 'Secret', title: 'Secret', hidden: true, history: { '2026-12-31': 900 } })
  ];

  const out = JSON.parse(transfer.exportStatsJson(false));
  assert.equal(out.app, 'Game Lord');
  assert.ok(out.exportedAt);
  assert.deepEqual(out.games.map((g) => g.title), ['Alpha', 'Beta']);
  assert.equal(out.games[0].status, 'playing');
  assert.equal(out.games[0].tags[0], 'indie');
  assert.equal(out.games[0].totalSeconds, 0);
  // A day with a stored zero is not a played day.
  assert.deepEqual(out.games[1].history, { '2026-12-31': 600 });
  assert.equal(out.games[1].totalSeconds, 600);

  const all = JSON.parse(transfer.exportStatsJson(true));
  assert.equal(all.games.length, 3);
  assert.equal(all.games.find((g) => g.title === 'Secret').history['2026-12-31'], 900);
});

test('JSON export needs a Game folder', () => {
  const { transfer } = setup();
  assert.throws(() => transfer.exportStatsJson(false), /Game folder/);
});