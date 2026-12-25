'use strict';

// Launcher tracking. The Wuthering Waves case: the launcher hands off and exits, the game starts
// later, and the session must stay open until the game closes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const electronStub = {
  app: { getPath: () => os.tmpdir(), getFileIcon: async () => null, whenReady: () => Promise.resolve(), on() {}, quit() {} },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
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

const playtime = require('../src/playtime.js');
const { nextState, isUnder, cpuPercent, normalizeProcess, HANDOFF_WAIT_MS, GRACE_MS } = playtime;

/* ---------- pure policy ---------- */

test('a game that is not a launcher game is never "following", whatever the timing', () => {
  const base = { childAlive: false, launcher: false, seen: false, lastSeen: 0, exitedAt: 0 };
  for (const quick of [true, false]) {
    for (const now of [1_000, 60_000, 400_000]) {
      const r = nextState({ ...base, quick }, now, false);
      assert.notEqual(r.phase, 'following', `quick=${quick} now=${now}`);
      assert.equal(r.finish, true, 'nothing to wait for, so it ends at once');
    }
  }
  const afterGame = nextState({ ...base, seen: true, lastSeen: 0 }, 5_000, false);
  assert.equal(afterGame.phase, 'closing');
  assert.equal(afterGame.finish, false, 'short grace period while the game closes');
  assert.equal(nextState({ ...base, seen: true, lastSeen: 0 }, GRACE_MS + 1, false).finish, true);
});

test('a launcher that stayed open for minutes (HoYoPlay updating) still waits for the game', () => {
  const s = { childAlive: false, launcher: true, quick: false, seen: false, lastSeen: 0, exitedAt: 0 };
  const r = nextState(s, 10_000, false);
  assert.equal(r.phase, 'following');
  assert.equal(r.finish, false);
  assert.equal(nextState(s, 10_000 + HANDOFF_WAIT_MS + 1000, false).finish, true);
  assert.equal(nextState(s, 10_000, true).phase, 'running', 'game found: recording');
});

test('a quick launcher hand-off stays open until the game process appears', () => {
  const s = { childAlive: false, launcher: true, quick: true, seen: false, lastSeen: 0, exitedAt: 0 };
  const waiting = nextState(s, 60_000, false);
  assert.equal(waiting.phase, 'following');
  assert.equal(waiting.finish, false);
  const started = nextState(s, 150_000, true); // game starts 150 s after the launcher exited
  assert.equal(started.phase, 'running');
  assert.equal(started.seen, true);
  assert.equal(started.finish, false);
});

test('the session ends only after the game has been gone for the grace period', () => {
  const s = { childAlive: false, quick: true, seen: true, lastSeen: 200_000, exitedAt: 0 };
  assert.equal(nextState(s, 200_000 + GRACE_MS - 1000, false).finish, false);
  assert.equal(nextState(s, 200_000 + GRACE_MS + 1000, false).finish, true);
});

test('a launcher that never leads to a game ends after the hand-off wait', () => {
  const s = { childAlive: false, launcher: true, quick: true, seen: false, lastSeen: 0, exitedAt: 0 };
  assert.equal(nextState(s, HANDOFF_WAIT_MS - 1000, false).finish, false);
  assert.equal(nextState(s, HANDOFF_WAIT_MS + 1000, false).finish, true);
});

test('a long run that exits with no game process ends at once', () => {
  const s = { childAlive: false, quick: false, seen: false, lastSeen: 0, exitedAt: 0 };
  assert.equal(nextState(s, 1000, false).finish, true);
});

test('the session stays running while the launched program is alive', () => {
  const s = { childAlive: true, quick: false, seen: false, lastSeen: 0, exitedAt: 0 };
  const r = nextState(s, 500_000, false);
  assert.equal(r.phase, 'running');
  assert.equal(r.finish, false);
});

test('a game is recognised only from the game folder', () => {
  assert.equal(isUnder('C:\\Games\\WutheringWaves\\Client-Win64-Shipping.exe', 'C:\\Games\\WutheringWaves'), true);
  assert.equal(isUnder('C:\\Games\\WutheringWavesOld\\x.exe', 'C:\\Games\\WutheringWaves'), false);
  assert.equal(isUnder('c:\\games\\wutheringwaves\\x.exe', 'C:\\Games\\WutheringWaves\\'), true);
  assert.equal(isUnder('', 'C:\\Games'), false);
});

test('cpu share is computed from two samples', () => {
  // 5 s of CPU time (in 100 ns units) over a 5 s interval is 100 % of one core.
  assert.equal(cpuPercent(0, 5 * 1e7, 5000), 100);
  assert.equal(cpuPercent(undefined, 5 * 1e7, 5000), 0);
  assert.equal(cpuPercent(0, 0, 0), 0);
});

test('process rows from Windows are normalised', () => {
  const p = normalizeProcess({ ProcessId: 42, Name: 'Game.exe', ExecutablePath: 'C:\\G\\Game.exe', WorkingSetSize: 1048576 * 3, KernelModeTime: 10, UserModeTime: 5 });
  assert.deepEqual(p, { pid: 42, name: 'Game.exe', path: 'C:\\G\\Game.exe', memMB: 3, cpuTicks: 15 });
  assert.equal(normalizeProcess({}), null);
});

/* ---------- end to end, with a fake process list and a fake clock ---------- */

test('a game that is not marked as a launcher game ends when it exits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-direct-'));
  const exe = path.join(dir, 'game.bat');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let fakeNow = Date.now();
  const realNow = Date.now;
  Date.now = () => fakeNow;
  playtime.setProcessLister((cb) => cb(null, []));
  let ended = null;
  playtime.setNotifier((channel, payload) => { if (channel === 'playtime-updated') ended = payload; });
  // No launcher flag: the program exits quickly and nothing else is running, so the session must end now.
  assert.equal(playtime.launch({ id: 'direct', installPath: exe, launcher: false }).launched, true);
  await new Promise((resolve) => {
    const wait = setInterval(() => { if (ended) { clearInterval(wait); resolve(); } }, 20);
  });
  Date.now = realNow;
  assert.equal(playtime.getActiveSession(), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('launcher, then game, then close: the session follows all three', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-launch-'));
  const exe = path.join(dir, 'launcher.bat');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  let fakeNow = Date.now();
  const realNow = Date.now;
  Date.now = () => fakeNow;
  test.after(() => { Date.now = realNow; });

  let procs = [];
  playtime.setProcessLister((cb) => cb(null, procs));

  const phases = [];
  let ended = null;
  playtime.setNotifier((channel, payload) => {
    if (channel === 'playtime-phase') phases.push(payload.phase);
    if (channel === 'playtime-updated') ended = payload;
  });

  const game = { id: 'wuwa', installPath: exe, launcher: true };
  assert.equal(playtime.launch(game).launched, true);

  // The launcher exits almost at once. The session must still be open.
  await new Promise((resolve) => {
    const wait = setInterval(() => {
      if (phases.includes('following')) { clearInterval(wait); resolve(); }
    }, 20);
  });
  assert.ok(playtime.getActiveSession(), 'session stays open after the launcher exits');
  assert.equal(playtime.getActiveSession().phase, 'following');

  // Two minutes later the game starts, in its own folder.
  fakeNow += 120_000;
  const gamePath = path.join(dir, 'Client', 'Client-Win64-Shipping.exe');
  procs = [{ pid: 9001, name: 'Client-Win64-Shipping.exe', path: gamePath, memMB: 2048, cpuTicks: 0 }];
  playtime.pollNow();
  assert.equal(playtime.getActiveSession().phase, 'running');
  assert.ok(playtime.monitorSnapshot().events.some((e) => e.text.startsWith('Game process found')));

  // The game keeps running for a while. Still open.
  fakeNow += 30_000;
  playtime.pollNow();
  assert.equal(playtime.getActiveSession().phase, 'running');

  // The game closes. Still open for the grace period, then ends.
  procs = [];
  playtime.pollNow();
  assert.equal(playtime.getActiveSession().phase, 'closing');
  fakeNow += GRACE_MS + 5000;
  playtime.pollNow();
  assert.equal(playtime.getActiveSession(), null, 'session ends after the game closes');
  assert.ok(ended, 'the end is reported');
  // The time counted runs from the start until the game closed, not the whole grace period.
  assert.ok(ended.seconds >= 150 && ended.seconds < 170, `counted ${ended.seconds}s`);
  // Phases in order: following (launcher gone), running (game found), following (game closed).
  assert.deepEqual(phases.filter((p, i) => i === 0 || p !== phases[i - 1]), ['following', 'running', 'closing']);
  fs.rmSync(dir, { recursive: true, force: true });
});
