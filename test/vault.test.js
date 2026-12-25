'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { setup } = require('./helpers');

test('PIN is stored hashed, verified, and rejects bad input', () => {
  const { library, tmp } = setup();
  library.lib.gamesRoot = path.join(tmp, 'Game');
  fs.mkdirSync(library.lib.gamesRoot);
  const vault = require(path.join(__dirname, '..', 'src', 'vault.js'));

  assert.strictEqual(vault.hasPin(), false);
  assert.throws(() => vault.setPin('12'), /4 to 8 digits/);
  assert.throws(() => vault.setPin('12ab'), /4 to 8 digits/);
  vault.setPin('2468');
  assert.strictEqual(vault.hasPin(), true);
  const raw = fs.readFileSync(path.join(library.lib.gamesRoot, 'vault.json'), 'utf8');
  assert.ok(!raw.includes('2468'), 'the PIN must not be stored in plain text');
  assert.strictEqual(vault.checkPin('2468'), true);
  assert.strictEqual(vault.checkPin('1111'), false);
  assert.throws(() => vault.setPin('9999'), /already exists/);
});

test('crop focus is clamped to sane values', () => {
  const { library } = setup();
  assert.deepStrictEqual(library.sanitizeFocus({ x: -20, y: 400, zoom: 9 }), { x: 0, y: 100, zoom: 3 });
  assert.deepStrictEqual(library.sanitizeFocus(null), { x: 50, y: 50, zoom: 1 });
  assert.strictEqual(library.sanitizeFocus({ x: '30', y: 70, zoom: 1.5 }).x, 30);
});
