'use strict';

// Shows the live session that main/playtime.js reports. Every number comes from that snapshot.
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clockTime = (ms) => new Date(ms).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const clock = (totalSeconds) => {
  const s = Math.max(0, Math.floor(totalSeconds));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((v) => String(v).padStart(2, '0')).join(':');
};
const PHASE = {
  running: { label: 'Recording', badge: '' },
  following: { label: 'Following launcher', badge: 'following' },
  closing: { label: 'Closing session', badge: 'closing' }
};

let snapshot = null;
let snapshotAt = 0;

$('monMin').addEventListener('click', () => window.monitorAPI.minimize());
$('monClose').addEventListener('click', () => window.monitorAPI.close());

function renderEmpty() {
  $('monTitle').textContent = 'Waiting for a session';
  $('monFolder').textContent = 'Start a game from Game Lord and this window shows what is running.';
  $('monPhase').textContent = 'Idle';
  $('monPhase').className = 'quest-badge idle';
  $('monElapsed').textContent = '00:00:00';
  $('monSaves').textContent = '0';
  $('monPoll').textContent = '-';
  $('monLaunched').textContent = '-';
  $('monProcCount').textContent = '0';
  renderCpu([]);
  $('monProcesses').innerHTML = '<li class="mon-empty">No session is being recorded.</li>';
  $('monEvents').innerHTML = '<li class="mon-empty">Nothing yet.</li>';
  $('monSavePoints').innerHTML = '<li class="waymark pending"><span class="waymark-stone" aria-hidden="true"></span><span>None yet</span></li>';
}

/** Draws the session's CPU over the last few minutes. Every value comes from the process list. */
function renderCpu(samples) {
  const poly = document.querySelector('#monSpark polyline');
  if (!samples.length) {
    $('monCpuNow').textContent = '-';
    $('monCpuMax').textContent = '100%';
    poly.setAttribute('points', '');
    return;
  }
  const values = samples.map((s) => Math.max(0, Number(s.cpu) || 0));
  const peak = Math.max(...values);
  const top = Math.max(100, peak);
  $('monCpuNow').textContent = `${values[values.length - 1].toFixed(1)}% now · peak ${peak.toFixed(1)}%`;
  $('monCpuMax').textContent = `${Math.round(top)}%`;
  const W = 600;
  const H = 100;
  const pts = values.map((v, i) => {
    const x = values.length === 1 ? W : (i / (values.length - 1)) * W;
    return `${x.toFixed(1)},${(H - (v / top) * H).toFixed(1)}`;
  });
  poly.setAttribute('points', pts.join(' '));
}

function renderProcesses(list) {
  $('monProcCount').textContent = String(list.length);
  $('monProcesses').innerHTML = list.length
    ? list.map((p) => {
      const cpu = Math.max(0, Math.min(100, Number(p.cpuPct) || 0));
      const role = p.role === 'Launched program' ? 'role-launched' : 'role-game';
      return `<li class="mon-proc" title="${esc(p.path)}">
        <div class="mon-proc-top"><span class="mon-proc-name">${esc(p.name)}</span><span class="mon-role ${role}">${esc(p.role)}</span></div>
        <div class="mon-proc-bottom">
          <span class="mon-proc-meta">PID ${esc(p.pid)} · ${esc(Number(p.memMB).toFixed(1))} MB</span>
          <span class="mon-cpu"><span class="mon-cpu-bar" aria-hidden="true"><span style="width:${cpu}%"></span></span><span class="mon-cpu-value">${esc(Number(p.cpuPct).toFixed(1))}% CPU</span></span>
        </div>
      </li>`;
    }).join('')
    : '<li class="mon-empty">No process from this folder is running right now.</li>';
}

function renderEvents(events) {
  $('monEvents').innerHTML = events.length
    ? events.map((e) => `<li class="mon-event"><span class="mon-dot" aria-hidden="true"></span><div><time>${esc(clockTime(e.at))}</time><p>${esc(e.text)}</p></div></li>`).join('')
    : '<li class="mon-empty">Nothing yet.</li>';
}

function renderSaves(checkpoints) {
  $('monSavePoints').innerHTML = checkpoints.length
    ? checkpoints.slice(-12).map((t) => `<li class="waymark"><span class="waymark-stone" aria-hidden="true"></span><time datetime="${new Date(t).toISOString()}">${esc(new Date(t).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' }))}</time></li>`).join('')
    : '<li class="waymark pending"><span class="waymark-stone" aria-hidden="true"></span><span>None yet</span></li>';
}

function render(s) {
  snapshot = s;
  snapshotAt = Date.now();
  if (!s) return renderEmpty();

  const phase = PHASE[s.phase] || PHASE.running;
  $('monTitle').textContent = s.title || 'Game session';
  const folders = Array.isArray(s.folders) && s.folders.length ? s.folders : (s.folder ? [s.folder] : []);
  $('monFolder').textContent = folders.length
    ? `${folders.length > 1 ? 'Folders' : 'Folder'}: ${folders.join('  +  ')}`
    : '';
  $('monPhase').textContent = phase.label;
  $('monPhase').className = `quest-badge ${phase.badge}`;
  $('monSaves').textContent = String((s.checkpoints || []).length);
  const launched = s.exeName ? `${s.exeName}` : 'Direct start';
  const state = s.launchedAlive ? 'running' : 'closed';
  $('monLaunched').textContent = s.launcher ? `${launched} · launcher, ${state}` : `${launched} · ${state}`;
  renderProcesses(s.processes || []);
  renderCpu(s.samples || []);
  renderEvents(s.events || []);
  renderSaves(s.checkpoints || []);
  $('monFoot').textContent = `Reads the process list from Windows every ${s.pollEverySeconds} seconds. `
    + "Only processes running from the game's folder are listed.";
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
