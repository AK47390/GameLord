'use strict';

// Launcher games watch every .exe in the game folder. This checks the folder listing itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listFolderExecutables } = require('../src/scan.js');

test('every .exe in the folder tree is listed, helper names included, installers skipped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-watch-'));
  const touch = (rel) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), ''); };
  touch('Game.exe');
  touch('Game/bin/Game-Win64-Shipping.exe');
  touch('Game/bin/CrashReporter.exe');          // helper name: still listed
  touch('Game/readme.txt');                      // not an exe
  touch('Game/redist/vc_redist.x64.exe');        // inside a skipped folder
  const names = listFolderExecutables(root);
  assert.ok(names.includes('game.exe'));
  assert.ok(names.includes('game-win64-shipping.exe'));
  assert.ok(names.includes('crashreporter.exe'));
  assert.ok(!names.includes('vc_redist.x64.exe'), 'redistributable folders are skipped');
  assert.ok(!names.includes('readme.txt'));
  fs.rmSync(root, { recursive: true, force: true });
});
