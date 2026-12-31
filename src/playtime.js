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
//  - For a launcher game, every .exe in the game folder is read once at launch and watched for the
//    whole session, so a game whose path is hidden is still found by its file name.
//  - Only time while something is running is recorded.

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { dateKey, saveGame, byId } = require('./library');
const { listFolderExecutables } = require('./scan');

const CHECKPOINT_MS = 60 * 1000;      // save progress this often while a game runs
const POLL_MS = 5 * 1000;             // how often Windows is asked for the process list
const QUICK_EXIT_MS = 60 * 1000;      // an exit sooner than this may be a launcher handing off
const HANDOFF_WAIT_MS = 3 * 60 * 1000; // after a hand-off, how long to wait for the game to appear
const GRACE_MS = 20 * 1000;           // the game must be gone this long before the session ends
const MAX_EVENTS = 60;
const MAX_SAMPLES = 120;       // live CPU samples kept for the monitor graph (about ten minutes)
const MAX_SESSION_LOG = 40;    // sessions kept per game, with their per-minute CPU and memory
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
    cpuTicks: (Number(row.KernelModeTime) || 0) + (Number(row.UserModeTime) || 0), // 100 ns units
    created: row.Created ? Date.parse(row.Created) || 0 : 0
  };
}

/**
 * One long-lived PowerShell process answers "poll" requests on stdin, so polling does not pay the
 * cost of starting PowerShell and loading .NET every few seconds. The worker runs the same query
 * the old one-shot call did and writes one JSON line per request.
 */
const PS_POLL_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  'try {',
  "  if (-not ('GameLord.Win32' -as [type])) { Add-Type -Namespace GameLord -Name Win32 -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);' }",
  '} catch {}',
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($null -eq $line) { break }',
  "  if ($line.Trim() -ne 'poll') { continue }",
  '  $fg = 0',
  '  try {',
  '    $h = [GameLord.Win32]::GetForegroundWindow()',
  '    [uint32]$p = 0',
  '    [void][GameLord.Win32]::GetWindowThreadProcessId($h, [ref]$p)',
  '    $fg = [int]$p',
  '  } catch { $fg = 0 }',
  "  $procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,WorkingSetSize,KernelModeTime,UserModeTime,@{N='Created';E={ if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null } }})",
  "  $out = [pscustomobject]@{ Foreground = $fg; Processes = $procs } | ConvertTo-Json -Compress -Depth 4",
  '  [Console]::Out.WriteLine($out)',
  '  [Console]::Out.Flush()',
  '}'
].join('\n');

const POLL_TIMEOUT_MS = 20000;
let psWorker = null; // { proc, buffer, pending, timer, dead }

function startProcessWorker() {
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_POLL_SCRIPT],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const worker = { proc, buffer: '', pending: null, timer: null, dead: false };
  const fail = () => {
    worker.dead = true;
    clearTimeout(worker.timer);
    worker.timer = null;
    const pending = worker.pending;
    worker.pending = null;
    if (pending) pending(null);
  };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    worker.buffer += chunk;
    let cut;
    while ((cut = worker.buffer.indexOf('\n')) >= 0) {
      const line = worker.buffer.slice(0, cut).trim();
      worker.buffer = worker.buffer.slice(cut + 1);
      if (!line) continue;
      clearTimeout(worker.timer);
      worker.timer = null;
      const pending = worker.pending;
      worker.pending = null;
      if (pending) pending(line);
    }
  });
  proc.on('error', fail);
  proc.on('exit', fail);
  proc.stdin.on('error', () => {});
  return worker;
}

/** Stops the watcher process. Called when the app quits, so no PowerShell is left behind. */
function stopProcessWatcher() {
  if (!psWorker) return;
  const worker = psWorker;
  psWorker = null;
  worker.dead = true;
  clearTimeout(worker.timer);
  try { worker.proc.stdin.end(); } catch { /* already gone */ }
  try { worker.proc.kill(); } catch { /* already gone */ }
}

/**
 * Calls back with every process { pid, name, path, memMB, cpuTicks, created } and the pid of the
 * foreground (in front) window's process, or 0 when that cannot be read.
 */
function listWindowsProcesses(callback) {
  if (process.platform !== 'win32') return callback(new Error('Process listing needs Windows.'), [], 0);
  if (!psWorker || psWorker.dead) {
    try { psWorker = startProcessWorker(); } catch {
      return callback(new Error('Could not start the process watcher.'), [], 0);
    }
  }
  const worker = psWorker;
  const finish = (line) => {
    if (!line) return callback(new Error('The process watcher stopped. It will restart on the next poll.'), [], 0);
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      return callback(new Error('Could not read the process list.'), [], 0);
    }
    if (Array.isArray(data)) data = { Processes: data, Foreground: 0 };
    const rows = Array.isArray(data.Processes) ? data.Processes : (data.Processes ? [data.Processes] : []);
    callback(null, rows.map(normalizeProcess).filter(Boolean), Number(data.Foreground) || 0);
  };
  worker.pending = finish;
  worker.timer = setTimeout(() => {
    if (worker.pending !== finish) return;
    worker.dead = true;
    worker.pending = null;
    try { worker.proc.kill(); } catch { /* already gone */ }
    callback(new Error('The process watcher did not answer. It will restart on the next poll.'), [], 0);
  }, POLL_TIMEOUT_MS);
  try {
    worker.proc.stdin.write('poll\n');
  } catch {
    clearTimeout(worker.timer);
    worker.timer = null;
    worker.pending = null;
    worker.dead = true;
    callback(new Error('Could not ask for the process list.'), [], 0);
  }
}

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
 * Decides the session state after one poll. Pure, so the rules can be tested.
 * Heartbeat rule: the session is alive while the launched program or a game process is alive.
 * It ends once it has been quiet for longer than its tolerance, counted from the last moment it was alive.
 *   launcher game, no game seen yet: tolerance HANDOFF_WAIT_MS (the game may start late)
 *   everything else:                 tolerance GRACE_MS
 * s: { childAlive, launcher, seen, lastSeen }
 * Phases:
 *   running    the launched program or a game process is alive
 *   following  launcher game: the launcher is gone, no game yet, still within the hand-off wait
 *   closing    nothing is alive, the session is inside its tolerance and about to end
 * Returns { phase, seen, lastSeen, finish }.
 */
function nextState(s, now, gameRunning) {
  const alive = Boolean(s.childAlive || gameRunning);
  const seen = Boolean(s.seen || gameRunning);
  if (alive) return { phase: 'running', seen, lastSeen: now, finish: false };
  const waitingForHandOff = Boolean(s.launcher) && !seen;
  const tolerance = waitingForHandOff ? HANDOFF_WAIT_MS : GRACE_MS;
  return {
    phase: waitingForHandOff ? 'following' : 'closing',
    seen,
    lastSeen: s.lastSeen,
    finish: now - s.lastSeen > tolerance
  };
}

/**
 * Add time segments to a game's daily history, splitting sessions at midnight.
 * History is kept in whole seconds, so the part of a second that does not fit is carried over to the
 * next segment (`carry.ms`): without it, every checkpoint would lose up to a second.
 */
function recordSession(game, segments, carry = { ms: 0 }) {
  let added = 0;
  for (const seg of segments) {
    if (!seg || !Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end < seg.start) continue;
    let cursor = seg.start;
    while (cursor < seg.end) {
      const d = new Date(cursor);
      const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      const end = Math.min(seg.end, nextMidnight);
      const ms = (end - cursor) + carry.ms;
      const secs = Math.floor(ms / 1000);
      carry.ms = ms - secs * 1000;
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

/**
 * Adds one CPU/memory sample to the minute it falls in. `minutes` is keyed by the minute's start time.
 * Only the peak, the sum (for the average), and the count are kept, so a long session stays small.
 */
function addMinuteSample(minutes, at, cpu, memMB) {
  const key = Math.floor(at / 60000) * 60000;
  const m = minutes[key] || (minutes[key] = { t: key, peakCpu: 0, sumCpu: 0, n: 0, peakMemMB: 0 });
  m.peakCpu = Math.max(m.peakCpu, cpu);
  m.sumCpu += cpu;
  m.n += 1;
  m.peakMemMB = Math.max(m.peakMemMB, memMB);
  return m;
}

/** The stored form of the per-minute samples, in time order. */
function minuteList(minutes) {
  const round = (v) => Math.round(v * 10) / 10;
  return Object.values(minutes)
    .sort((a, b) => a.t - b.t)
    .map((m) => ({ t: m.t, peakCpu: round(m.peakCpu), avgCpu: round(m.sumCpu / m.n), peakMemMB: round(m.peakMemMB) }));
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
    folders: l.watchDirs.slice(),
    startedAt: l.start,
    elapsedSeconds: Math.floor((now - l.start) / 1000),
    launchedAlive: l.childAlive,
    launcher: l.launcher,
    lastPoll: l.lastPoll,
    pollEverySeconds: POLL_MS / 1000,
    checkpoints: l.checkpoints.slice(-20),
    processes: l.processes,
    samples: l.samples.slice(),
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
  if (game) recordSession(game, [{ start: activeLaunch.savedUntil, end }], activeLaunch.carry);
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
  // Keep the session's CPU and memory per minute with the game, so it can be looked at later.
  const game = byId(l.id);
  if (game && Object.keys(l.minutes).length) {
    game.sessionLog = [...(game.sessionLog || []), { start: l.start, end: l.savedUntil, minutes: minuteList(l.minutes) }]
      .slice(-MAX_SESSION_LOG);
    saveGame(game);
  }
  activeLaunch = null;
  notify('playtime-updated', { gameId: l.id, seconds });
}

/* ---------- polling ---------- */

function tick() {
  const launch = activeLaunch;
  if (!launch || launch.polling) return;
  launch.polling = true;
  lister((err, procs, foregroundPid) => {
    launch.polling = false;
    if (activeLaunch !== launch) return;
    const now = Date.now();
    if (err && !launch.listingFailed) {
      launch.listingFailed = true;
      addEvent(`Could not read the process list: ${err.message}`);
    }
    const exeLower = (launch.exeName || '').toLowerCase();
    const fg = Number(foregroundPid) > 0 ? Number(foregroundPid) : 0;
    const all = err ? [] : procs;
    const isLaunched = (p) => p.pid === launch.childPid || p.name.toLowerCase() === exeLower;
    // A game whose path is hidden (anti-cheat often hides it) is recognised when it is the window in
    // front and started after this session did. Such a process cannot be matched by folder.
    const isForegroundGame = (p) => p.pid === fg && !p.path && p.created >= launch.start - 5000;
    // Launcher games: every .exe found in the game folder at launch counts. A hidden-path process
    // counts by its file name. A visible path must still be inside the folder, so a same-named
    // program elsewhere is ignored.
    // "The game folders" are the launcher's folder plus any extra paths the user added for this game.
    const inGameFolders = (p) => launch.watchDirs.some((d) => isUnder(p.path, d));
    const isWatchedName = (p) => launch.watchNames.has(p.name.toLowerCase()) && (!p.path || inGameFolders(p));
    const under = all.filter((p) => isLaunched(p) || inGameFolders(p) || isForegroundGame(p) || isWatchedName(p));
    const gameProcs = under.filter((p) => !isLaunched(p));
    const gameRunning = gameProcs.length > 0;
    const frontGame = gameProcs.find((p) => p.pid === fg);
    if (frontGame && !launch.frontNoted) {
      launch.frontNoted = true;
      addEvent(`Game window in front: ${frontGame.name}`);
    }

    const prev = launch.prevTicks || new Map();
    const elapsed = now - (launch.prevAt || now);
    launch.processes = under
      .map((p) => ({
        pid: p.pid,
        name: p.name,
        path: p.path,
        memMB: p.memMB,
        cpuPct: cpuPercent(prev.get(p.pid), p.cpuTicks, elapsed),
        role: isLaunched(p) ? 'Launched program' : (p.pid === fg ? 'Game process (in front)' : 'Game process')
      }))
      .sort((a, b) => b.memMB - a.memMB)
      .slice(0, MAX_PROCESSES);
    launch.prevTicks = new Map(under.map((p) => [p.pid, p.cpuTicks]));
    if (launch.processes.length) {
      // The whole session's weight: all the programs the session watches, summed.
      const cpu = Math.round(launch.processes.reduce((sum, p) => sum + p.cpuPct, 0) * 10) / 10;
      const memMB = Math.round(launch.processes.reduce((sum, p) => sum + p.memMB, 0) * 10) / 10;
      launch.samples.push({ t: now, cpu, memMB });
      if (launch.samples.length > MAX_SAMPLES) launch.samples.shift();
      addMinuteSample(launch.minutes, now, cpu, memMB);
    }
    launch.prevAt = now;
    launch.lastPoll = now;

    if (gameRunning && !launch.seen) {
      addEvent(`Game process found: ${[...new Set(gameProcs.map((p) => p.name))].join(', ')}`);
    }
    const r = nextState({
      childAlive: launch.childAlive, launcher: launch.launcher, seen: launch.seen, lastSeen: launch.lastSeen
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
    carry: { ms: 0 }, // sub-second remainder, so no time is lost between checkpoints
    lastActive: now,
    dir: path.dirname(game.installPath),
    exeName: isScript ? null : path.basename(game.installPath),
    launcher: Boolean(game.launcher),
    childPid: child.pid,
    watchNames: new Set(),
    samples: [],
    minutes: {},
    childAlive: true,
    exitedAt: 0,
    quick: false,
    seen: false,
    lastSeen: now,
    frontNoted: false,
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
  l.watchDirs = [l.dir];
  if (game.launcher) {
    // The launcher's folder, plus the extra paths the user added for this game (where the game's files live).
    for (const extra of (Array.isArray(game.extraPaths) ? game.extraPaths : [])) {
      if (!l.watchDirs.some((d) => d.toLowerCase() === extra.toLowerCase())) l.watchDirs.push(extra);
    }
    // Read the folders once, when the game starts. Every program found there is watched for the session.
    l.watchNames = new Set(l.watchDirs.flatMap((d) => listFolderExecutables(d)));
    const folders = l.watchDirs.length;
    addEvent(`Watching ${l.watchNames.size} program${l.watchNames.size === 1 ? '' : 's'} in ${folders} folder${folders === 1 ? '' : 's'}`);
  }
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
  stopProcessWatcher();
  if (activeLaunch) finish('the app was closed');
}

module.exports = {
  setNotifier, setProcessLister, getActiveSession, monitorSnapshot,
  recordSession, launch, stopAndSave, stopProcessWatcher,
  // exported for tests
  isUnder, cpuPercent, nextState, normalizeProcess, addMinuteSample, minuteList, pollNow: tick,
  HANDOFF_WAIT_MS, GRACE_MS
};
