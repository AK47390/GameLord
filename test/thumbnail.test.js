'use strict';

// Cards get their background effect only when a thumbnail exists. Formats the system cannot
// decode (WebP, GIF, BMP) must still get one, or those games lose the effect.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// Electron's image decoder refuses every file in this stub, which is the case being tested.
const electronStub = {
  app: { getPath: () => os.tmpdir(), whenReady: () => Promise.resolve(), on() {}, quit() {}, getFileIcon: async () => null },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0 }) }) },
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle() {} }, dialog: {}, shell: {}, Menu: { setApplicationMenu() {} },
  contextBridge: { exposeInMainWorld() {} }, ipcRenderer: { invoke() {}, on() {} }
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return originalLoad.call(this, request, ...rest);
};
test.after(() => { Module._load = originalLoad; });

const library = require('../src/library.js');

test('a WebP background that the system cannot decode still gets a thumbnail', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-thumb-'));
  const src = path.join(root, 'source.webp');
  fs.writeFileSync(src, Buffer.from('RIFFxxxxWEBPVP8 fake-image-bytes'));
  library.activateGamesRoot(path.join(root, 'Game'));
  const game = {
    id: 'thumb-test', folder: 'Thumb Test', title: 'Thumb Test', genre: 'RPG', theme: 'neon',
    description: '', notes: '', rating: 0, tags: [], hidden: false, favorite: false, source: 'imported',
    added: Date.now(), installPath: '', pfp: null, background: null, thumb: null, history: {}, archivedSeconds: 0,
    bgFocus: library.DEFAULT_FOCUS, pfpFocus: library.DEFAULT_FOCUS
  };
  library.lib.games.push(game);
  fs.mkdirSync(library.gameDir(game), { recursive: true });
  library.setImage(game, 'background', src);

  assert.equal(game.thumb, 'thumb.webp');
  assert.ok(fs.existsSync(path.join(library.gameDir(game), game.thumb)), 'thumbnail file written');
  const shaped = library.serialize(game);
  assert.ok(shaped.thumbUrl && shaped.thumbUrl.startsWith('file:///'), 'renderer gets a link to the thumbnail');
  assert.ok(!('thumbDataUrl' in shaped), 'the library list stays free of base64 thumbnails');
  const data = library.thumbDataUrl(game);
  assert.ok(data && data.startsWith('data:image/webp;base64,'), 'the pixels can still be read on request');
  fs.rmSync(root, { recursive: true, force: true });
});
