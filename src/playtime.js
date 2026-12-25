'use strict';

// Launching games, following launchers, and recording how long they run.
//
// How a session is tracked:
//  - The program the user started is the "launched program" (for a launcher this is the launcher).
//  - While the session is open, Windows is polled every few seconds for processes that run from
//    the game's folder (the folder that holds the chosen executable). Those are the game.
//  - A launcher game (marked in the editor) may close before the game starts, and some launchers
//    (HoYoPlay, for example) stay open for minutes first. For those games the session stays open
//    ("Following launcher") until a game process appears. It ends once the game has been gone for
//    a while, or if no game appears within the hand-off wait.
//  - Only time while something is running is recorded.

const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { dateKey, saveGame, byId } = require('./library');

const CHECKPOINT_MS = 60 * 1000;      // save progress this often while a game runs
const POLL_MS = 5 * 1000;             // how often Windows is asked for the process list
const QUICK_EXIT_MS = 60 * 1000;      // an exit sooner than this may be a launcher handing off
const HANDOFF_WAIT_MS = 3 * 60 * 1000; // after a hand-off, how long to wait for the game to appear
const GRACE_MS = 20 * 1000;           // the game must be gone this long before the session ends
const MAX_EVENTS = 60;
const MAX_PROCESSES = 30;

let activeLaunch = null;
let notify = () => {};
let lister = listWindowsProcesses;

function setNotifier(fn) { notify = fn; }
/** Replaces the process listing. Used by the tests. */
function setProcessLister(fn) { lister = fn; }

/* ---------- process listing (Windows) ---------- */

function normalizeProcess(row) {
  if (!row || !Number.isFinite(Number(row.ProcessId))) return null;
  return {
    pid: Number(row.ProcessId),
    name: String(row.Name || ''),
    path: String(row.ExecutablePath || ''),
    memMB: Math.round(((Number(row.WorkingSetSize) || 0) / 1048576) * 10) / 10,
    cpuTicks: (Number(row.KernelModeTime) || 0) + (Number(row.UserModeTime) || 0) // 100 ns units
  };
}

/** Calls back with every process: { pid, name, path, memMB, cpuTicks }. */
function listWindowsProcesses(callback) {
  if (process.platform !== 'win32') return callback(new Error('Process listing needs Windows.'), []);
  const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress';
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 15000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) return callback(err, []);
      let rows;
      try {
        rows = JSON.parse(String(stdout).trim() || '[]');
      } catch {
        return callback(new Error('Could not read the process list.'), []);
      }
      if (!Array.isArray(rows)) rows = [rows];
      callback(null, rows.map(normalizeProcess).filter(Boolean));
    });
}

/* ---------- pure helpers (tested) ---------- */

/** True when a file path is inside the folder `dir` (Windows paths, case-insensitive). */
function isUnder(filePath, dir) {
  if (!filePath || !dir) return false;
  const file = filePath.toLowerCase();
  const folder = dir.toLowerCase().replace(/[\\/]+$/, '');
  return file.startsWith(`${folder}\\`) || file.startsWith(`${folder}/`);
}

/** CPU share of one process between two samples, in percent of one core. */
function cpuPercent(prevTicks, nowTicks, ms) {
  if (prevTicks === undefined || prevTicks === null || ms <= 0) return 0;
  const seconds = Math.max(0, nowTicks - prevTicks) / 1e7;
  return Math.round((seconds / (ms / 1000)) * 1000) / 10;
}

/**
 * Decides the session state after one poll. Pure, so the launcher cases can be tested.
 * s: { childAlive, launcher, quick, seen, lastSeen, exitedAt }
 *   launcher  the user marked this game as starting through a launcher
 *   quick     the launched program exited within QUICK_EXIT_MS of starting (a hand-off is likely)
 *   seen      a game process has been found at some point in this session
 * Phases:
 *   running    the launched program or a game process is alive
 *   following  launcher games only: the launcher handed off and no game process has appeared yet
 *   closing    nothing from the game folder is running any more; the session is about to end
 * Returns { phase, seen, lastSeen, finish }.
 */
function nextState(s, now, gameRunning) {
  if (s.childAlive) {
    return { phase: 'running', seen: s.seen || gameRunning, lastSeen: gameRunning ? now : s.lastSeen, finish: false };
  }
  if (gameRunning) {
    return { phase: 'running', seen: true, lastSeen: now, finish: false };
  }
  if (!s.seen) {
    // The program has gone and no game process is running yet.
    if (!s.launcher) {
      // Not a launcher game, so there is nothing to wait for.
      return { phase: 'closing', seen: false, lastSeen: s.lastSeen, finish: true };
    }
    // A launcher game: it may close at any time after handing off (launchers such as HoYoPlay can
    // stay open for minutes while they update, then close as they start the game). So wait, however long it was open.
    const waited = now - s.exitedAt;
    return { phase: 'following', seen: false, lastSeen: s.lastSeen, finish: waited > HANDOFF_WAIT_MS };
  }
  // The game was running and is now gone. Give it a short grace period before ending.
  return { phase: 'closing', seen: true, lastSeen: s.lastSeen, finish: now - s.lastSeen > GRACE_MS };
}

/** Add time segments to a game's daily history, splitting sessions at midnight. */
function recordSession(game, segments) {
  let added = 0;
  for (const seg of segments) {
    if (!seg || !Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end < seg.start) continue;
    let cursor = seg.start;
    while (cursor < seg.end) {
      const d = new Date(cursor);
      const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      const end = Math.min(seg.end, nextMidnight);
      const secs = Math.floor((end - cursor) / 1000);
      if (secs > 0) {
        const key = dateKey(d);
        game.history[key] = (game.history[key] || 0) + secs;
        added += secs;
      }
      cursor = end;
    }
  }
  if (added > 0) saveGame(game);
  return added;
}

/* ---------- session state ---------- */

function getActiveSession() {
  if (!activeLaunch) return null;
  return {
    gameId: activeLaunch.id,
    startedAt: activeLaunch.start,
    phase: activeLaunch.phase,
    exeName: activeLaunch.exeName,
    checkpoints: activeLaunch.checkpoints.slice()
  };
}

function addEvent(text) {
  if (!activeLaunch) return;
  activeLaunch.events.push({ at: Date.now(), text });
  if (activeLaunch.events.length > MAX_EVENTS) activeLaunch.events.shift();
}

function setPhase(launch, phase) {
  if (launch.phase === phase) return;
  launch.phase = phase;
  const text = {
    running: 'Recording: game process running',
    following: 'Following the launcher: waiting for the game process',
    closing: 'Nothing from the game folder is running: finishing the session'
  };
  addEvent(text[phase] || phase);
  notify('playtime-phase', { gameId: launch.id, phase, exeName: launch.exeName });
}

/** What the monitor window shows. Every value comes from the process list or the session. */
function monitorSnapshot() {
  if (!activeLaunch) return null;
  const l = activeLaunch;
  const game = byId(l.id);
  const now = Date.now();
  return {
    gameId: l.id,
    title: game ? game.title : '',
    phase: l.phase,
    exeName: l.exeName || '',
    folder: l.dir,
    startedAt: l.start,
    elapsedSeconds: Math.floor((now - l.start) / 1000),
    launchedAlive: l.childAlive,
    launcher: l.launcher,
    lastPoll: l.lastPoll,
    pollEverySeconds: POLL_MS / 1000,
    checkpoints: l.checkpoints.slice(-20),
    processes: l.processes,
    events: l.events.slice().reverse()
  };
}

/* ---------- checkpoints and ending ---------- */

/** Save time up to the last moment something was running. */
function checkpoint() {
  if (!activeLaunch) return;
  const now = Date.now();
  if (activeLaunch.childAlive) activeLaunch.lastActive = now;
  const end = Math.min(now, activeLaunch.lastActive);
  if (end <= activeLaunch.savedUntil) return;
  const game = byId(activeLaunch.id);
  if (game) recordSession(game, [{ start: activeLaunch.savedUntil, end }]);
  activeLaunch.checkpoints.push(end);
  activeLaunch.savedUntil = end;
}

function finish(reason) {
  if (!activeLaunch) return;
  const l = activeLaunch;
  clearInterval(l.timer);
  clearInterval(l.poll);
  checkpoint();
  const seconds = Math.max(0, Math.round((l.savedUntil - l.start) / 1000));
  addEvent(`Session ended: ${reason}`);
  activeLaunch = null;
  notify('playtime-updated', { gameId: l.id, seconds });
}

/* ---------- polling ---------- */

function tick() {
  const launch = activeLaunch;
  if (!launch || launch.polling) return;
  launch.polling = true;
  lister((err, procs) => {
    launch.polling = false;
    if (activeLaunch !== launch) return;
    const now = Date.now();
    if (err && !launch.listingFailed) {
      launch.listingFailed = true;
      addEvent(`Could not read the process list: ${err.message}`);
    }
    const exeLower = (launch.exeName || '').toLowerCase();
    const under = (err ? [] : procs).filter((p) => isUnder(p.path, launch.dir));
    const gameProcs = under.filter((p) => p.name.toLowerCase() !== exeLower);
    const gameRunning = gameProcs.length > 0;

    const prev = launch.prevTicks || new Map();
    const elapsed = now - (launch.prevAt || now);
    launch.processes = under
      .map((p) => ({
        pid: p.pid,
        name: p.name,
        path: p.path,
        memMB: p.memMB,
        cpuPct: cpuPercent(prev.get(p.pid), p.cpuTicks, elapsed),
        role: p.name.toLowerCase() === exeLower ? 'Launched program' : 'Game process'
      }))
      .sort((a, b) => b.memMB - a.memMB)
      .slice(0, MAX_PROCESSES);
    launch.prevTicks = new Map(under.map((p) => [p.pid, p.cpuTicks]));
    launch.prevAt = now;
    launch.lastPoll = now;

    if (gameRunning && !launch.seen) {
      addEvent(`Game process found: ${[...new Set(gameProcs.map((p) => p.name))].join(', ')}`);
    }
    const r = nextState({
      childAlive: launch.childAlive, launcher: launch.launcher, quick: launch.quick, seen: launch.seen,
      lastSeen: launch.lastSeen, exitedAt: launch.exitedAt
    }, now, gameRunning);
    launch.seen = r.seen;
    launch.lastSeen = r.lastSeen;
    if (launch.childAlive || gameRunning) launch.lastActive = now;
    setPhase(launch, r.phase);
    if (r.finish) return finish(launch.seen ? 'the game closed' : 'no game started after the program closed');
    notify('playtime-monitor', monitorSnapshot());
  });
}

/* ---------- launching ---------- */

function launch(game) {
  if (!game || !game.installPath || !fs.existsSync(game.installPath)) {
    return { launched: false, error: 'No launchable executable for this game.' };
  }
  if (activeLaunch) return { launched: false, error: 'A game is already running.' };

  const isScript = /\.(bat|cmd)$/i.test(game.installPath);
  let child;
  try {
    child = spawn(game.installPath, [], { stdio: 'ignore', shell: isScript, windowsHide: false });
  } catch (err) {
    return { launched: false, error: String(err && err.message ? err.message : err) };
  }

  const now = Date.now();
  const l = {
    id: game.id,
    start: now,
    savedUntil: now,
    lastActive: now,
    dir: path.dirname(game.installPath),
    exeName: isScript ? null : path.basename(game.installPath),
    launcher: Boolean(game.launcher),
    childAlive: true,
    exitedAt: 0,
    quick: false,
    seen: false,
    lastSeen: 0,
    phase: 'running',
    checkpoints: [],
    events: [],
    processes: [],
    lastPoll: null,
    prevTicks: null,
    prevAt: 0,
    polling: false,
    listingFailed: false,
    timer: null,
    poll: null
  };
  activeLaunch = l;
  addEvent(`Started ${l.exeName || game.installPath}`);
  l.timer = setInterval(() => {
    checkpoint();
    notify('playtime-saved', game.id);
  }, CHECKPOINT_MS);
  l.poll = setInterval(tick, POLL_MS);

  child.on('exit', () => {
    if (activeLaunch !== l) return;
    l.childAlive = false;
    l.exitedAt = Date.now();
    l.lastActive = l.exitedAt;
    // Only a game marked as a launcher game may hand off. Any other program that exits is simply finished.
    l.quick = l.launcher && l.exitedAt - l.start < QUICK_EXIT_MS; // kept for the event log only
    addEvent(`${l.exeName || 'The program'} exited after ${Math.round((l.exitedAt - l.start) / 1000)}s`
      + (l.launcher ? ' (launcher game: waiting for the game)' : ''));
    tick();
  });
  child.on('error', (err) => {
    if (activeLaunch !== l) return;
    addEvent(`Could not run it: ${err.message}`);
    finish('the program could not run');
  });

  notify('playtime-started', { gameId: game.id });
  tick();
  return { launched: true };
}

/** Called when the app is closing so the running session is saved. */
function stopAndSave() {
  if (activeLaunch) finish('the app was closed');
}

module.exports = {
  setNotifier, setProcessLister, getActiveSession, monitorSnapshot,
  recordSession, launch, stopAndSave,
  // exported for tests
  isUnder, cpuPercent, nextState, normalizeProcess, pollNow: tick,
  QUICK_EXIT_MS, HANDOFF_WAIT_MS, GRACE_MS
};
