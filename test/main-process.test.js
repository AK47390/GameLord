'use strict';

// Loads the main-process code with a stub for Electron, so a broken require, a missing
// name, or an IPC channel the preload uses but main never registers fails the test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..');
const handlers = new Map();
const electronStub = {
  app: {
    getPath: () => os.tmpdir(),
    getFileIcon: async () => ({ isEmpty: () => true }),
    whenReady: () => Promise.resolve(),
    on() {},
    quit() {}
  },
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  dialog: {},
  shell: {},
  Menu: { setApplicationMenu() {} },
  BrowserWindow: { fromWebContents: () => null },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  contextBridge: { exposeInMainWorld() {} },
  ipcRenderer: { invoke() {}, on() {} }
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return originalLoad.call(this, request, ...rest);
};

test.after(() => { Module._load = originalLoad; });

test('every main-process module loads and exposes its functions', () => {
  const ipc = require(path.join(root, 'src', 'ipc.js'));
  assert.equal(typeof ipc.registerIpc, 'function');
  for (const name of ['library', 'playtime', 'vault', 'window', 'scan', 'transfer', 'config']) {
    assert.doesNotThrow(() => require(path.join(root, 'src', `${name}.js`)), name);
  }
});

test('the preload only calls IPC channels that main registers', () => {
  const { registerIpc } = require(path.join(root, 'src', 'ipc.js'));
  registerIpc();
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const invoked = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]);
  assert.ok(invoked.length > 20, 'preload should expose many channels');
  const missing = invoked.filter((channel) => !handlers.has(channel));
  assert.deepEqual(missing, []);
});

test('the preload listens only for events that main sends', () => {
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const listened = [...preload.matchAll(/on\('([^']+)'\)/g)].map((m) => m[1]);
  const sources = ['src/window.js', 'src/playtime.js']
    .map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  for (const channel of listened) {
    assert.ok(sources.includes(`'${channel}'`), `no sender for ${channel}`);
  }
});
