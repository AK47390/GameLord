'use strict';

// Shows the live session that main/playtime.js reports. Every number comes from that snapshot.
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PHASE_LABEL = {
  running: 'Recording',
  following: 'Following launcher',
  idle: 'Idle'
};

let snapshot = null;
let snapshotAt = 0;

function clock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((v) => String(v).padStart(2, '0')).join(':');
}

function clockTime(ms) {
  return new Date(ms).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function render(s) {
  snapshot = s;
  snapshotAt = Date.now();
  if (!s) {
    $('monTitle').textContent = 'Waiting for a session';
    $('monFolder').textContent = 'Start a game from Game Lord and this window shows what is running.';
    $('monPhase').textContent = 'Idle';
    $('monPhase').className = 'quest-badge idle';
    $('monElapsed').textContent = '00:00:00';
    $('monSaves').textContent = '0';
    $('monPoll').textContent = '-';
    $('monLaunched').textContent = '-';
    $('monProcesses').innerHTML = '<tr><td colspan="5" class="mon-empty">No session is being recorded.</td></tr>';
    $('monEvents').innerHTML = '<li class="mon-empty">Nothing yet.</li>';
    return;
  }

  $('monTitle').textContent = s.title || 'Game session';
  $('monFolder').textContent = s.folder ? `Folder: ${s.folder}` : '';
  $('monPhase').textContent = PHASE_LABEL[s.phase] || 'Recording';
  $('monPhase').className = `quest-badge ${s.phase === 'following' ? 'following' : ''}`;
  $('monSaves').textContent = String((s.checkpoints || []).length);
  $('monLaunched').textContent = s.exeName ? `${s.exeName} · ${s.launchedAlive ? 'running' : 'exited'}` : '-';

  const rows = (s.processes || []).map((p) => `<tr>
      <td class="mon-name" title="${esc(p.path)}">${esc(p.name)}</td>
      <td>${esc(p.pid)}</td>
      <td>${esc(p.cpuPct.toFixed(1))}%</td>
      <td>${esc(p.memMB.toFixed(1))} MB</td>
      <td>${esc(p.role)}</td>
    </tr>`).join('');
  $('monProcesses').innerHTML = rows || `<tr><td colspan="5" class="mon-empty">No process from this folder is running right now.</td></tr>`;

  $('monEvents').innerHTML = (s.events || []).length
    ? s.events.map((e) => `<li><time>${esc(clockTime(e.at))}</time><span>${esc(e.text)}</span></li>`).join('')
    : '<li class="mon-empty">Nothing yet.</li>';

  const polled = s.lastPoll ? Math.round((Date.now() - s.lastPoll) / 1000) : null;
  $('monPoll').textContent = polled === null ? 'waiting…' : `${polled}s ago`;
  $('monFoot').textContent = `Reads the process list from Windows every ${s.pollEverySeconds} seconds. `
    + 'Only processes running from the game\'s folder are listed.';
  tickElapsed();
}

function tickElapsed() {
  if (!snapshot) return;
  const elapsed = snapshot.elapsedSeconds + Math.floor((Date.now() - snapshotAt) / 1000);
  $('monElapsed').textContent = clock(elapsed);
  if (snapshot.lastPoll) {
    $('monPoll').textContent = `${Math.round((Date.now() - snapshot.lastPoll) / 1000)}s ago`;
  }
}

window.monitorAPI.onSnapshot(render);
window.monitorAPI.getSnapshot().then(render).catch(() => render(null));
setInterval(tickElapsed, 1000);
