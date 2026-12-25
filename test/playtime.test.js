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

/* ---------- pure policy: heartbeat rule ---------- */

test('a non-launcher game ends once it has been quiet for the grace period, never "following"', () => {
  const base = { childAlive: false, launcher: false, seen: false, lastSeen: 100_000 };
  const r = nextState(base, 105_000, false);
  assert.equal(r.phase, 'closing');
  assert.equal(r.finish, false, 'still inside the grace period');
  assert.equal(nextState(base, 100_000 + GRACE_MS + 1000, false).finish, true);
});

test('a launcher that hands off waits for the game, up to the hand-off wait', () => {
  // The launcher was alive until 100 s, then exited.
  const s = { childAlive: false, launcher: true, seen: false, lastSeen: 100_000 };
  const waiting = nextState(s, 160_000, false);
  assert.equal(waiting.phase, 'following');
  assert.equal(waiting.finish, false);
  assert.equal(nextState(s, 100_000 + HANDOFF_WAIT_MS + 1000, false).finish, true);
  const started = nextState(s, 250_000, true);
  assert.equal(started.phase, 'running');
  assert.equal(started.seen, true);
  assert.equal(started.finish, false);
});

test('a HoYoPlay-style launcher that stays open for minutes still waits after it closes', () => {
  // Alive (updating) until 600 s, closed at 610 s. The tolerance counts from the last moment it was alive.
  const alive = nextState({ childAlive: true, launcher: true, seen: false, lastSeen: 0 }, 600_000, false);
  assert.equal(alive.phase, 'running');
  assert.equal(alive.lastSeen, 600_000);
  const closed = { childAlive: false, launcher: true, seen: false, lastSeen: alive.lastSeen };
  assert.equal(nextState(closed, 610_000, false).phase, 'following');
  assert.equal(nextState(closed, 600_000 + HANDOFF_WAIT_MS - 1000, false).finish, false);
  assert.equal(nextState(closed, 600_000 + HANDOFF_WAIT_MS + 1000, false).finish, true);
});

test('after the game was seen, a launcher game ends after the grace period, not the hand-off wait', () => {
  const s = { childAlive: false, launcher: true, seen: true, lastSeen: 200_000 };
  assert.equal(nextState(s, 200_000 + GRACE_MS - 1000, false).phase, 'closing');
  assert.equal(nextState(s, 200_000 + GRACE_MS - 1000, false).finish, false);
  assert.equal(nextState(s, 200_000 + GRACE_MS + 1000, false).finish, true);
});

test('the session stays running while the launched program is alive', () => {
  const r = nextState({ childAlive: true, launcher: false, seen: false, lastSeen: 0 }, 500_000, false);
  assert.equal(r.phase, 'running');
  assert.equal(r.finish, false);
});

test('a game process found in the folder keeps the session running', () => {
  const r = nextState({ childAlive: false, launcher: false, seen: false, lastSeen: 0 }, 500_000, true);
  assert.equal(r.phase, 'running');
  assert.equal(r.seen, true);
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
  assert.deepEqual(p, { pid: 42, name: 'Game.exe', path: 'C:\\G\\Game.exe', memMB: 3, cpuTicks: 15, created: 0 });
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
  // No launcher flag: the program exits and nothing else runs, so the session ends after the grace period.
  assert.equal(playtime.launch({ id: 'direct', installPath: exe, launcher: false }).launched, true);
  await new Promise((resolve) => {
    const wait = setInterval(() => { if (playtime.getActiveSession()?.phase === 'closing') { clearInterval(wait); resolve(); } }, 20);
  });
  fakeNow += GRACE_MS + 1000;
  playtime.pollNow();
  assert.ok(ended, 'the end is reported');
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

test('a game with a hidden path is recognised only when it is in front and started during the session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-front-'));
  const exe = path.join(dir, 'launcher.bat');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  let fakeNow = Date.now();
  const realNow = Date.now;
  Date.now = () => fakeNow;
  test.after(() => { Date.now = realNow; });

  let procs = [];
  let front = 0;
  playtime.setProcessLister((cb) => cb(null, procs, front));
  const phases = [];
  playtime.setNotifier((channel, payload) => { if (channel === 'playtime-phase') phases.push(payload.phase); });

  assert.equal(playtime.launch({ id: 'hidden', installPath: exe, launcher: true }).launched, true);
  await new Promise((resolve) => {
    const wait = setInterval(() => { if (phases.includes('following')) { clearInterval(wait); resolve(); } }, 20);
  });

  // A protected game (path hidden), started after the session, is in front: it counts.
  fakeNow += 60_000;
  procs = [{ pid: 77, name: 'Protected-Game.exe', path: '', memMB: 900, cpuTicks: 0, created: fakeNow - 5_000 }];
  front = 77;
  playtime.pollNow();
  assert.equal(playtime.getActiveSession().phase, 'running');
  assert.ok(playtime.monitorSnapshot().events.some((e) => e.text === 'Game window in front: Protected-Game.exe'));
  assert.ok(playtime.monitorSnapshot().processes.some((p) => p.pid === 77 && p.role === 'Game process (in front)'));

  // The same kind of process is in front but was started before the session: not the game.
  procs = [{ pid: 88, name: 'Elevated.exe', path: '', memMB: 50, cpuTicks: 0, created: 1 }];
  front = 88;
  playtime.pollNow();
  assert.ok(!playtime.monitorSnapshot().processes.some((p) => p.pid === 88), 'an earlier process in front is ignored');
  playtime.stopAndSave();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a visible app in front outside the game folder is never counted as the game', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-browser-'));
  const exe = path.join(dir, 'launcher.bat');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let fakeNow = Date.now();
  const realNow = Date.now;
  Date.now = () => fakeNow;
  test.after(() => { Date.now = realNow; });

  const browser = { pid: 55, name: 'browser.exe', path: 'C:\\Program Files\\Browser\\browser.exe', memMB: 300, cpuTicks: 0, created: fakeNow + 1000 };
  playtime.setProcessLister((cb) => cb(null, [browser], 55));
  let phase = null;
  playtime.setNotifier((channel, payload) => { if (channel === 'playtime-phase') phase = payload.phase; });
  assert.equal(playtime.launch({ id: 'browser-test', installPath: exe, launcher: true }).launched, true);
  await new Promise((resolve) => {
    const wait = setInterval(() => { if (phase === 'following') { clearInterval(wait); resolve(); } }, 20);
  });
  fakeNow += 30_000;
  playtime.pollNow();
  assert.equal(playtime.getActiveSession().phase, 'following', 'a browser in front does not start recording');
  playtime.stopAndSave();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------- launcher games watch the whole game folder ---------- */

async function runSessionWithFolder(launcher, procsFor) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-folder-'));
  const exe = path.join(dir, 'launcher.bat');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'Game'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Game', 'Protected-Game.exe'), '');
  let fakeNow = Date.now();
  const realNow = Date.now;
  Date.now = () => fakeNow;
  let procs = [];
  playtime.setProcessLister((cb) => cb(null, procs, 0));
  const phases = [];
  playtime.setNotifier((channel, payload) => { if (channel === 'playtime-phase') phases.push(payload.phase); });
  assert.equal(playtime.launch({ id: 'folder-' + launcher, installPath: exe, launcher }).launched, true);
  await new Promise((resolve) => {
    const wait = setInterval(() => { const x = playtime.getActiveSession(); if (!x || x.phase !== 'running') { clearInterval(wait); resolve(); } }, 20);
  });
  fakeNow += 60_000;
  procs = procsFor(dir, fakeNow);
  playtime.pollNow();
  const session = playtime.getActiveSession();
  const phase = session ? session.phase : 'ended';
  const snap = session ? playtime.monitorSnapshot() : { events: [] };
  playtime.stopAndSave();
  Date.now = realNow;
  fs.rmSync(dir, { recursive: true, force: true });
  return { phase, snap };
}

test('a launcher game counts a hidden-path program whose name is in the game folder', async () => {
  const { phase, snap } = await runSessionWithFolder(true, () => [
    { pid: 301, name: 'Protected-Game.exe', path: '', memMB: 800, cpuTicks: 0, created: 0 }
  ]);
  assert.equal(phase, 'running');
  assert.ok(snap.events.some((e) => e.text === 'Watching 1 program in 1 folder'), 'only .exe files are counted');
});

test('a program with the same name outside the game folder is not counted', async () => {
  const { phase } = await runSessionWithFolder(true, () => [
    { pid: 302, name: 'Protected-Game.exe', path: 'C:\\Elsewhere\\Protected-Game.exe', memMB: 800, cpuTicks: 0, created: 0 }
  ]);
  assert.notEqual(phase, 'running');
});

test('a game that is not a launcher game does not use the folder watch', async () => {
  const { phase } = await runSessionWithFolder(false, () => [
    { pid: 303, name: 'Protected-Game.exe', path: '', memMB: 800, cpuTicks: 0, created: 0 }
  ]);
  assert.notEqual(phase, 'running');
});

/* ---------- CPU is kept for the session, not only shown live ---------- */

test('CPU samples are kept per minute with their peak and average', () => {
  const minutes = {};
  const start = Date.UTC(2026, 11, 25, 20, 0, 0);
  playtime.addMinuteSample(minutes, start + 5_000, 40, 1000);
  playtime.addMinuteSample(minutes, start + 20_000, 380, 1200); // a spike in the same minute
  playtime.addMinuteSample(minutes, start + 65_000, 90, 1100);  // the next minute
  const list = playtime.minuteList(minutes);
  assert.equal(list.length, 2);
  assert.equal(list[0].t, start);
  assert.equal(list[0].peakCpu, 380, 'the spike is kept as the peak');
  assert.equal(list[0].avgCpu, 210, 'and the average is kept too');
  assert.equal(list[0].peakMemMB, 1200);
  assert.equal(list[1].t, start + 60_000);
  assert.equal(list[1].peakCpu, 90);
});

test('the monitor snapshot carries the live CPU samples while a game is running', async () => {
  const { phase, snap } = await runSessionWithFolder(true, (dir, now) => [
    { pid: 401, name: 'Protected-Game.exe', path: path.join(dir, 'Game', 'Protected-Game.exe'), memMB: 800, cpuTicks: 5e7, created: now - 9_000_000 }
  ]);
  assert.equal(phase, 'running');
  assert.ok(Array.isArray(snap.samples) && snap.samples.length >= 1, 'a sample is taken on each poll');
  const last = snap.samples[snap.samples.length - 1];
  assert.equal(typeof last.cpu, 'number');
  assert.equal(last.memMB, 800);
});

/* ---------- extra paths: the launcher and the game in different folders ---------- */

async function runSplitInstall(launcher, extraPaths) {
  const launcherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-launcher-'));
  const gameDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-gamefiles-'));
  const exe = path.join(launcherDir, 'Launcher.bat');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(gameDir, 'Client', 'Binaries', 'Win64'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'Client', 'Binaries', 'Win64', 'Client-Win64-Shipping.exe'), '');
  const gamePath = path.join(gameDir, 'Client', 'Binaries', 'Win64', 'Client-Win64-Shipping.exe');
  const extras = extraPaths ? [gameDir] : [];

  let fakeNow = Date.now();
  const realNow = Date.now;
  Date.now = () => fakeNow;
  let procs = [];
  playtime.setProcessLister((cb) => cb(null, procs, 0));
  const phases = [];
  playtime.setNotifier((channel, payload) => { if (channel === 'playtime-phase') phases.push(payload.phase); });
  assert.equal(playtime.launch({ id: 'split', installPath: exe, launcher, extraPaths: extras }).launched, true);
  await new Promise((resolve) => {
    const wait = setInterval(() => { const x = playtime.getActiveSession(); if (!x || x.phase !== 'running') { clearInterval(wait); resolve(); } }, 20);
  });
  fakeNow += 60_000;
  procs = [{ pid: 501, name: 'Client-Win64-Shipping.exe', path: gamePath, memMB: 2100, cpuTicks: 0, created: fakeNow - 600_000 }];
  playtime.pollNow();
  const session = playtime.getActiveSession();
  const snap = session ? playtime.monitorSnapshot() : null;
  const phase = session ? session.phase : 'ended';
  playtime.stopAndSave();
  Date.now = realNow;
  fs.rmSync(launcherDir, { recursive: true, force: true });
  fs.rmSync(gameDir, { recursive: true, force: true });
  return { phase, snap };
}

test('with an extra path, the game in another folder is counted as running', async () => {
  const { phase, snap } = await runSplitInstall(true, true);
  assert.equal(phase, 'running');
  assert.equal(snap.folders.length, 2, 'both folders are watched');
  assert.ok(snap.events.some((e) => e.text === 'Watching 1 program in 2 folders'));
});

test('without an extra path, the same game in another folder is not counted', async () => {
  const { phase } = await runSplitInstall(true, false);
  assert.notEqual(phase, 'running');
});

test('extra paths are ignored for a game that is not a launcher game', async () => {
  const { phase, snap } = await runSplitInstall(false, true);
  assert.notEqual(phase, 'running');
  assert.equal(snap, null);
});

test('extra paths are cleaned up: drive roots, duplicates and relative paths are dropped', () => {
  const { sanitizeExtraPaths } = require('../src/library.js');
  assert.deepEqual(sanitizeExtraPaths(['D:\\Games\\WW\\', 'd:\\games\\ww', 'C:\\', 'relative\\x']), ['D:\\Games\\WW']);
  assert.equal(sanitizeExtraPaths(['D:\\a', 'D:\\b', 'D:\\c', 'D:\\d', 'D:\\e', 'D:\\f']).length, 5, 'at most five');
  assert.deepEqual(sanitizeExtraPaths('not a list'), []);
});
