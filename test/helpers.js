'use strict';

// Loads the app modules with a fake "electron" module so they run under plain Node.
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gamelord-test-'));
  const fakeElectron = {
    app: { getPath: () => path.join(tmp, 'userData'), getFileIcon: async () => ({ isEmpty: () => true }) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
    ipcMain: { handle() {} },
    dialog: {},
    shell: {},
    Menu: { setApplicationMenu() {} },
    spawn: null
  };
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.call(this, request, ...rest);
  };
  const root = path.join(__dirname, '..', 'src');
  for (const key of Object.keys(require.cache)) if (key.startsWith(root)) delete require.cache[key];
  const library = require(path.join(root, 'library.js'));
  const transfer = require(path.join(root, 'transfer.js'));
  const scan = require(path.join(root, 'scan.js'));
  const playtime = require(path.join(root, 'playtime.js'));
  Module._load = originalLoad;
  return { tmp, library, transfer, scan, playtime };
}

module.exports = { setup };
