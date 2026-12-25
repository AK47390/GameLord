'use strict';

// Launching games and recording how long they run.
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { dateKey, saveGame, byId } = require('./library');

const CHECKPOINT_MS = 60 * 1000;      // save progress this often while a game runs
const QUICK_EXIT_MS = 30 * 1000;      // an exit sooner than this may be a launcher handing off
const WATCH_POLL_MS = 5 * 1000;       // how often to check for the real game process
const WATCH_GIVE_UP_MS = 90 * 1000;   // if the game never appears, stop waiting

let activeLaunch = null;   // { id, start, savedUntil, timer, watch, exeName, phase, checkpoints }
let notify = () => {};

function setNotifier(fn) { notify = fn; }

/**
 * phase: 'running'   the game process is up (or the game was started directly)
 *        'following' the launcher handed off and exited; the game is still being looked for
 */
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

function setPhase(launch, phase) {
  if (launch.phase === phase) return;
  launch.phase = phase;
  notify('playtime-phase', { gameId: launch.id, phase, exeName: launch.exeName });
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

/** Save time since the last checkpoint. */
function checkpoint() {
  if (!activeLaunch) return;
  const now = Date.now();
  const game = byId(activeLaunch.id);
  if (game && now > activeLaunch.savedUntil) {
    recordSession(game, [{ start: activeLaunch.savedUntil, end: now }]);
    activeLaunch.checkpoints.push(now);
  }
  activeLaunch.savedUntil = now;
}

function finish() {
  if (!activeLaunch) return;
  clearInterval(activeLaunch.timer);
  clearInterval(activeLaunch.watch);
  const { id, start } = activeLaunch;
  checkpoint();
  const seconds = Math.max(0, Math.round((Date.now() - start) / 1000));
  activeLaunch = null;
  notify('playtime-updated', { gameId: id, seconds });
}

/** True when a process with this image name is running. Windows only. */
function isProcessRunning(exeName, callback) {
  if (process.platform !== 'win32') return callback(false);
  execFile('tasklist', ['/FI', `IMAGENAME eq ${exeName}`, '/NH'], { windowsHide: true }, (err, stdout) => {
    callback(!err && String(stdout).toLowerCase().includes(exeName.toLowerCase()));
  });
}

/**
 * Many games start through a launcher (Steam, Epic, a setup stub) that exits
 * right away while the real game keeps running. If the process exits quickly,
 * keep the session open until the game's executable is gone.
 */
function watchForGameProcess() {
  const launch = activeLaunch;
  if (!launch || !launch.exeName) return finish();
  let seen = false;
  setPhase(launch, 'following');
  launch.watch = setInterval(() => {
    isProcessRunning(launch.exeName, (running) => {
      if (activeLaunch !== launch) return;
      if (running) {
        seen = true;
        setPhase(launch, 'running');
        return;
      }
      const elapsed = Date.now() - launch.start;
      if (seen || elapsed > WATCH_GIVE_UP_MS) finish();
    });
  }, WATCH_POLL_MS);
}

function launch(game) {
  if (!game || !game.installPath || !fs.existsSync(game.installPath)) {
    return { launched: false, error: 'No launchable executable for this game.' };
  }
  if (activeLaunch) return { launched: false, error: 'A game is already running.' };

  const isScript = /\.(bat|cmd)$/i.test(game.installPath);
  try {
    const child = spawn(game.installPath, [], { stdio: 'ignore', shell: isScript, windowsHide: false });
    const now = Date.now();
    activeLaunch = {
      id: game.id, start: now, savedUntil: now, timer: null, watch: null,
      exeName: isScript ? null : path.basename(game.installPath),
      phase: 'running', checkpoints: []
    };
    activeLaunch.timer = setInterval(() => {
      checkpoint();
      notify('playtime-saved', game.id);
    }, CHECKPOINT_MS);

    const onExit = () => {
      if (!activeLaunch || activeLaunch.id !== game.id || activeLaunch.watch) return;
      if (Date.now() - activeLaunch.start < QUICK_EXIT_MS) watchForGameProcess();
      else finish();
    };
    child.on('exit', onExit);
    child.on('error', () => { if (activeLaunch && activeLaunch.id === game.id) finish(); });
    return { launched: true };
  } catch (err) {
    return { launched: false, error: String(err && err.message ? err.message : err) };
  }
}

/** Called when the app is closing so the running session is saved. */
function stopAndSave() {
  if (activeLaunch) finish();
}

module.exports = { setNotifier, getActiveSession, recordSession, launch, stopAndSave, isProcessRunning };
