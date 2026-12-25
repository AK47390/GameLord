'use strict';

// PIN protection for the Vault and for hidden playtime.
// The PIN is stored as a salted scrypt hash in <Game folder>/vault.json, so it
// survives reinstalls together with the library. Failed attempts are rate-limited.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { lib } = require('./library');

const PIN_PATTERN = /^\d{4,8}$/;
const MAX_FAILURES = 5;
const LOCK_MS = 30 * 1000;

let failures = 0;
let lockedUntil = 0;

const vaultFile = () => path.join(lib.gamesRoot, 'vault.json');

function readVault() {
  if (!lib.gamesRoot) return null;
  try {
    return JSON.parse(fs.readFileSync(vaultFile(), 'utf8'));
  } catch {
    return null;
  }
}

function derive(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString('hex');
}

function hasPin() {
  const data = readVault();
  return Boolean(data && data.salt && data.hash);
}

function setPin(pin) {
  if (!lib.gamesRoot) throw new Error('Choose the Game folder first.');
  const value = String(pin || '');
  if (!PIN_PATTERN.test(value)) throw new Error('Use a PIN of 4 to 8 digits.');
  if (hasPin()) throw new Error('A PIN already exists.');
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(vaultFile(), JSON.stringify({ version: 1, salt, hash: derive(value, salt) }, null, 2), 'utf8');
  failures = 0;
  return true;
}

function checkPin(pin) {
  if (Date.now() < lockedUntil) {
    const seconds = Math.ceil((lockedUntil - Date.now()) / 1000);
    throw new Error(`Too many attempts. Try again in ${seconds} seconds.`);
  }
  const data = readVault();
  if (!data || !data.salt) return false;
  const a = Buffer.from(derive(String(pin || ''), data.salt), 'hex');
  const b = Buffer.from(String(data.hash), 'hex');
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (ok) {
    failures = 0;
    return true;
  }
  failures += 1;
  if (failures >= MAX_FAILURES) {
    lockedUntil = Date.now() + LOCK_MS;
    failures = 0;
  }
  return false;
}

module.exports = { hasPin, setPin, checkPin };
