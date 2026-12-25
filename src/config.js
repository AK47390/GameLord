'use strict';

// Small pointer file in the per-user app data folder. It remembers which
// "Game" folder to use, so the app reopens it automatically after a restart.
const path = require('path');
const fs = require('fs');
const { app } = require('electron');

const configFile = () => path.join(app.getPath('userData'), 'config.json');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeConfig(value) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(value, null, 2), 'utf8');
}

module.exports = { readConfig, writeConfig };
