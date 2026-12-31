'use strict';

/* Game Lord renderer. The "Game" folder on disk is the source of truth; this file
   renders it and sends every change back to the main process over IPC. */

const api = window.electronAPI;
const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const fileUrl = (p) => 'file:///' + String(p).replace(/\\/g, '/').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
const errorText = (err) => String(err && err.message ? err.message : err);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const DEFAULT_FOCUS = { x: 50, y: 50, zoom: 1 };
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const VALID_ROUTES = ['home', 'games', 'favorites', 'playtime', 'vault'];
const PAGE_FOR_ROUTE = { home: 'homePage', games: 'libraryPage', favorites: 'libraryPage', playtime: 'playtimePage', vault: 'vaultPage' };

let games = [];            // serialized games from the main process
let activeSession = null;  // { gameId, startedAt } while a game process is running
let currentGameId = null;
let toastTimer;

const state = {
  route: routeFromHash(),
  libraryQuery: '', libraryGenre: 'all', librarySource: 'all', librarySort: 'recent', libraryTag: 'all',
  libraryStatus: 'all',
  layout: 'grid',
  chartDays: 7,        // 7, 30, or 0 for all time
  detailChartDays: 7,
  dayKey: null,        // day shown in the day breakdown; null follows today
  selectMode: false,   // multi-select in the library
  selected: new Set(), // ids ticked in select mode
  showAllSessions: false,
  sessionLogs: new Map(), // game id -> its saved sessions (fetched when the detail opens)
  vaultUnlocked: false, // lasts until the app closes or the user locks it
  statsUnlocked: false  // shows hidden games in playtime
};
let customGenres = [];   // genres the user added, from config.json
let libraryProblems = []; // game folders that could not be read, from the main process

/* ---------- dates & formatting ---------- */
function dateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function dayOffset(offset) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d;
}
function sourceLabel(source) { return source === 'built-in' ? 'Built-in' : 'Imported'; }
const STATUS_LABELS = { none: '', playing: 'Playing', backlog: 'Backlog', completed: 'Completed', dropped: 'Dropped' };
const statusLabel = (status) => STATUS_LABELS[status] || '';
/** Every duration shows its seconds: 1h 04m 09s, 4m 09s, 9s. */
function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hours) return `${hours}h ${pad(minutes)}m ${pad(secs)}s`;
  if (minutes) return `${minutes}m ${pad(secs)}s`;
  return `${secs}s`;
}
function formatTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((v) => String(v).padStart(2, '0')).join(':');
}

/* ---------- which games each page may show ---------- */
const visibleGames = () => games.filter((g) => !g.hidden);
const vaultGames = () => games.filter((g) => g.hidden);
const statsGames = () => (state.statsUnlocked ? games : visibleGames());
const favoriteGames = () => visibleGames().filter((g) => g.favorite);

/* ---------- playtime model ---------- */
function liveMs() {
  return activeSession ? Math.max(0, Date.now() - activeSession.startedAt) : 0;
}
function totalSeconds(game) {
  const live = activeSession && activeSession.gameId === game.id ? Math.floor(liveMs() / 1000) : 0;
  return (game.totalSeconds || 0) + live;
}
let dayStatsCache = null; // { games, unlocked, seconds: Map, counts: Map }

/** Per-day totals and game counts for the visible games, rebuilt only when the data changes. */
function dayStats() {
  if (dayStatsCache && dayStatsCache.games === games && dayStatsCache.unlocked === state.statsUnlocked) {
    return dayStatsCache;
  }
  const seconds = new Map();
  const counts = new Map();
  for (const g of statsGames()) {
    for (const [key, value] of Object.entries(g.history || {})) {
      if (!(value > 0)) continue;
      seconds.set(key, (seconds.get(key) || 0) + value);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  dayStatsCache = { games, unlocked: state.statsUnlocked, seconds, counts };
  return dayStatsCache;
}

/** Seconds of the running session that count in today's totals (0 when the game is hidden). */
function liveSecondsToday() {
  if (!activeSession) return 0;
  const game = games.find((g) => g.id === activeSession.gameId);
  if (!game || (game.hidden && !state.statsUnlocked)) return 0;
  return Math.floor(liveMs() / 1000);
}

function getSeries(days, gameId = null) {
  const series = [];
  const today = dateKey();
  const pool = gameId ? games.filter((g) => g.id === gameId) : null;
  const stats = gameId ? null : dayStats();
  const live = liveSecondsToday();
  for (let i = days - 1; i >= 0; i--) {
    const date = dayOffset(-i);
    const key = dateKey(date);
    let seconds = pool ? pool.reduce((t, g) => t + (g.history[key] || 0), 0) : (stats.seconds.get(key) || 0);
    if (key === today && activeSession && (!gameId || activeSession.gameId === gameId)) {
      const liveGame = games.find((g) => g.id === activeSession.gameId);
      if (liveGame && (state.statsUnlocked || !liveGame.hidden || gameId)) seconds += live;
    }
    series.push({ date, key, seconds });
  }
  return series;
}
/** Days the charts cover. "All time" starts from the first played day. */
function chartRangeDays(gameId = null) {
  if (state.chartDays > 0) return state.chartDays;
  const pool = gameId ? games.filter((g) => g.id === gameId) : statsGames();
  let first = null;
  pool.forEach((g) => Object.keys(g.history).forEach((k) => {
    if (g.history[k] > 0 && (!first || k < first)) first = k;
  }));
  if (!first) return 7;
  const start = new Date(`${first}T12:00:00`);
  const days = Math.round((dayOffset(0) - start) / 86400000) + 1;
  return Math.min(730, Math.max(7, days));
}

/* ---------- day breakdown: which games were played on one day ---------- */
/** The day the breakdown shows: today unless the user picked another one. */
function currentDayKey() {
  return state.dayKey || dateKey();
}
/** The first day with any playtime in the visible games, or ''. */
function earliestPlayedKey() {
  let first = '';
  statsGames().forEach((g) => Object.keys(g.history).forEach((k) => {
    if (g.history[k] > 0 && (!first || k < first)) first = k;
  }));
  return first;
}
/** Games played on `key`, most played first. The running session counts towards today. */
function dayBreakdown(key) {
  const today = dateKey();
  const rows = [];
  for (const game of statsGames()) {
    let seconds = game.history[key] || 0;
    if (key === today && activeSession && activeSession.gameId === game.id) seconds += Math.floor(liveMs() / 1000);
    if (seconds > 0) rows.push({ game, seconds });
  }
  rows.sort((a, b) => b.seconds - a.seconds || a.game.title.localeCompare(b.game.title));
  return { key, rows, total: rows.reduce((sum, row) => sum + row.seconds, 0) };
}
function dayTitle(key) {
  const today = dateKey();
  if (key === today) return 'Games played today';
  if (key === dateKey(dayOffset(-1))) return 'Games played yesterday';
  const d = new Date(`${key}T12:00:00`);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const pretty = d.toLocaleDateString('en', {
    weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' })
  });
  return `Games played ${pretty}`;
}
function lastPlayedKey(game) {
  return Object.keys(game.history).filter((k) => game.history[k] > 0).sort().pop() || '';
}
function lastPlayedLabel(game) {
  const key = lastPlayedKey(game);
  if (!key) return 'Not played yet';
  const d = new Date(`${key}T12:00:00`);
  return `Last played ${d.toLocaleDateString('en', { month: 'short', day: 'numeric' })}`;
}
function matchesFilters(game, query, genre, source, tag = 'all', status = 'all') {
  const text = `${game.title} ${game.genre} ${sourceLabel(game.source)} ${game.description} ${game.notes} ${game.tags.join(' ')} ${statusLabel(game.status)}`.toLowerCase();
  return (!query.trim() || text.includes(query.trim().toLowerCase())) &&
    (genre === 'all' || game.genre === genre) &&
    (source === 'all' || game.source === source) &&
    (tag === 'all' || game.tags.includes(tag)) &&
    (status === 'all' || (game.status || 'none') === status);
}

/* ---------- artwork (generated when no background is set) ---------- */
function artwork(theme, id, cls = 'cover-art') {
  const palettes = {
    ember: ['#351d31', '#a34b4f'], neon: ['#081c37', '#163d6b'],
    gold: ['#3a2c1b', '#a5793f'], ocean: ['#071f35', '#12628a'],
    shadow: ['#151825', '#512b3a'], space: ['#101b36', '#264779']
  };
  const c = palettes[theme] || palettes.neon;
  const opening = `<svg class="${cls}" viewBox="0 0 400 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs><linearGradient id="${id}-bg" x1="0%" y1="0%" x2="100%" y2="100%"><stop stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/></linearGradient></defs>
    <rect width="400" height="180" fill="url(#${id}-bg)"/>`;
  const scenes = {
    ember: `<circle cx="285" cy="63" r="43" fill="#e98062"/><circle cx="285" cy="63" r="54" fill="none" stroke="#ffb38a" opacity=".2"/>
      <path d="M0 149L55 92l36 31 56-58 41 51 54-36 60 47 50-33 48 40v46H0Z" fill="#352330"/>
      <path d="M0 180l77-49 43 22 68-53 56 42 62-38 94 54v22Z" fill="#12141e"/>
      <path d="M238 150v-34h9V97l7-14 7 14v19h8v12h11V88l8-20 8 20v40h14v-21l8-16 8 16v43Z" fill="#0b1019"/>
      <path d="M284 103v8m7 7v8m29 2v7" stroke="#e3a466" stroke-width="2"/>`,
    neon: `<circle cx="290" cy="54" r="32" fill="#487eff" opacity=".65"/>
      <path d="M0 120V61h23v59h16V37h28v83h23V69h30v51h15V49h28v62h112V74h23v46h19V39h32v81h23V63h28v57Z" fill="#0b1225"/>
      <path d="M21 76h16M49 53h10M99 84h18M145 66h11M287 87h10M328 54h13M377 79h16" stroke="#4089e9" stroke-width="2" opacity=".6"/>
      <path d="M175 111h50l115 69H80Z" fill="#071321" stroke="#2f8bd1"/>
      <path d="M200 113l-15 67m17-67 35 67M0 119h400M0 143h400" stroke="#4bb5ff" opacity=".3"/>
      <path d="M144 153l17-21h67l21 21v15H139Z" fill="#123655" stroke="#6ed9ff"/>
      <path d="M165 136h55l14 15H151Z" fill="#6ea3db" opacity=".7"/>
      <path d="M148 159h17m64 0h15" stroke="#ff697b" stroke-width="3"/>`,
    gold: `<circle cx="292" cy="60" r="37" fill="#e8bd73" opacity=".9"/>
      <path d="M0 138l62-54 52 35 54-50 52 52 60-38 62 47 58-28v78H0Z" fill="#725234"/>
      <path d="M0 160l76-48 79 30 59-34 58 40 74-26 54 35v23H0Z" fill="#1b1c22"/>
      <path d="M90 150l63-70 60 70Z" fill="#d2a364"/><path d="M153 80l17 70h43Z" fill="#8c633e"/>
      <path d="M234 150v-32h10V96l8-18 8 18v22h10v31h3v-37h8V91l8-17 8 17v20h9v39Z" fill="#141920"/>`,
    ocean: `<circle cx="280" cy="55" r="35" fill="#68c4ef" opacity=".6"/>
      <path d="M0 29q80 30 160 0t160 0 160 0M0 77q65-24 130 0t130 0 130 0" fill="none" stroke="#4ba1d5" opacity=".3"/>
      <g transform="translate(190 98)"><path d="M-34 0C-34-44 34-44 34 0Z" fill="#61cef6" opacity=".85"/>
      <path d="M-25 3v25q0 10-7 15M-11 3v38q0 9 6 12M5 3v29q0 12-6 18M21 3v35q0 8 8 12" fill="none" stroke="#9ce5ff" stroke-width="2"/></g>
      <path d="M0 150q50-20 100 0t100 0 100 0 100 0v30H0Z" fill="#08182a"/>`,
    shadow: `<circle cx="201" cy="65" r="43" fill="#d85165"/>
      <path d="M0 130V74h25v56h14V49h31v81h21V67h27v63h163V80h22v50h18V51h27v79h16V70h36v60Z" fill="#11131e"/>
      <path d="M144 180c1-46 14-57 33-65l-7-27c1-43 59-43 62 0l-8 27c22 9 34 29 36 65Z" fill="#080b12"/>
      <path d="M176 82q24-23 48 0l-6 25-18 10-18-11Z" fill="#252332"/><path d="M184 91h32" stroke="#e45d70" stroke-width="3"/>`,
    space: `<circle cx="273" cy="66" r="47" fill="#8aadd6"/>
      <ellipse cx="273" cy="70" rx="79" ry="16" transform="rotate(-18 273 70)" fill="none" stroke="#e4bf78" stroke-width="5"/>
      <g fill="#d6e7ff"><circle cx="45" cy="30" r="1.5"/><circle cx="111" cy="46" r="1"/><circle cx="357" cy="24" r="1.5"/></g>
      <path d="M0 166q120-48 220-11t180-13v38H0Z" fill="#0a1428"/>
      <path d="M94 109l35-16 10-13 10 14 34 12-30 7-8 13-10-11Z" fill="#e9edf4"/>
      <path d="M130 110l-39 9H77l50-16Z" fill="#4fa9f7" opacity=".8"/>`
  };
  return opening + (scenes[theme] || scenes.neon) + '</svg>';
}

/* Pictures with the crop the user chose. `scale` zooms around the chosen point. */
function imgHtml(src, cls, focus) {
  const f = { ...DEFAULT_FOCUS, ...(focus || {}) };
  const origin = `${f.x}% ${f.y}%`;
  return `<img class="${cls}" src="${esc(src)}" alt="" loading="lazy" decoding="async" style="object-position:${origin};scale:${f.zoom};transform-origin:${origin}">`;
}
/* Cover: the background (thumbnail on cards, full size where noted) or the generated artwork. */
function cover(game, id, cls = 'cover-art', full = false) {
  const src = full ? game.backgroundUrl : (game.thumbUrl || game.backgroundUrl);
  if (src) return imgHtml(src, cls, game.bgFocus);
  return artwork(game.theme, id, cls);
}
function pfpMarkup(game) {
  return game.pfpUrl ? imgHtml(game.pfpUrl, 'pfp-img', game.pfpFocus) : '';
}

/** Re-read the list of game folders the main process could not open (Settings shows it). */
async function refreshProblems() {
  try { libraryProblems = await api.getLibraryProblems(); } catch { libraryProblems = []; }
  renderProblems();
}

/* ---------- cards ---------- */
function gameCard(game, index = 0) {
  const fav = Boolean(game.favorite);
  const id = esc(game.id);
  const title = esc(game.title);
  const hasBg = Boolean(game.thumbUrl);
  const known = hasBg ? paletteCache.get(paletteKey(game)) : null;
  const palette = known ? `--c1:${known[0]};--c2:${known[1]};--c3:${known[2]};` : '';
  const style = ` style="--i:${Math.min(index, 12)};${palette}${hasBg ? `--bg-img:url('${game.thumbUrl}')` : ''}"`;
  const selecting = state.selectMode && (state.route === 'games' || state.route === 'favorites');
  const picked = selecting && state.selected.has(game.id);
  const status = statusLabel(game.status);
  return `<article class="game-card ${hasBg ? 'has-bg' : ''} ${picked ? 'is-selected' : ''}" data-card-id="${id}" ${hasBg ? `data-palette-id="${id}"` : ''}${style}>
    <button type="button" class="cover-button" data-details="${id}" aria-label="Open ${title}">
      <div class="game-cover">
        ${cover(game, `cover-${game.id}`)}
        <span class="source-badge ${game.source}">${sourceLabel(game.source)}</span>
        ${game.pfpUrl ? `<span class="cover-pfp">${pfpMarkup(game)}</span>` : ''}
      </div>
    </button>
    ${selecting ? `<span class="select-badge" aria-hidden="true">${icon('check')}</span>` : ''}
    <button type="button" class="favorite-button ${fav ? 'is-favorite' : ''}" data-favorite="${id}"
      aria-pressed="${fav}" aria-label="${fav ? 'Remove' : 'Add'} ${title} ${fav ? 'from' : 'to'} favorites">${icon('heart')}</button>
    <div class="game-info">
      <div class="game-title-row">
        <h3><button type="button" class="game-title" data-details="${id}">${title}</button></h3>
        <button type="button" class="card-details" data-details="${id}" aria-label="Open ${title}">${icon('arrow-up-right')}</button>
      </div>
      <p class="game-subtitle">${esc(game.genre)} · ${lastPlayedLabel(game)}</p>
      <div class="game-meta">
        ${status ? `<span class="status-pill ${esc(game.status)}">${esc(status)}</span>` : ''}
        <span class="game-time">${icon('clock')}<span data-game-total="${id}">${formatDuration(totalSeconds(game))}</span></span>
      </div>
    </div>
  </article>`;
}

/* ---------- card colours taken from the background ---------- */
const paletteCache = new Map();
const colorDistance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function extractPalette(img) {
  const size = 48;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);

  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max < 45) continue; // skip near-black so the frame stays visible
    const sat = max === 0 ? 0 : (max - min) / max;
    const key = `${r >> 5},${g >> 5},${b >> 5}`;
    const e = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0, sat: 0 };
    e.n++; e.r += r; e.g += g; e.b += b; e.sat += sat;
    buckets.set(key, e);
  }
  const ranked = [...buckets.values()]
    .map((e) => ({ color: [e.r / e.n, e.g / e.n, e.b / e.n], score: e.n * (0.4 + e.sat / e.n) }))
    .sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of ranked) {
    if (picked.every((p) => colorDistance(p.color, c.color) > 70)) picked.push(c);
    if (picked.length === 3) break;
  }
  if (!picked.length) return null;
  while (picked.length < 3) picked.push(picked[0]);
  return picked.map((p) => `rgb(${p.color.map(Math.round).join(',')})`);
}

const paletteKey = (game) => `${game.id}:${(game.thumbUrl || '').length}:${(game.thumbUrl || '').slice(-32)}`;
const palettePending = new Set(); // keys whose pixel data is on its way

function applyCardPalettes() {
  const wanted = [];
  document.querySelectorAll('[data-palette-id]').forEach((el) => {
    const game = games.find((g) => g.id === el.dataset.paletteId);
    if (!game || !game.thumbUrl) return;
    const key = paletteKey(game);
    const known = paletteCache.get(key);
    if (known) {
      el.style.setProperty('--c1', known[0]);
      el.style.setProperty('--c2', known[1]);
      el.style.setProperty('--c3', known[2]);
      return;
    }
    if (palettePending.has(key) || wanted.some((w) => w.key === key)) return;
    wanted.push({ id: game.id, key });
  });
  if (!wanted.length) return;
  wanted.forEach((w) => palettePending.add(w.key));
  // The pixels are fetched on demand, in one round trip for the whole page, so the library list
  // itself carries no base64 images.
  Promise.resolve(api.getThumbData(wanted.map((w) => w.id))).then((data) => {
    const map = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    for (const w of wanted) {
      const url = map[w.id];
      if (!url) { palettePending.delete(w.key); continue; }
      const img = new Image();
      img.onload = () => {
        palettePending.delete(w.key);
        const palette = extractPalette(img);
        paletteCache.set(w.key, palette);
        // Apply to whatever cards are on screen now: the grid may have been re-rendered meanwhile.
        document.querySelectorAll(`[data-palette-id="${CSS.escape(w.id)}"]`).forEach((el) => {
          el.style.setProperty('--c1', palette[0]);
          el.style.setProperty('--c2', palette[1]);
          el.style.setProperty('--c3', palette[2]);
        });
      };
      img.onerror = () => palettePending.delete(w.key);
      img.src = url;
    }
  }).catch(() => wanted.forEach((w) => palettePending.delete(w.key)));
}

/* ---------- home ---------- */
function renderHome() {
  const visible = visibleGames();
  const recent = [...visible].sort((a, b) => b.added - a.added).slice(0, 3);
  const favorites = favoriteGames().sort((a, b) => b.added - a.added);
  const recentPlayed = [...visible]
    .filter((g) => lastPlayedKey(g))
    .sort((a, b) => lastPlayedKey(b).localeCompare(lastPlayedKey(a)))
    .slice(0, 3);

  $('recentPlayedGames').innerHTML = recentPlayed.map(gameCard).join('');
  $('recentPlayedSection').hidden = recentPlayed.length === 0;
  $('recentGames').innerHTML = recent.map(gameCard).join('');
  $('favoriteGames').innerHTML = favorites.map(gameCard).join('');
  $('recentSection').hidden = recent.length === 0;
  $('favoriteSection').hidden = favorites.length === 0;
  $('homeEmpty').hidden = visible.length > 0;
  $('homeEmptyText').textContent = games.length && !visible.length
    ? 'Every game is hidden in the Vault. Open the Vault to see them.'
    : 'Add your first game to see it here.';

  renderFeatured();
  applyCardPalettes();
  $('homeWeekTotal').textContent = formatDuration(getSeries(7).reduce((s, d) => s + d.seconds, 0));
  renderChart('homeMiniChart', { days: 7, compact: true });
}

function renderFeatured() {
  const game = [...visibleGames()].sort((a, b) => b.added - a.added)[0];
  if (!game) {
    $('featuredTitle').textContent = 'No games yet';
    $('featuredText').textContent = 'Press “Add game” to add your first game to the Game folder.';
    $('featuredNote').textContent = '';
    $('featuredOpen').hidden = true;
    $('heroBg').innerHTML = '';
    return;
  }
  $('featuredOpen').hidden = false;
  $('featuredTitle').textContent = game.title;
  $('featuredText').textContent = game.description || 'A new world in the archive.';
  $('featuredNote').textContent = `${sourceLabel(game.source)} · ${game.genre}`;
  $('featuredOpen').dataset.details = game.id;
  $('heroBg').innerHTML = cover(game, `hero-${game.id}`, 'cover-art', true);
}

/* ---------- library ---------- */
function sortedLibrary(list) {
  const byAdded = (a, b) => b.added - a.added;
  switch (state.librarySort) {
    case 'title': return list.sort((a, b) => a.title.localeCompare(b.title));
    case 'most': return list.sort((a, b) => totalSeconds(b) - totalSeconds(a) || byAdded(a, b));
    case 'rating': return list.sort((a, b) => b.rating - a.rating || byAdded(a, b));
    case 'last': return list.sort((a, b) => lastPlayedKey(b).localeCompare(lastPlayedKey(a)) || byAdded(a, b));
    default: return list.sort(byAdded);
  }
}

let gridSwap = false;   // set by a genre change, so the grid animates once
let gridSwapTimer = null;

/** Every genre change goes through here, whether it comes from the sidebar or the dropdown. */
function setGenre(genre) {
  state.libraryGenre = genre;
  $('libraryGenre').value = genre;
  gridSwap = true;
  renderLibrary();
  renderTagNav();
}

function renderLibrary() {
  let list = visibleGames().filter((g) => state.route !== 'favorites' || g.favorite);
  list = list.filter((g) => matchesFilters(g, state.libraryQuery, state.libraryGenre, state.librarySource, state.libraryTag, state.libraryStatus));
  sortedLibrary(list);

  const grid = $('libraryGames');
  grid.classList.toggle('is-list', state.layout === 'list');
  grid.innerHTML = list.map((g, i) => gameCard(g, i)).join('');
  if (gridSwap) {
    gridSwap = false;
    grid.classList.remove('grid-swap');
    void grid.offsetWidth; // restart the animation
    grid.classList.add('grid-swap');
    clearTimeout(gridSwapTimer);
    gridSwapTimer = setTimeout(() => grid.classList.remove('grid-swap'), 900);
  }
  applyCardPalettes();
  $('libraryResultCount').textContent = `${list.length} ${list.length === 1 ? 'game' : 'games'}`;
  $('libraryEmpty').hidden = list.length > 0;
  syncBulkBar();

  const noFavorites = state.route === 'favorites' && favoriteGames().length === 0;
  const noGames = visibleGames().length === 0;
  $('libraryEmptyTitle').textContent = noFavorites ? 'No favorites yet' : (noGames ? 'No games yet' : 'No matching games');
  $('libraryEmptyText').textContent = noFavorites
    ? 'Tap the heart on a game to add it to this collection.'
    : (noGames ? 'Press “Add game” to add your first game to the Game folder.'
      : 'Try another search or change your genre and source filters.');

  document.querySelectorAll('[data-layout]').forEach((b) => {
    const active = b.dataset.layout === state.layout;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

/* ---------- multi-select and bulk actions ---------- */
function syncBulkBar() {
  const on = state.selectMode && (state.route === 'games' || state.route === 'favorites');
  $('bulkBar').hidden = !on;
  $('librarySelectToggle').textContent = state.selectMode ? 'Done selecting' : 'Select games';
  $('librarySelectToggle').setAttribute('aria-pressed', String(state.selectMode));
  if (on) $('bulkCount').textContent = `${state.selected.size} selected`;
}
function toggleSelectMode() {
  state.selectMode = !state.selectMode;
  state.selected.clear();
  renderLibrary();
}
function toggleCardSelected(id) {
  if (!state.selectMode) return;
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  renderLibrary();
}
const selectedGames = () => games.filter((g) => state.selected.has(g.id));

async function bulkUpdate(fieldsFor, done) {
  const list = selectedGames();
  if (!list.length) return;
  try {
    for (const game of list) await api.updateGame(game.id, fieldsFor(game));
    games = await api.getGames();
    state.selected = new Set([...state.selected].filter((id) => games.some((g) => g.id === id)));
    refreshViews();
    showToast(done(list.length));
  } catch (err) {
    showToast(errorText(err), true);
  }
}

async function bulkRemove() {
  const list = selectedGames();
  if (!list.length) return;
  const ok = await confirmDialog({
    title: `Remove ${list.length} ${list.length === 1 ? 'game' : 'games'}?`,
    text: 'Their folders in the Game folder, including pictures and playtime history, will be deleted. This cannot be undone.',
    okLabel: 'Remove'
  });
  if (!ok) return;
  try {
    for (const game of list) await api.removeGame(game.id);
    state.selected.clear();
    games = await api.getGames();
    refreshViews();
    refreshProblems();
    showToast(`${list.length} ${list.length === 1 ? 'game' : 'games'} removed`);
  } catch (err) {
    showToast(errorText(err), true);
  }
}

function renderVault() {
  const list = sortedLibrary(vaultGames());
  $('vaultGames').innerHTML = list.map(gameCard).join('');
  $('vaultEmpty').hidden = list.length > 0;
  applyCardPalettes();
}

/* ---------- charts ---------- */
function renderChart(containerId, options = {}) {
  const container = $(containerId);
  if (!container) return;
  const days = options.days || chartRangeDays(options.gameId || null);
  const series = getSeries(days, options.gameId || null);
  const maximum = Math.max(1800, ...series.map((d) => d.seconds));
  const roundedMax = Math.ceil(maximum / 1800) * 1800;
  const total = series.reduce((s, d) => s + d.seconds, 0);
  const axis = (s) => s === 0 ? '0' : s < 3600 ? `${Math.round(s / 60)}m` : `${Number((s / 3600).toFixed(1))}h`;

  // A year-long chart has hundreds of bars: they stay clickable but are not tab stops.
  const dense = days > 120;
  const bars = series.map((day, index) => {
    const height = day.seconds === 0 ? 0 : Math.max(2, day.seconds / roundedMax * 100);
    const today = index === series.length - 1;
    const step = Math.max(1, Math.ceil(days / 7));
    const label = days <= 7
      ? (today ? 'Today' : day.date.toLocaleDateString('en', { weekday: 'short' }))
      : ((index % step === 0 || today) ? (today ? 'Today' : day.date.getDate()) : '');
    const tip = `${day.date.toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric' })} · ${formatDuration(day.seconds)}`;
    // Whole-library charts can pick a day to show its games in the day breakdown.
    const pickable = !options.gameId;
    const picked = pickable && day.key === currentDayKey();
    const pick = pickable ? ` data-day-key="${day.key}" role="button" aria-pressed="${picked}"` : '';
    return {
      bar: `<div class="bar-column"><div class="chart-bar ${today ? 'today' : ''} ${day.seconds === 0 ? 'zero' : ''} ${picked ? 'selected' : ''}"
        style="height:${height}%" ${dense ? 'tabindex="-1"' : `tabindex="0" aria-label="${esc(tip)}"`}${pick}><span class="bar-tooltip">${esc(tip)}</span></div></div>`,
      label: `<span>${label}</span>`
    };
  });

  container.innerHTML = `<div class="chart-area" role="group" aria-label="${days}-day playtime chart. Total ${formatDuration(total)}.">
    <div class="y-axis"><span>${axis(roundedMax)}</span><span>${axis(roundedMax / 2)}</span><span>0</span></div>
    <div class="bar-chart">
      <div class="chart-plot">
        <div class="chart-lines"><i></i><i></i><i></i></div>
        <div class="chart-bars">${bars.map((b) => b.bar).join('')}</div>
      </div>
      <div class="chart-labels">${bars.map((b) => b.label).join('')}</div>
    </div>
  </div>`;
}

/* Timeline: daily playtime on a Cartesian plane (x = day, y = hours played that day). */
function renderTimeline() {
  const container = $('timelineChart');
  const days = chartRangeDays();
  const series = getSeries(days);
  // Each point is that day's own playtime, so yesterday's hours never carry into today.
  const points = series.map((d) => ({ date: d.date, key: d.key, seconds: d.seconds }));
  const grandTotal = points.reduce((sum, p) => sum + p.seconds, 0);

  const W = 900, H = 340, padL = 70, padR = 24, padT = 22, padB = 44;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const peakSeconds = Math.max(0, ...points.map((p) => p.seconds));
  const maxHours = Math.max(1, Math.ceil(peakSeconds / 3600));
  const niceStep = maxHours <= 5 ? 1 : maxHours <= 12 ? 2 : maxHours <= 30 ? 5 : Math.ceil(maxHours / 6);
  const yMax = Math.max(niceStep, Math.ceil(maxHours / niceStep) * niceStep);

  const x = (i) => points.length === 1 ? padL + plotW / 2 : padL + (i * plotW) / (points.length - 1);
  const y = (sec) => padT + (1 - (sec / 3600) / yMax) * plotH;

  const grid = [];
  for (let v = 0; v <= yMax; v += niceStep) {
    const gy = y(v * 3600).toFixed(1);
    grid.push(`<line x1="${padL}" x2="${W - padR}" y1="${gy}" y2="${gy}" class="tl-grid"/>`);
    grid.push(`<text x="${padL - 10}" y="${gy}" class="tl-tick" text-anchor="end" dominant-baseline="middle">${v}h</text>`);
  }
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));
  const xTicks = points.map((p, i) => {
    if (i % labelEvery !== 0 && i !== points.length - 1) return '';
    const label = p.date.toLocaleDateString('en', { month: 'short', day: 'numeric' });
    return `<text x="${x(i).toFixed(1)}" y="${H - padB + 22}" class="tl-tick" text-anchor="middle">${label}</text>`;
  }).join('');

  const coords = points.map((p, i) => [x(i), y(p.seconds)]);
  const line = coords.map(([cx, cy], i) => `${i ? 'L' : 'M'}${cx.toFixed(1)},${cy.toFixed(1)}`).join(' ');
  const area = `${line} L${x(points.length - 1).toFixed(1)},${(H - padB).toFixed(1)} L${x(0).toFixed(1)},${(H - padB).toFixed(1)} Z`;
  const dots = points.map((p, i) => {
    const tip = `${p.date.toLocaleDateString('en', { month: 'short', day: 'numeric' })} · ${formatDuration(p.seconds)} played`;
    const cx = coords[i][0].toFixed(1);
    const cy = coords[i][1].toFixed(1);
    const picked = p.key === currentDayKey();
    // The dot can be picked: it shows that day's games in the day breakdown.
    return `<g class="tl-point ${picked ? 'selected' : ''}" data-day-key="${p.key}">
      <circle cx="${cx}" cy="${cy}" r="12" class="tl-hit"><title>${esc(tip)}</title></circle>
      <circle cx="${cx}" cy="${cy}" r="${points.length > 60 ? 2 : 3.5}" class="tl-dot" tabindex="0" role="button"
        aria-pressed="${picked}" aria-label="${esc(tip)}. Show the games played that day."></circle>
    </g>`;
  }).join('');

  $('timelineSubtitle').textContent = `Last ${days} days · ${formatDuration(grandTotal)} total`;
  container.innerHTML = `<svg class="timeline-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily playtime over the last ${days} days, total ${formatDuration(grandTotal)}">
    <defs>
      <linearGradient id="tlFill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#e7bb69" stop-opacity=".35"/><stop offset="1" stop-color="#e7bb69" stop-opacity="0"/>
      </linearGradient>
    </defs>
    ${grid.join('')}
    <line x1="${padL}" x2="${padL}" y1="${padT}" y2="${H - padB}" class="tl-axis"/>
    <line x1="${padL}" x2="${W - padR}" y1="${H - padB}" y2="${H - padB}" class="tl-axis"/>
    <path d="${area}" fill="url(#tlFill)"/>
    <path d="${line}" class="tl-line" fill="none"/>
    ${dots}
    ${xTicks}
  </svg>`;
}

/* Playtime calendar: one cell per day for the last 52 weeks, shaded by how long was played. */
const HEAT_WEEKS = 52;
const heatLevel = (seconds) => (!seconds ? 0 : seconds < 1800 ? 1 : seconds < 3600 ? 2 : seconds < 7200 ? 3 : seconds < 14400 ? 4 : 5);
const heatDayName = new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const heatLabel = (date, seconds, played) => `${heatDayName.format(date)}: ${formatDuration(seconds)}`
  + (played ? `, ${played} ${played === 1 ? 'game' : 'games'}` : '');

function renderHeatmap() {
  const container = $('heatmap');
  if (!container) return;
  const today = dateKey();
  const stats = dayStats();
  const live = liveSecondsToday();
  const todayDate = new Date(`${today}T12:00:00`);
  // Weeks start on Monday; the last column is the current week.
  const daysFromMonday = (todayDate.getDay() + 6) % 7;
  const lastMonday = new Date(todayDate);
  lastMonday.setDate(todayDate.getDate() - daysFromMonday);
  const firstMonday = new Date(lastMonday);
  firstMonday.setDate(lastMonday.getDate() - (HEAT_WEEKS - 1) * 7);

  const cells = [];
  const months = [];
  let lastMonth = -1;
  const monthName = new Intl.DateTimeFormat('en', { month: 'short' });
  for (let w = 0; w < HEAT_WEEKS; w++) {
    const weekStart = new Date(firstMonday);
    weekStart.setDate(firstMonday.getDate() + w * 7);
    if (w === 0 || weekStart.getMonth() !== lastMonth) {
      months.push(`<span class="heat-month" style="grid-column:${w + 1}">${monthName.format(weekStart)}</span>`);
      lastMonth = weekStart.getMonth();
    }
    for (let d = 0; d < 7; d++) {
      const day = new Date(weekStart);
      day.setDate(weekStart.getDate() + d);
      const key = dateKey(day);
      if (key > today) {
        cells.push('<span class="heat-cell future" aria-hidden="true"></span>');
        continue;
      }
      const seconds = (stats.seconds.get(key) || 0) + (key === today ? live : 0);
      const played = (stats.counts.get(key) || 0) + (key === today && live ? 1 : 0);
      const label = heatLabel(day, seconds, played);
      const picked = key === currentDayKey();
      cells.push(`<button type="button" class="heat-cell lvl-${heatLevel(seconds)} ${picked ? 'selected' : ''}" data-day-key="${key}" data-heat="${key}"
        tabindex="-1" title="${esc(label)}" aria-label="${esc(label)}" aria-pressed="${picked}"></button>`);
    }
  }

  container.innerHTML = `<div class="heat-months" aria-hidden="true">${months.join('')}</div>
    <div class="heat-body">
      <div class="heat-days" aria-hidden="true"><span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span><span></span><span>Sun</span></div>
      <div class="heat-grid">${cells.join('')}</div>
    </div>`;
  // One tab stop for the whole calendar: the selected day, or today, or the first day.
  const start = container.querySelector(`[data-heat="${currentDayKey()}"]`) || container.querySelector('[data-heat]');
  if (start) start.tabIndex = 0;
}

/* ---------- playtime page ---------- */
function renderQuestLog() {
  const el = $('counterCard');
  if (!activeSession) {
    el.innerHTML = `<div class="quest-head"><h2>Quest log</h2><span class="quest-badge idle">Idle</span></div>
      <div class="quest-idle">
        <p>No quest is running.</p>
        <p class="counter-note">Start a game from Game Lord. Its time is written to the trail every minute, one save point at a time.</p>
      </div>`;
    return;
  }
  const game = games.find((g) => g.id === activeSession.gameId);
  const elapsed = liveMs();
  const intoMinute = elapsed % 60000;
  const pct = (intoMinute / 60000) * 100;
  const nextIn = Math.ceil((60000 - intoMinute) / 1000);
  const following = activeSession.phase === 'following';
  const closing = activeSession.phase === 'closing';
  const marks = activeSession.checkpoints || [];
  const waymarks = marks.length
    ? marks.slice(-10).map((t) => `<li class="waymark"><span class="waymark-stone" aria-hidden="true"></span><time datetime="${new Date(t).toISOString()}">${new Date(t).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' })}</time></li>`).join('')
    : '<li class="waymark pending"><span class="waymark-stone" aria-hidden="true"></span><span>First save point in a minute</span></li>';
  const status = following
    ? `The launcher has closed. Following <strong>${esc(activeSession.exeName || 'the game')}</strong> until it starts.`
    : closing
      ? 'Nothing from the game folder is running. Finishing the session…'
      : `Next save point in ${nextIn}s`;
  const badge = following ? ['following', 'Following launcher'] : closing ? ['closing', 'Closing'] : ['', 'Recording'];
  el.innerHTML = `<div class="quest-head"><h2>Quest log</h2>
      <span class="quest-badge ${badge[0]}">${badge[1]}</span></div>
    <div class="quest-main">
      <div class="quest-ring" style="--p:${pct.toFixed(2)}" role="img" aria-label="Time until the next save point: ${nextIn} seconds">
        <div class="quest-time" id="sessionTimerLarge">${formatTimer(elapsed)}</div>
      </div>
      <div class="quest-info">
        <div class="quest-game">${esc(game ? game.title : '')}</div>
        <p class="quest-next">${status}</p>
        <ol class="waymarks" aria-label="Save points this session">${waymarks}</ol>
        <button type="button" class="secondary-button quest-monitor" data-open-monitor>${icon('list')} Open process monitor</button>
      </div>
    </div>`;
}

function updatePlaytimeStats() {
  $('statAllTime').textContent = formatDuration(statsGames().reduce((s, g) => s + totalSeconds(g), 0));
  $('statWeek').textContent = formatDuration(getSeries(7).reduce((s, d) => s + d.seconds, 0));
  $('statToday').textContent = formatDuration(getSeries(1)[0].seconds);
}

/* ---------- day breakdown: the games played on the chosen day ---------- */
function dayRow(game, seconds, maximum) {
  const id = esc(game.id);
  const title = esc(game.title);
  return `<div class="breakdown-row day-row">
    <div class="breakdown-game">
      <div class="mini-art">${cover(game, `day-${game.id}`)}</div>
      <div><button type="button" data-details="${id}">${title}</button><p>${esc(game.genre)} · ${sourceLabel(game.source)}${game.hidden ? ' · Vault' : ''}</p></div>
    </div>
    <div class="breakdown-track"><div class="breakdown-fill" data-day-fill="${id}" style="width:${Math.max(2, seconds / maximum * 100)}%"></div></div>
    <span class="breakdown-time" data-day-total="${id}">${formatDuration(seconds)}</span>
    <button type="button" class="card-details" data-details="${id}" aria-label="Open ${title}">${icon('arrow-up-right')}</button>
  </div>`;
}

function renderDayCard() {
  const key = currentDayKey();
  const today = dateKey();
  const first = earliestPlayedKey();
  const breakdown = dayBreakdown(key);
  const maximum = Math.max(1, ...breakdown.rows.map((row) => row.seconds));

  $('dayTitle').textContent = dayTitle(key);
  const dateInput = $('dayDate');
  dateInput.max = today;
  if (dateInput.value !== key) dateInput.value = key;
  $('dayPrev').disabled = !first || key <= first;
  $('dayNext').disabled = key >= today;
  $('dayToday').hidden = key === today;
  $('dayTotal').textContent = formatDuration(breakdown.total);
  $('dayCount').textContent = breakdown.rows.length
    ? `${breakdown.rows.length} ${breakdown.rows.length === 1 ? 'game' : 'games'} played`
    : 'No games played';
  $('dayRows').innerHTML = breakdown.rows.length
    ? breakdown.rows.map((row) => dayRow(row.game, row.seconds, maximum)).join('')
    : `<div class="day-empty"><p>No games were played on this day.</p>
        <p class="counter-note">${key === today
          ? 'Start a game from Game Lord and its time will appear here while it runs.'
          : 'Pick another day in the chart above, or use the arrows.'}</p></div>`;
  markSelectedDay();
}

/** Highlight the chosen day in the charts. Called without redrawing them. */
function markSelectedDay() {
  const key = currentDayKey();
  document.querySelectorAll('#playtimePage [data-day-key]').forEach((el) => {
    const on = el.dataset.dayKey === key;
    el.classList.toggle('selected', on);
    const button = el.matches('button, [role="button"]') ? el : el.querySelector('button, [role="button"]');
    if (button) button.setAttribute('aria-pressed', String(on));
  });
}

/** While a session runs, refresh today's numbers in place so nothing loses focus or hover. */
function updateDayLive() {
  const today = dateKey();
  // The calendar's last cell follows the running session too.
  const cell = document.querySelector(`#heatmap [data-heat="${today}"]`);
  if (cell) {
    const stats = dayStats();
    const live = liveSecondsToday();
    const seconds = (stats.seconds.get(today) || 0) + live;
    const played = (stats.counts.get(today) || 0) + (live ? 1 : 0);
    const label = heatLabel(new Date(`${today}T12:00:00`), seconds, played);
    cell.className = `heat-cell lvl-${heatLevel(seconds)}${today === currentDayKey() ? ' selected' : ''}`;
    cell.setAttribute('title', label);
    cell.setAttribute('aria-label', label);
  }
  const key = currentDayKey();
  if (key !== today) return; // only today's numbers move while a game runs
  const breakdown = dayBreakdown(key);
  const shown = new Map([...document.querySelectorAll('#dayRows [data-day-total]')].map((el) => [el.dataset.dayTotal, el]));
  if (shown.size !== breakdown.rows.length) { renderDayCard(); return; }
  $('dayTotal').textContent = formatDuration(breakdown.total);
  $('dayCount').textContent = `${breakdown.rows.length} ${breakdown.rows.length === 1 ? 'game' : 'games'} played`;
  const maximum = Math.max(1, ...breakdown.rows.map((row) => row.seconds));
  breakdown.rows.forEach((row) => {
    const el = shown.get(row.game.id);
    if (!el) { renderDayCard(); return; }
    el.textContent = formatDuration(row.seconds);
    const fill = document.querySelector(`#dayRows [data-day-fill="${CSS.escape(row.game.id)}"]`);
    if (fill) fill.style.width = `${Math.max(2, row.seconds / maximum * 100)}%`;
  });
}

function announceDay() {
  const key = currentDayKey();
  const breakdown = dayBreakdown(key);
  $('dayLive').textContent = `${dayTitle(key)}: ${formatDuration(breakdown.total)} across `
    + `${breakdown.rows.length} ${breakdown.rows.length === 1 ? 'game' : 'games'}.`;
}

function scrollDayCardIntoView() {
  const card = $('dayCard');
  if (card) card.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
}

/** Show one day in the breakdown. Picking a day in a chart jumps to the card. */
function selectDay(key, { focusTitle = false, scroll = false } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key || ''))) return;
  const today = dateKey();
  state.dayKey = key >= today ? null : key;
  if (state.route !== 'playtime') navigate('playtime');
  else renderDayCard();
  announceDay();
  if (scroll) scrollDayCardIntoView();
  if (focusTitle) $('dayTitle').focus({ preventScroll: true });
}

function shiftDay(delta) {
  const d = new Date(`${currentDayKey()}T12:00:00`);
  d.setDate(d.getDate() + delta);
  const next = dateKey(d);
  const first = earliestPlayedKey();
  if (delta < 0 && first && next < first) return; // nothing was recorded before that day
  selectDay(next);
}

/* ---------- playtime editor: add, change or clear one day for one game ---------- */
function fillTimeFields() {
  const game = games.find((g) => g.id === $('timeGame').value);
  const key = $('timeDate').value;
  const seconds = game && /^\d{4}-\d{2}-\d{2}$/.test(key) ? (game.history[key] || 0) : 0;
  $('timeHours').value = String(Math.floor(seconds / 3600));
  $('timeMinutes').value = String(Math.floor((seconds % 3600) / 60));
  $('timeHint').textContent = seconds > 0
    ? `Recorded for this day: ${formatDuration(seconds)}. Saving replaces it.`
    : 'Nothing recorded for this day yet.';
  $('timeClear').hidden = !(seconds > 0);
}

function openTimeEditor({ gameId = null, key = null } = {}) {
  const list = statsGames();
  if (!list.length) {
    showToast('Add a game first.', true);
    return;
  }
  const sorted = list.slice().sort((a, b) => a.title.localeCompare(b.title));
  $('timeGame').innerHTML = sorted.map((g) => `<option value="${esc(g.id)}">${esc(g.title)}${g.hidden ? ' (Vault)' : ''}</option>`).join('');
  const fallback = list.slice().sort((a, b) => totalSeconds(b) - totalSeconds(a))[0];
  const chosen = gameId && list.some((g) => g.id === gameId) ? gameId : (fallback ? fallback.id : list[0].id);
  $('timeGame').value = chosen;
  const day = key || currentDayKey();
  $('timeDate').max = dateKey();
  $('timeDate').value = day;
  $('timeError').hidden = true;
  $('timeTitle').textContent = 'Add or edit playtime';
  fillTimeFields();
  openLayer('timeLayer');
}

async function saveDayPlaytime(seconds) {
  const id = $('timeGame').value;
  const key = $('timeDate').value;
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
  try {
    await api.setDayPlaytime(id, key, seconds);
    closeLayer('timeLayer');
    const today = dateKey();
    state.dayKey = key >= today ? null : key; // show the day that was just edited
    games = await api.getGames();
    refreshViews();
    showToast(seconds > 0 ? `Playtime saved: ${formatDuration(seconds)}` : 'Playtime cleared for that day');
  } catch (err) {
    $('timeError').textContent = errorText(err);
    $('timeError').hidden = false;
  }
}

function submitTime(event) {
  event.preventDefault();
  const hours = clamp(Math.round(Number($('timeHours').value) || 0), 0, 24);
  const minutes = clamp(Math.round(Number($('timeMinutes').value) || 0), 0, 59);
  saveDayPlaytime(hours * 3600 + minutes * 60);
}

function renderStatsToolbar() {
  const hidden = vaultGames().length;
  $('statsScope').textContent = state.statsUnlocked
    ? 'Showing every game, including the hidden ones.'
    : hidden
      ? `${hidden} hidden ${hidden === 1 ? 'game is' : 'games are'} left out. Unlock to include ${hidden === 1 ? 'it' : 'them'}.`
      : 'Showing all of your games.';
  $('statsUnlockText').textContent = state.statsUnlocked ? 'Lock' : 'Unlock';
  $('statsUnlock').querySelector('use').setAttribute('href', state.statsUnlocked ? '#i-lock' : '#i-unlock');
}

function renderBreakdown() {
  const list = statsGames();
  const sorted = [...list].sort((a, b) => totalSeconds(b) - totalSeconds(a));
  const maximum = Math.max(1, ...sorted.map(totalSeconds));
  $('gameBreakdown').innerHTML = sorted.length ? sorted.map((game) => `<div class="breakdown-row">
    <div class="breakdown-game">
      <div class="mini-art">${cover(game, `mini-${game.id}`)}</div>
      <div><button type="button" data-details="${esc(game.id)}">${esc(game.title)}</button><p>${esc(game.genre)} · ${sourceLabel(game.source)}${game.hidden ? ' · Vault' : ''}</p></div>
    </div>
    <div class="breakdown-track"><div class="breakdown-fill" style="width:${totalSeconds(game) / maximum * 100}%"></div></div>
    <span class="breakdown-time" data-game-total="${esc(game.id)}">${formatDuration(totalSeconds(game))}</span>
    <button type="button" class="card-details" data-details="${esc(game.id)}" aria-label="Open ${esc(game.title)}">${icon('arrow-up-right')}</button>
  </div>`).join('') : '<p class="counter-note">No games to show yet. Playtime appears here once you play a game.</p>';
}

function renderPlaytime() {
  renderStatsToolbar();
  updatePlaytimeStats();
  const days = chartRangeDays();
  renderChart('collectionChart', { days });
  const total = getSeries(days).reduce((s, d) => s + d.seconds, 0);
  $('chartSubtitle').textContent = `Last ${days} days · ${formatDuration(total)} total`;
  renderTimeline();
  document.querySelectorAll('[data-chart-days]').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.chartDays) === state.chartDays));
  renderDayCard();
  renderHeatmap();
  renderQuestLog();
  renderBreakdown();
}

/* ---------- routing ---------- */
const pageInfo = {
  home: { title: 'The Game Kingdom', subtitle: 'A place for every world worth playing.', eyebrow: 'GAME ARCHIVE' },
  games: { title: 'All games', subtitle: 'Browse, search, and filter the complete collection.', eyebrow: 'THE ARCHIVE' },
  favorites: { title: 'Favorites', subtitle: 'The worlds worth coming back to.', eyebrow: 'FAVORITE GAMES' },
  playtime: { title: 'Playtime', subtitle: 'A clearer view of time spent in every world.', eyebrow: 'ACTIVITY' },
  vault: { title: 'Vault', subtitle: 'Games kept out of sight, behind your PIN.', eyebrow: 'PRIVATE' }
};

function routeFromHash() {
  const r = location.hash.replace('#', '');
  return VALID_ROUTES.includes(r) ? r : 'home';
}

function renderTagNav() {
  syncGenreOptions();
  document.querySelectorAll('[data-genre-count]').forEach((el) => {
    el.textContent = String(visibleGames().filter((g) => g.genre === el.dataset.genreCount).length);
  });
  document.querySelectorAll('[data-collection]').forEach((b) => {
    b.classList.toggle('active', state.route === 'games' && state.libraryGenre === b.dataset.collection);
  });
  const counts = new Map();
  visibleGames().forEach((g) => g.tags.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  $('tagSection').hidden = counts.size === 0;
  $('tagNav').innerHTML = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([tag, n]) => `<button type="button" class="genre-pick ${state.libraryTag === tag && state.route === 'games' ? 'active' : ''}" data-tag="${esc(tag)}"><span class="category-dot violet-dot"></span> ${esc(tag)} <span class="nav-count">${n}</span></button>`)
    .join('');
}

function renderRoute() {
  const info = pageInfo[state.route];
  $('pageTitle').textContent = info.title;
  $('pageSubtitle').textContent = info.subtitle;
  $('pageEyebrow').textContent = info.eyebrow;
  $('pageAction').innerHTML = state.route === 'playtime'
    ? `${icon('grid')} Browse games`
    : state.route === 'vault' ? `${icon('lock')} Lock vault` : `${icon('plus')} Add game`;

  $('homePage').hidden = state.route !== 'home';
  $('libraryPage').hidden = state.route !== 'games' && state.route !== 'favorites';
  $('playtimePage').hidden = state.route !== 'playtime';
  $('vaultPage').hidden = state.route !== 'vault';

  const visibleCount = visibleGames().length;
  $('allCount').textContent = visibleCount;
  $('favoriteCount').textContent = favoriteGames().length;
  $('vaultCount').hidden = !state.vaultUnlocked;
  $('vaultCount').textContent = vaultGames().length;
  $('lockNow').hidden = !(state.vaultUnlocked || state.statsUnlocked);
  $('libraryStatus').value = state.libraryStatus;

  document.querySelectorAll('[data-route]').forEach((b) => {
    const active = b.dataset.route === state.route;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });

  renderTagNav();
  refreshStats();
  if (state.route === 'home') renderHome();
  else if (state.route === 'playtime') renderPlaytime();
  else if (state.route === 'vault') renderVault();
  else renderLibrary();
  updateSessionUI();
}

/* Each page slides and fades in when you move to it. */
function animatePage(route) {
  const el = $(PAGE_FOR_ROUTE[route]);
  if (!el) return;
  el.classList.remove('page-enter');
  void el.offsetWidth; // restart the animation
  el.classList.add('page-enter');
}

function navigate(route) {
  if (!VALID_ROUTES.includes(route)) return;
  if (route === 'vault' && !state.vaultUnlocked) {
    requestAccess('vault');
    return;
  }
  const changed = route !== state.route;
  $('openSettings').classList.remove('active');
  // Multi-select belongs to the library pages: leaving them ends it.
  if (route !== 'games' && route !== 'favorites') {
    state.selectMode = false;
    state.selected.clear();
  }
  state.route = route;
  if (location.hash !== `#${route}`) location.hash = route;
  window.scrollTo({ top: 0, behavior: 'auto' });
  renderRoute();
  if (changed) animatePage(route);
}

/* ---------- layers: fade in and out, keep keyboard focus inside ---------- */
const layerStack = [];
const returnFocusTo = new Map();

function focusablesIn(el) {
  return [...el.querySelectorAll('button:not([disabled]), input:not([disabled]), select, textarea, a[href], [tabindex]:not([tabindex="-1"])')]
    .filter((node) => node.offsetParent !== null || node === document.activeElement);
}

function openLayer(id) {
  const el = $(id);
  if (!layerStack.includes(id)) {
    layerStack.push(id);
    returnFocusTo.set(id, document.activeElement);
  }
  el.hidden = false;
  // Two frames so the browser paints the hidden state before the fade starts.
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('is-open')));
  setTimeout(() => {
    const target = el.querySelector('[data-autofocus], input:not([type="hidden"]), textarea, select') || focusablesIn(el)[0];
    if (target && target.focus) target.focus();
  }, 60);
}

function closeLayer(id) {
  const el = $(id);
  if (el.hidden) return;
  el.classList.remove('is-open');
  const at = layerStack.indexOf(id);
  if (at >= 0) layerStack.splice(at, 1);
  if (id === 'gameLayer') currentGameId = null;
  const back = returnFocusTo.get(id);
  returnFocusTo.delete(id);
  // Hand focus back without the focus ring, so no blue outline is left on the page behind.
  if (back && document.contains(back) && back.focus) {
    try { back.focus({ preventScroll: true, focusVisible: false }); } catch { back.focus({ preventScroll: true }); }
  }
  setTimeout(() => { if (!el.classList.contains('is-open')) el.hidden = true; }, 240);
}

function topLayer() {
  return layerStack.length ? layerStack[layerStack.length - 1] : null;
}

/* ---------- game detail ---------- */
function detailExtras(game) {
  const stars = game.rating ? '★'.repeat(game.rating) + '☆'.repeat(5 - game.rating) : 'Not rated';
  const tags = game.tags.length
    ? game.tags.map((t) => `<span class="tag-chip">${esc(t)}</span>`).join('')
    : '<span class="muted-text">No tags</span>';
  const notes = game.notes ? `<p class="detail-notes">${esc(game.notes)}</p>` : '<p class="muted-text">No notes yet.</p>';
  return `<div class="detail-extras">
    <div class="extra-row"><span class="small-label">YOUR RATING</span><span class="stars" aria-label="${game.rating} of 5 stars">${stars}</span></div>
    <div class="extra-row"><span class="small-label">TAGS</span><div class="tag-list">${tags}</div></div>
    <div class="extra-row"><span class="small-label">NOTES</span>${notes}</div>
  </div>`;
}

function renderGameDetail(id) {
  const game = games.find((g) => g.id === id);
  if (!game) return;
  const hasExe = Boolean(game.installPath);
  const running = activeSession && activeSession.gameId === game.id;
  $('gameDetail').innerHTML = `
    <div class="detail-cover">${cover(game, `detail-${game.id}`, 'cover-art', true)}
      <button type="button" class="dialog-close" data-close="gameLayer" aria-label="Close game">${icon('close')}</button>
    </div>
    <div class="detail-content">
      <div class="detail-head">
        <div class="detail-pfp">${game.pfpUrl ? imgHtml(game.pfpUrl, 'pfp-img', game.pfpFocus) : ''}</div>
        <div class="detail-head-text">
          <div class="detail-tags"><span>${esc(game.genre)}</span><span>·</span><span class="${game.source}">${sourceLabel(game.source)} game</span>${game.hidden ? '<span class="vault-tag">In the Vault</span>' : ''}</div>
        </div>
      </div>
      <h2 id="detailTitle">${esc(game.title)}</h2>
      <p class="detail-description">${esc(game.description)}</p>
      ${detailExtras(game)}
      <div class="detail-stats">
        <div><small>TOTAL PLAYTIME</small><strong data-game-total="${esc(game.id)}">${formatDuration(totalSeconds(game))}</strong></div>
        <div><small>SOURCE</small><strong>${sourceLabel(game.source)}</strong></div>
        <div><small>LAST PLAYED</small><strong>${lastPlayedLabel(game).replace('Last played ', '')}</strong></div>
      </div>
      ${hasExe ? `<p class="detail-path">Executable: ${esc(game.installPath)}</p>` : '<p class="launch-note">No executable set yet. Choose one with Edit to enable Play.</p>'}
      <section class="detail-session">
        <div class="detail-session-heading"><span class="small-label">AUTOMATIC SESSION</span>
          <span class="counter-status" id="detailStatus">${running ? 'Tracking' : 'Idle'}</span></div>
        <div class="detail-session-main">
          <div class="detail-timer" id="detailSessionTimer">${running ? formatTimer(liveMs()) : '00:00:00'}</div>
          <p class="detail-session-note">Playtime is recorded while the game runs, and saved every minute.</p>
        </div>
      </section>
      <div class="detail-chart-heading"><h3>Daily playtime</h3>
        <div class="segmented" aria-label="Game chart period">
          <button type="button" class="${state.detailChartDays === 7 ? 'active' : ''}" data-detail-chart-days="7">7 days</button>
          <button type="button" class="${state.detailChartDays === 30 ? 'active' : ''}" data-detail-chart-days="30">30 days</button>
          <button type="button" class="${state.detailChartDays === 0 ? 'active' : ''}" data-detail-chart-days="0">All time</button>
        </div>
      </div>
      <div id="detailChart"></div>
      <section class="detail-sessions" id="detailSessions" aria-label="Saved sessions"></section>
      <div class="detail-actions">
        <button type="button" class="secondary-button" data-edit="${esc(game.id)}">${icon('edit')} Edit</button>
        <button type="button" class="secondary-button" data-favorite="${esc(game.id)}">${icon('heart')} ${game.favorite ? 'Unfavorite' : 'Favorite'}</button>
        <button type="button" class="secondary-button" data-time-game="${esc(game.id)}">${icon('clock')} Adjust playtime</button>
        ${game.source === 'imported' ? `<button type="button" class="secondary-button danger" data-remove="${esc(game.id)}">${icon('trash')} Remove</button>` : ''}
        <button type="button" class="primary-button" data-launch="${esc(game.id)}" ${hasExe ? '' : 'disabled style="opacity:.5"'}>${icon('play')} Play</button>
      </div>
    </div>`;
  renderChart('detailChart', { days: state.detailChartDays, gameId: id });
  renderSessions(id);
}

/* ---------- saved sessions (from the main process, loaded when the detail opens) ---------- */
const formatMemory = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

function sparkline(values) {
  if (!values.length) return '<svg class="session-spark" viewBox="0 0 120 26" aria-hidden="true"></svg>';
  const top = Math.max(100, ...values);
  const points = values
    .map((v, i) => `${values.length === 1 ? 60 : ((i / (values.length - 1)) * 120).toFixed(1)},${(26 - (Math.min(v, top) / top) * 26).toFixed(1)}`)
    .join(' ');
  return `<svg class="session-spark" viewBox="0 0 120 26" preserveAspectRatio="none" aria-hidden="true"><polyline points="${points}"/></svg>`;
}

function renderSessionList(el, log) {
  const sessions = (log || [])
    .filter((s) => s && Number.isFinite(Number(s.start)))
    .sort((a, b) => Number(b.start) - Number(a.start));
  if (!sessions.length) {
    el.innerHTML = `<div class="small-label">SAVED SESSIONS</div>
      <p class="counter-note">No finished sessions yet. A session is saved when the game closes.</p>`;
    return;
  }
  const shown = state.showAllSessions ? sessions : sessions.slice(0, 8);
  const rows = shown.map((s) => {
    const start = new Date(s.start || 0);
    const end = new Date(s.end || s.start || 0);
    const secs = Math.max(0, Math.round(((s.end || s.start || 0) - (s.start || 0)) / 1000));
    const minutes = Array.isArray(s.minutes) ? s.minutes : [];
    const avg = minutes.length ? minutes.reduce((t, m) => t + (Number(m.avgCpu) || 0), 0) / minutes.length : 0;
    const peakMem = minutes.reduce((t, m) => Math.max(t, Number(m.peakMemMB) || 0), 0);
    const time = (d) => d.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' });
    return `<li class="session-row">
      <div class="session-when"><strong>${esc(start.toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' }))}</strong>
        <span>${esc(time(start))} – ${esc(time(end))}</span></div>
      <div class="session-graph">${sparkline(minutes.map((m) => Number(m.avgCpu) || 0))}</div>
      <div class="session-meta"><span>${minutes.length ? `avg ${avg.toFixed(0)}% CPU` : 'no CPU samples'}</span>
        <span>${peakMem ? `peak ${formatMemory(peakMem)}` : ''}</span></div>
      <span class="session-time">${formatDuration(secs)}</span>
    </li>`;
  }).join('');
  const more = sessions.length > 8
    ? `<button type="button" class="text-button session-more" data-sessions-more>${state.showAllSessions ? 'Show fewer' : `Show all ${sessions.length} sessions`}</button>`
    : '';
  el.innerHTML = `<div class="small-label">SAVED SESSIONS</div>
    <ol class="session-list">${rows}</ol>${more}
    <p class="counter-note">Per-minute CPU and memory are kept for the last 40 sessions.</p>`;
}

async function renderSessions(id) {
  const el = $('detailSessions');
  if (!el) return;
  let log = state.sessionLogs.get(id);
  if (!log) {
    try { log = await api.getGameSessions(id); } catch { log = []; }
    state.sessionLogs.set(id, log || []);
  }
  if (currentGameId !== id || !el.isConnected) return;
  renderSessionList(el, log || []);
}

function openDetails(id) {
  if (!games.some((g) => g.id === id)) return;
  currentGameId = id;
  renderGameDetail(id);
  openLayer('gameLayer');
}

/* ---------- live session ---------- */
function updateSessionUI() {
  $('liveSession').hidden = !activeSession;
  if (activeSession) {
    const game = games.find((g) => g.id === activeSession.gameId);
    $('liveSessionName').textContent = game ? game.title : '';
    $('liveSessionTime').textContent = formatTimer(liveMs());
  }
  document.querySelectorAll('[data-game-total]').forEach((el) => {
    const game = games.find((g) => g.id === el.dataset.gameTotal);
    if (game) el.textContent = formatDuration(totalSeconds(game));
  });
  if (state.route === 'playtime') {
    updatePlaytimeStats();
    renderQuestLog();
    updateDayLive();
  }
  if ($('detailSessionTimer') && $('detailStatus') && currentGameId) {
    const running = activeSession && activeSession.gameId === currentGameId;
    $('detailSessionTimer').textContent = running ? formatTimer(liveMs()) : '00:00:00';
    $('detailStatus').textContent = running
      ? ({ following: 'Following launcher', closing: 'Closing session' }[activeSession.phase] || 'Tracking')
      : 'Idle';
  }
}

/* ---------- data refresh ---------- */
function refreshViews() {
  renderRoute();
  if (currentGameId && !$('gameLayer').hidden) renderGameDetail(currentGameId);
}

async function reload() {
  const setup = await api.getSetupState();
  if (!setup.configured) {
    $('setupWarning').hidden = !setup.missing;
    $('setupWarning').textContent = setup.missing
      ? 'The Game folder you used last time could not be found. It may have been moved or deleted. Choose its location again, or pick a new one.'
      : '';
    openLayer('setupLayer');
    games = [];
    activeSession = null;
    refreshViews();
    return;
  }
  closeLayer('setupLayer');
  try { customGenres = await api.getCustomGenres(); } catch { customGenres = []; }
  buildGenreList();
  games = await api.getGames();
  activeSession = await api.getActiveSession();
  await refreshProblems();
  refreshViews();
  if (libraryProblems.length) {
    showToast(`${libraryProblems.length} game ${libraryProblems.length === 1 ? 'folder' : 'folders'} could not be read. See Settings.`, true);
  }
}

async function chooseGamesLocation() {
  try {
    const result = await api.chooseGamesLocation();
    if (result.cancelled) return false;
    await reload();
    if (result.existed && result.recovered > 0) {
      showToast(`Restored ${result.recovered} ${result.recovered === 1 ? 'game' : 'games'} from your Game folder`);
    } else if (result.existed) {
      showToast('Using your existing Game folder');
    } else {
      showToast('Game folder created');
    }
    return true;
  } catch (err) {
    $('setupError').textContent = errorText(err);
    $('setupError').hidden = false;
    showToast(errorText(err), true);
    return false;
  }
}

function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  $('toastText').textContent = message;
  $('toast').classList.toggle('error', isError);
  $('toast').classList.add('visible');
  toastTimer = setTimeout(() => $('toast').classList.remove('visible'), 3200);
}

async function toggleFavorite(id) {
  const game = games.find((g) => g.id === id);
  if (!game) return;
  const next = !game.favorite;
  await api.setFavorite(id, next);
  game.favorite = next;
  refreshViews();
  showToast(`${game.title} ${next ? 'added to' : 'removed from'} favorites`);
}

async function launch(id) {
  const game = games.find((g) => g.id === id);
  if (!game) return;
  if (activeSession) {
    showToast('A game is already running. Close it first.', true);
    return;
  }
  const result = await api.launchGame(id);
  if (!result.launched) {
    showToast(result.error || 'Could not launch this game.', true);
    return;
  }
  activeSession = await api.getActiveSession() || { gameId: id, startedAt: Date.now(), phase: 'running', checkpoints: [] };
  closeLayer('gameLayer');
  refreshViews();
  showToast(`${game.title} launched. The quest log is recording.`);
  if (monitorAuto()) {
    try { await api.openMonitor(); } catch { /* the monitor is optional */ }
  }
}

/* ---------- confirm ---------- */
let confirmResolve = null;

function confirmDialog({ title, text, okLabel }) {
  if (confirmResolve) settleConfirm(false); // one question at a time
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmOk').textContent = okLabel;
  openLayer('confirmLayer');
  return new Promise((resolve) => { confirmResolve = resolve; });
}

function settleConfirm(value) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  closeLayer('confirmLayer');
  resolve(value);
}

async function removeGame(id) {
  const game = games.find((g) => g.id === id);
  if (!game) return;
  const ok = await confirmDialog({
    title: `Remove “${game.title}”?`,
    text: 'Its folder in the Game folder, including its pictures and playtime history, will be deleted. This cannot be undone.',
    okLabel: 'Remove'
  });
  if (!ok) return;
  await api.removeGame(id);
  closeLayer('gameLayer');
  games = await api.getGames();
  refreshViews();
  refreshProblems();
  showToast(`${game.title} removed`);
}

/* ---------- PIN: opens the Vault, or shows hidden games in playtime ---------- */
let pinPurpose = null;
let pinMode = null;

async function requestAccess(purpose) {
  try {
    const st = await api.getVaultState();
    openPin(st.hasPin ? 'unlock' : 'create', purpose);
  } catch (err) {
    showToast(errorText(err), true);
  }
}

function openPin(mode, purpose) {
  pinMode = mode;
  pinPurpose = purpose;
  const vault = purpose === 'vault';
  $('pinEyebrow').textContent = vault ? 'Vault' : 'Playtime';
  $('pinTitle').textContent = mode === 'create'
    ? 'Create a PIN'
    : (vault ? 'Enter your PIN to open the Vault' : 'Enter your PIN to show hidden games');
  $('pinText').textContent = mode === 'create'
    ? 'Use 4 to 8 digits. The app has no reset, so remember it. If you forget it, you can delete vault.json in your Game folder and create a new PIN. Hidden games stay hidden either way.'
    : (vault ? 'The Vault stays open until you close the app or press Lock.' : 'Hidden games are included until you press Lock.');
  $('pinSubmit').textContent = mode === 'create' ? 'Create PIN' : 'Unlock';
  $('pinConfirmRow').hidden = mode !== 'create';
  $('pinInput').value = '';
  $('pinConfirm').value = '';
  $('pinError').hidden = true;
  openLayer('pinLayer');
}

function pinFail(message) {
  $('pinError').textContent = message;
  $('pinError').hidden = false;
}

async function submitPin(event) {
  event.preventDefault();
  const pin = $('pinInput').value.trim();
  if (!/^\d{4,8}$/.test(pin)) return pinFail('Use 4 to 8 digits.');
  try {
    if (pinMode === 'create') {
      if (pin !== $('pinConfirm').value.trim()) return pinFail('The two PINs do not match.');
      await api.createVaultPin(pin);
    } else if (!(await api.checkVaultPin(pin))) {
      return pinFail('That PIN is not right.');
    }
    const purpose = pinPurpose;
    closeLayer('pinLayer');
    lastActivity = Date.now();
    if (purpose === 'vault') {
      state.vaultUnlocked = true;
      navigate('vault');
      showToast('Vault unlocked');
    } else {
      state.statsUnlocked = true;
      renderRoute();
      showToast('Hidden games are included in playtime');
    }
  } catch (err) {
    pinFail(errorText(err));
  }
}

function lockEverything(message = 'Vault and hidden games are locked') {
  const wasLocked = !state.vaultUnlocked && !state.statsUnlocked;
  state.vaultUnlocked = false;
  state.statsUnlocked = false;
  if (state.route === 'vault') navigate('home');
  else refreshViews();
  if (!wasLocked) showToast(message);
}

/* ---------- auto-lock: the Vault locks after a few minutes without use, unless a session is recording ---------- */
const AUTO_LOCK_KEY = 'vaultAutoLockMinutes';
const AUTO_LOCK_CHOICES = [3, 4, 5];
const autoLockMinutes = () => {
  const saved = Number(localStorage.getItem(AUTO_LOCK_KEY));
  return AUTO_LOCK_CHOICES.includes(saved) ? saved : 3;
};
let lastActivity = Date.now();
['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'].forEach((type) =>
  document.addEventListener(type, () => { lastActivity = Date.now(); }, { capture: true, passive: true }));

setInterval(() => {
  if (!state.vaultUnlocked && !state.statsUnlocked) return;
  if (activeSession) { lastActivity = Date.now(); return; } // recording: never lock, the clock restarts when it ends
  const minutes = autoLockMinutes();
  if (Date.now() - lastActivity >= minutes * 60000) {
    lockEverything(`Locked after ${minutes} minutes without activity`);
  }
}, 5000);

/* ---------- add / edit window ---------- */
const editState = {
  mode: 'add', id: null,
  pfp: undefined, bg: undefined,        // undefined = unchanged, null = remove, string = new file
  pfpPreview: null, bgPreview: null,
  bgFocus: { ...DEFAULT_FOCUS }, pfpFocus: { ...DEFAULT_FOCUS },
  adjust: 'bg'
};

const focusOf = (which) => (which === 'bg' ? editState.bgFocus : editState.pfpFocus);

function syncAdjustPanel() {
  const hasAny = Boolean(editState.bgPreview || editState.pfpPreview);
  $('adjustPanel').hidden = !hasAny;
  document.querySelectorAll('[data-adjust]').forEach((b) => {
    const on = b.dataset.adjust === editState.adjust;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
    if (b.dataset.adjust === 'pfp') b.disabled = !editState.pfpPreview;
    if (b.dataset.adjust === 'bg') b.disabled = !editState.bgPreview;
  });
  const f = focusOf(editState.adjust);
  $('editZoom').value = String(f.zoom);
  $('zoomOut').textContent = `${f.zoom.toFixed(2)}×`;
}

function previewRefresh() {
  const title = $('editName').value.trim() || 'Game name';
  $('previewTitle').textContent = title;
  $('previewCover').innerHTML = editState.bgPreview
    ? imgHtml(editState.bgPreview, 'preview-img', editState.bgFocus)
    : artwork($('editTheme').value, 'preview-art', 'preview-art-svg');
  $('previewPfp').innerHTML = editState.pfpPreview
    ? imgHtml(editState.pfpPreview, 'pfp-img', editState.pfpFocus)
    : icon('image');
  const hasExe = /\.exe$/i.test($('editPath').value.trim());
  $('useExeIcon').hidden = !(editState.mode === 'edit' && hasExe);
  $('mediaHint').textContent = editState.mode === 'edit'
    ? 'Without a picture, the icon from the game’s executable is used.'
    : 'If you don’t choose a picture, the icon from the executable is used.';
  syncAdjustPanel();
}

function openEditor(mode, id = null) {
  editState.mode = mode;
  editState.id = id;
  editState.pfp = undefined;
  editState.bg = undefined;
  editState.adjust = 'bg';

  const game = mode === 'edit' ? games.find((g) => g.id === id) : null;
  $('editForm').reset();
  syncGenreOptions();
  $('editEyebrow').textContent = mode === 'edit' ? 'Game settings' : 'Expand the archive';
  $('editTitle').textContent = mode === 'edit' ? `Edit ${game ? game.title : 'game'}` : 'Add a game';
  $('editSubmitText').textContent = mode === 'edit' ? 'Save changes' : 'Add game';
  $('editName').value = game ? game.title : '';
  $('editGenre').value = game ? game.genre : 'RPG';
  if (!$('editGenre').value) $('editGenre').value = 'Adventure';
  $('editNewGenre').value = '';
  syncNewGenre();
  $('editStatus').value = game ? (game.status || 'none') : 'none';
  $('editTheme').value = game ? game.theme : 'neon';
  $('editPath').value = game ? game.installPath : '';
  $('editDescription').value = game ? game.description : '';
  $('editRating').value = String(game ? game.rating : 0);
  $('editTags').value = game ? game.tags.join(', ') : '';
  $('editNotes').value = game ? game.notes : '';
  $('editHidden').checked = game ? game.hidden : false;
  $('editLauncher').checked = game ? Boolean(game.launcher) : false;
  editState.extraPaths = game && Array.isArray(game.extraPaths) ? game.extraPaths.slice() : [];
  syncExtraPaths();
  editState.pfpPreview = game && game.pfpUrl ? game.pfpUrl : null;
  editState.bgPreview = game && game.backgroundUrl ? game.backgroundUrl : null;
  editState.bgFocus = { ...DEFAULT_FOCUS, ...(game ? game.bgFocus : {}) };
  editState.pfpFocus = { ...DEFAULT_FOCUS, ...(game ? game.pfpFocus : {}) };
  $('editName').setCustomValidity('');
  previewRefresh();
  openLayer('editLayer');
}

async function pickImageInto(which) {
  const p = await api.pickImage();
  if (!p) return;
  if (which === 'pfp') {
    editState.pfp = p;
    editState.pfpPreview = fileUrl(p);
    editState.pfpFocus = { ...DEFAULT_FOCUS };
  } else {
    editState.bg = p;
    editState.bgPreview = fileUrl(p);
    editState.bgFocus = { ...DEFAULT_FOCUS };
  }
  editState.adjust = which;
  previewRefresh();
}

function clearImages() {
  editState.pfp = null;
  editState.bg = null;
  editState.pfpPreview = null;
  editState.bgPreview = null;
  editState.pfpFocus = { ...DEFAULT_FOCUS };
  editState.bgFocus = { ...DEFAULT_FOCUS };
  previewRefresh();
}

async function useExeIcon() {
  if (editState.mode !== 'edit') return;
  try {
    const updated = await api.extractExeIcon(editState.id);
    editState.pfp = undefined;
    editState.pfpPreview = updated.pfpUrl;
    editState.pfpFocus = { ...DEFAULT_FOCUS };
    previewRefresh();
    showToast('Icon taken from the executable');
  } catch (err) {
    showToast(errorText(err), true);
  }
}

/* Drag the preview to choose which part of the picture shows. */
function enableDrag(el, which) {
  let drag = null;
  el.addEventListener('pointerdown', (e) => {
    const src = which === 'bg' ? editState.bgPreview : editState.pfpPreview;
    if (!src) return;
    drag = { x: e.clientX, y: e.clientY, start: { ...focusOf(which) }, width: el.getBoundingClientRect().width };
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    editState.adjust = which;
    syncAdjustPanel();
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const f = focusOf(which);
    const dx = (e.clientX - drag.x) / drag.width * 100 / f.zoom;
    const dy = (e.clientY - drag.y) / drag.width * 100 / f.zoom;
    f.x = clamp(drag.start.x - dx, 0, 100);
    f.y = clamp(drag.start.y - dy, 0, 100);
    previewRefresh();
  });
  const end = () => {
    drag = null;
    el.classList.remove('dragging');
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

function parseTags(text) {
  return String(text).split(',').map((t) => t.trim()).filter(Boolean);
}

async function submitEditor(event) {
  event.preventDefault();
  const title = $('editName').value.trim();
  if (!title) {
    $('editName').setCustomValidity('Please enter a game name.');
    $('editName').reportValidity();
    return;
  }
  // "+ New genre…" in the select turns into a real custom genre before the game is saved.
  let genre = $('editGenre').value;
  if (genre === '__new') {
    const typed = $('editNewGenre').value.trim();
    if (!typed) {
      $('editNewGenre').focus();
      showToast('Type a name for the new genre.', true);
      return;
    }
    try {
      const list = await api.setCustomGenres([...customGenres, typed]);
      customGenres = list;
      buildGenreList();
      genre = list.find((g) => g.toLowerCase() === typed.toLowerCase()) || typed;
      renderCustomGenres();
    } catch (err) {
      showToast(errorText(err), true);
      return;
    }
  }
  const fields = {
    title,
    genre,
    status: $('editStatus').value,
    theme: $('editTheme').value,
    installPath: $('editPath').value.trim(),
    description: $('editDescription').value.trim(),
    rating: Number($('editRating').value),
    tags: parseTags($('editTags').value),
    notes: $('editNotes').value.trim(),
    hidden: $('editHidden').checked,
    launcher: $('editLauncher').checked,
    extraPaths: $('editLauncher').checked ? editState.extraPaths.slice() : [],
    bgFocus: editState.bgFocus,
    pfpFocus: editState.pfpFocus
  };
  try {
    if (editState.mode === 'add') {
      const created = await api.addGame({
        ...fields,
        pfpSrc: editState.pfp || null,
        backgroundSrc: editState.bg || null
      });
      closeLayer('editLayer');
      games = await api.getGames();
      if (created.duplicate) {
        refreshViews();
        showToast(`“${created.game.title}” is already in your library`);
        if (!created.game.hidden) openDetails(created.game.id);
        return;
      }
      navigate(created.hidden ? 'vault' : 'games');
      showToast(created.hidden ? `${created.title} is hidden in the Vault` : `${created.title} added to your Game folder`);
    } else {
      if (editState.pfp !== undefined) fields.pfpSrc = editState.pfp;
      if (editState.bg !== undefined) fields.backgroundSrc = editState.bg;
      await api.updateGame(editState.id, fields);
      closeLayer('editLayer');
      games = await api.getGames();
      refreshViews();
      showToast(`${title} saved`);
    }
  } catch (err) {
    showToast(errorText(err), true);
  }
}

/* ---------- settings ---------- */
function renderProblems() {
  const el = $('settingsProblems');
  el.hidden = libraryProblems.length === 0;
  el.textContent = libraryProblems.length
    ? `${libraryProblems.length} game ${libraryProblems.length === 1 ? 'folder' : 'folders'} could not be read: `
      + libraryProblems.map((p) => `${p.folder} (${p.reason})`).join('; ')
    : '';
}

function renderCustomGenres() {
  $('customGenresWrap').hidden = customGenres.length === 0;
  $('customGenresList').innerHTML = customGenres
    .map((g) => `<span class="genre-chip">${esc(g)}<button type="button" data-genre-remove="${esc(g)}" aria-label="Remove genre ${esc(g)}">×</button></span>`)
    .join('');
}

async function removeCustomGenre(name) {
  try {
    customGenres = await api.setCustomGenres(customGenres.filter((g) => g !== name));
    buildGenreList();
    renderCustomGenres();
    refreshViews();
    showToast(`Genre “${name}” removed`);
  } catch (err) {
    showToast(errorText(err), true);
  }
}

const TEXT_SIZE_KEY = 'gamelord.textSize';
function applyTextSize(value) {
  const large = value === 'large';
  document.body.classList.toggle('text-large', large);
  try { localStorage.setItem(TEXT_SIZE_KEY, large ? 'large' : 'standard'); } catch { /* session only */ }
  if ($('textSize')) $('textSize').value = large ? 'large' : 'standard';
}

const MONITOR_KEY = 'gamelord.openMonitor';
/** The monitor is a second window, so it opens by itself only when the user turned that on. */
function monitorAuto() {
  try { return localStorage.getItem(MONITOR_KEY) === '1'; } catch { return false; }
}

async function openSettings() {
  $('settingsFolder').textContent = (await api.getGamesFolder()) || 'No Game folder yet';
  renderProblems();
  renderCustomGenres();
  applyTextSize((() => { try { return localStorage.getItem(TEXT_SIZE_KEY) || 'standard'; } catch { return 'standard'; } })());
  $('monitorAuto').checked = monitorAuto();
  $('openSettings').classList.add('active');
  openLayer('settingsLayer');
}

/* ---------- tag manager: rename, delete, merge ---------- */
function tagCounts() {
  const counts = new Map();
  games.forEach((g) => g.tags.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  return counts;
}

function renderTagManager() {
  const counts = tagCounts();
  const tags = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  $('tagList').innerHTML = tags.length ? tags.map((tag) => {
    const others = tags.filter((t) => t !== tag);
    const n = counts.get(tag);
    return `<div class="tag-row" data-tag-row="${esc(tag)}">
      <input class="tag-rename" value="${esc(tag)}" maxlength="24" aria-label="New name for ${esc(tag)}">
      <span class="tag-count">${n} ${n === 1 ? 'game' : 'games'}</span>
      <select class="tag-merge" aria-label="Merge ${esc(tag)} into another tag">
        <option value="">Merge into…</option>
        ${others.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
      </select>
      <button type="button" class="secondary-button" data-tag-rename="${esc(tag)}">Rename</button>
      <button type="button" class="secondary-button danger" data-tag-delete="${esc(tag)}">Delete</button>
    </div>`;
  }).join('') : '<p class="tag-empty">No tags yet. Add tags in a game’s editor, or in bulk from the library.</p>';
}

function openTagManager() {
  renderTagManager();
  openLayer('tagLayer');
}

async function afterTagChange(message) {
  games = await api.getGames();
  renderTagManager();
  refreshViews();
  showToast(message);
}

/* ---------- folder scan: review, then approve ---------- */
let scanCandidates = [];

function updateScanCount() {
  const n = scanCandidates.filter((c) => c.selected && c.title.trim()).length;
  $('scanAdd').textContent = `Add ${n} selected`;
  $('scanAdd').disabled = n === 0;
}

function renderScanList() {
  const list = $('scanList');
  if (!scanCandidates.length) {
    list.innerHTML = '<p class="counter-note">No game executables were found in this folder.</p>';
  } else {
    list.innerHTML = scanCandidates.map((c) => `<div class="scan-row" data-idx="${c.id}">
      <input type="checkbox" ${c.selected ? 'checked' : ''} aria-label="Add ${esc(c.title)}">
      <div class="scan-main">
        <input class="scan-title" value="${esc(c.title)}" maxlength="80" aria-label="Name for ${esc(c.path)}">
        <p class="scan-path">${esc(c.path)}</p>
      </div>
      <select aria-label="Genre for ${esc(c.title)}">${genreList()
        .map((g) => `<option value="${esc(g.name)}" ${g.name === c.genre ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>
    </div>`).join('');
  }
  updateScanCount();
}

function scanItemFor(el) {
  const row = el.closest('[data-idx]');
  return row ? scanCandidates.find((c) => c.id === Number(row.dataset.idx)) : null;
}

async function startScan() {
  try {
    const result = await api.scanFolder();
    if (result.cancelled) return;
    scanCandidates = result.candidates.map((c, i) => ({ ...c, id: i, selected: true, genre: 'Adventure' }));
    $('scanFolderLabel').textContent = result.folder;
    renderScanList();
    openLayer('scanLayer');
  } catch (err) {
    showToast(errorText(err), true);
  }
}

async function addScanned() {
  const chosen = scanCandidates.filter((c) => c.selected && c.title.trim());
  let added = 0;
  for (const c of chosen) {
    try {
      await api.addGame({ title: c.title.trim(), genre: c.genre, theme: 'neon', installPath: c.path, description: '' });
      added += 1;
    } catch (err) {
      showToast(errorText(err), true);
    }
  }
  closeLayer('scanLayer');
  games = await api.getGames();
  navigate('games');
  showToast(`${added} ${added === 1 ? 'game' : 'games'} added from the scan`);
}

/* ---------- window controls ---------- */
function setFullscreenIcon(on) {
  $('winFullIcon').setAttribute('href', on ? '#i-exit-fullscreen' : '#i-fullscreen');
  $('winFull').setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
}

/* ---------- intro: 8 seconds on every launch ---------- */
function playIntro() {
  const intro = $('intro');
  intro.classList.add('play');
  const hide = () => { intro.hidden = true; };
  const timer = setTimeout(hide, 8000); // safety net if the animation stalls
  const fallback = () => intro.classList.add('static'); // text only, no WebGL
  if (!window.CrownIntro) {
    fallback();
    return;
  }
  window.CrownIntro.play({
    container: $('introScene'),
    title: $('introTitle'),
    sub: $('introSub'),
    flash: $('introFlash'),
    bar: $('introBar'),
    barFill: $('introBarFill')
  }).then(() => { clearTimeout(timer); hide(); }, fallback);
}

/* ---------- sidebar: genre order (drag or arrow keys), playtime highlights ---------- */
const GENRE_DOTS = ['gold-dot', 'red-dot', 'blue-dot-solid', 'violet-dot'];

/** Built-in genres plus the ones the user added from the editor. */
function genreList() {
  const base = [
    { name: 'RPG', dot: 'gold-dot' },
    { name: 'Action', dot: 'red-dot' },
    { name: 'Adventure', dot: 'blue-dot-solid' },
    { name: 'Strategy', dot: 'gold-dot' },
    { name: 'Racing', dot: 'red-dot' },
    { name: 'Visual Novel', dot: 'violet-dot' }
  ];
  return [...base, ...customGenres.map((name, i) => ({ name, dot: GENRE_DOTS[(base.length + i) % GENRE_DOTS.length] }))];
}

/** Fill the library filter and the editor's genre select with every known genre. */
function syncGenreOptions() {
  const list = genreList();
  const select = $('libraryGenre');
  if (select) {
    const current = state.libraryGenre;
    if (current !== 'all' && !list.some((g) => g.name === current)) state.libraryGenre = 'all';
    select.innerHTML = '<option value="all">All genres</option>'
      + list.map((g) => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('');
    select.value = state.libraryGenre;
  }
  const edit = $('editGenre');
  if (edit) {
    const value = edit.value;
    edit.innerHTML = list.map((g) => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('')
      + '<option value="__new">+ New genre…</option>';
    if (value === '__new' || list.some((g) => g.name === value)) edit.value = value;
    else edit.value = 'Adventure';
    syncNewGenre();
  }
  const bulk = $('bulkGenre');
  if (bulk) {
    const value = bulk.value;
    bulk.innerHTML = '<option value="">Set genre…</option>'
      + list.map((g) => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('');
    bulk.value = list.some((g) => g.name === value) ? value : '';
  }
}

function syncNewGenre() {
  const isNew = $('editGenre').value === '__new';
  $('editNewGenre').hidden = !isNew;
  if (isNew) $('editNewGenre').focus();
}

const GENRE_ORDER_KEY = 'gameLord.genreOrder';

function savedGenreOrder() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(GENRE_ORDER_KEY) || 'null'); } catch (e) {
    // Unreadable storage: fall back to the default order.
    saved = null;
  }
  const known = genreList().map((g) => g.name);
  const order = Array.isArray(saved) ? saved.filter((n) => known.includes(n)) : [];
  known.forEach((n) => { if (!order.includes(n)) order.push(n); });
  return order;
}
function saveGenreOrder() {
  const order = [...$('genreList').children].map((li) => li.dataset.genre);
  try { localStorage.setItem(GENRE_ORDER_KEY, JSON.stringify(order)); } catch (e) {
    // Storage unavailable: the order lasts for this session only.
    return;
  }
}

function buildGenreList() {
  const list = $('genreList');
  const all = genreList();
  list.innerHTML = '';
  savedGenreOrder().forEach((name) => {
    const meta = all.find((g) => g.name === name) || { name, dot: GENRE_DOTS[0] };
    const li = document.createElement('li');
    li.className = 'genre';
    li.dataset.genre = name;
    li.innerHTML = `<span class="grip" tabindex="0" role="button" aria-label="Move ${esc(name)}">⋮⋮</span>`
      + `<button type="button" class="genre-pick" data-collection="${esc(name)}"><span class="category-dot ${meta.dot}"></span><span>${esc(name)}</span><span class="nav-count" data-genre-count="${esc(name)}">0</span></button>`;
    li.querySelector('.genre-pick').addEventListener('click', () => {
      resetLibraryFilters();
      navigate('games');
      setGenre(name);
    });
    list.appendChild(li);
  });
}

const reduceSidebarMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function announceGenre(li) {
  const items = [...$('genreList').children];
  $('statLive').textContent = `${li.dataset.genre}, position ${items.indexOf(li) + 1} of ${items.length}`;
}

/* Reorder with a glide: rows that are not being dragged slide from their old place to the new one. */
function reorderGenres(mutate, skip = null) {
  const list = $('genreList');
  const items = [...list.children];
  const before = new Map(items.map((li) => [li, li.offsetTop]));   // offsetTop ignores transforms
  mutate();
  if (reduceSidebarMotion) return;
  items.forEach((li) => {
    if (li === skip) return;
    const dy = before.get(li) - li.offsetTop;
    if (!dy) return;
    li.style.transition = 'none';
    li.style.transform = `translateY(${dy}px)`;
    void li.offsetHeight;             // commit the start position
    li.style.transition = '';
    li.style.transform = '';          // glide to the new position
  });
}

function initGenreDrag() {
  const list = $('genreList');
  let drag = null;
  list.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip || e.button !== 0) return;
    const li = grip.closest('.genre');
    drag = { li, pointerId: e.pointerId, grabOffset: e.clientY - li.getBoundingClientRect().top };
    grip.setPointerCapture(e.pointerId);
    li.classList.add('dragging');
    e.preventDefault();
  });
  list.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dragged = drag.li;
    // The row follows the pointer: its top is the pointer position minus the grab offset.
    const wanted = e.clientY - drag.grabOffset - list.getBoundingClientRect().top;
    const center = wanted + dragged.offsetHeight / 2;
    const others = [...list.children].filter((el) => el !== dragged);
    const beforeEl = others.find((el) => el.offsetTop + el.offsetHeight / 2 > center);
    const moveNeeded = beforeEl ? beforeEl.previousElementSibling !== dragged : list.lastElementChild !== dragged;
    if (moveNeeded) {
      reorderGenres(() => {
        if (beforeEl) list.insertBefore(dragged, beforeEl);
        else list.appendChild(dragged);
      }, dragged);
    }
    dragged.style.transform = `translateY(${wanted - dragged.offsetTop}px)`;
  });
  const endDrag = (e) => {
    if (!drag || (e && e.pointerId !== drag.pointerId)) return;
    const li = drag.li;
    li.classList.remove('dragging');
    li.style.transform = '';          // glide into the final slot
    announceGenre(li);
    saveGenreOrder();
    drag = null;
  };
  list.addEventListener('pointerup', endDrag);
  list.addEventListener('pointercancel', endDrag);

  list.addEventListener('keydown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip) return;
    const li = grip.closest('.genre');
    let moved = false;
    if (e.key === 'ArrowUp' && li.previousElementSibling) {
      e.preventDefault();
      const prev = li.previousElementSibling;
      reorderGenres(() => list.insertBefore(li, prev));
      moved = true;
    } else if (e.key === 'ArrowDown' && li.nextElementSibling) {
      e.preventDefault();
      const next = li.nextElementSibling;
      reorderGenres(() => list.insertBefore(next, li));
      moved = true;
    }
    if (!moved) return;
    grip.focus();
    li.classList.remove('moved');
    void li.offsetWidth;
    li.classList.add('moved');
    announceGenre(li);
    saveGenreOrder();
  });
}

/* ---------- playtime highlights: four facts, one every 30 seconds ---------- */
const STAT_ROTATE_MS = 30000;
const STAT_TICK_MS = 250;
const STAT_RING_CIRC = 2 * Math.PI * 10.5;
const statState = { index: 0, elapsed: 0, hovered: false, items: [] };

function statHighlights() {
  const today = dateKey();
  const week = getSeries(14);
  const todaySeconds = week[13].seconds;
  const thisWeek = week.slice(7).reduce((s, d) => s + d.seconds, 0);
  const lastWeek = week.slice(0, 7).reduce((s, d) => s + d.seconds, 0);
  const playedToday = statsGames().filter((g) => (g.history[today] || 0) > 0
    || (activeSession && activeSession.gameId === g.id)).length;

  let top = null;
  statsGames().forEach((g) => {
    const seconds = getSeries(7, g.id).reduce((s, d) => s + d.seconds, 0);
    if (seconds > 0 && (!top || seconds > top.seconds)) top = { title: g.title, seconds };
  });

  const all = getSeries(365);
  let i = all.length - 1;
  const playedTodayAny = all[i].seconds > 0;
  if (!playedTodayAny) i -= 1;                 // today is not over yet: the streak can still continue
  let streak = 0;
  while (i >= 0 && all[i].seconds > 0) { streak += 1; i -= 1; }

  const diff = thisWeek - lastWeek;
  const weekSub = thisWeek === 0 && lastWeek === 0 ? 'No playtime yet'
    : diff > 0 ? `Up ${formatDuration(diff)} on the week before`
      : diff < 0 ? `Down ${formatDuration(-diff)} on the week before`
        : 'Same as the week before';

  return [
    { label: 'Today', value: formatDuration(todaySeconds), sub: `${playedToday} game${playedToday === 1 ? '' : 's'} played today` },
    { label: 'Last 7 days', value: formatDuration(thisWeek), sub: weekSub },
    { label: 'Most played this week', value: top ? top.title : 'Nothing yet', sub: top ? `${formatDuration(top.seconds)} this week` : 'Play a game to see it here' },
    { label: 'Play streak', value: `${streak} day${streak === 1 ? '' : 's'}`, sub: streak === 0 ? 'Play today to start one' : (playedTodayAny ? 'Keep it going tomorrow' : 'Play today to keep it going') }
  ];
}

function setStatText(index) {
  const h = statState.items[index];
  if (!h) return;
  $('statLabel').textContent = h.label;
  $('statValue').textContent = h.value;
  $('statSub').textContent = h.sub;
  [...$('statDots').children].forEach((d, i) => d.classList.toggle('on', i === index));
}
function refreshStats() {
  statState.items = statHighlights();
  setStatText(statState.index);
}
function showStat(index, announce) {
  statState.index = index;
  statState.elapsed = 0;
  const body = $('statBody');
  body.classList.add('fade');
  setTimeout(() => {
    refreshStats();
    body.classList.remove('fade');
  }, reduceSidebarMotion ? 0 : 350);
  if (announce) {
    refreshStats();
    const h = statState.items[index];
    if (h) $('statLive').textContent = `${h.label}: ${h.value}`;
  }
}

function initStats() {
  const count = statHighlights().length;
  $('statDots').innerHTML = Array.from({ length: count }, (_, i) => `<i class="${i === 0 ? 'on' : ''}"></i>`).join('');
  $('statNext').addEventListener('click', () => showStat((statState.index + 1) % count, true));
  const stats = $('stats');
  stats.addEventListener('mouseenter', () => { statState.hovered = true; });
  stats.addEventListener('mouseleave', () => { statState.hovered = false; });
  $('ringProg').style.strokeDasharray = String(STAT_RING_CIRC);
  setInterval(() => {
    if (!statState.hovered) statState.elapsed += STAT_TICK_MS;
    if (statState.elapsed >= STAT_ROTATE_MS) showStat((statState.index + 1) % count, true);
    const left = Math.max(0, Math.ceil((STAT_ROTATE_MS - statState.elapsed) / 1000));
    $('statHint').textContent = statState.hovered ? 'Paused' : `Next in ${left} s`;
    $('ringProg').style.strokeDashoffset = String(STAT_RING_CIRC * (statState.elapsed / STAT_ROTATE_MS));
  }, STAT_TICK_MS);
  initGenreDrag();
  refreshStats();
}

/* ---------- events ---------- */
function resetLibraryFilters() {
  state.libraryQuery = ''; state.libraryGenre = 'all'; state.librarySource = 'all'; state.librarySort = 'recent'; state.libraryTag = 'all';
  state.libraryStatus = 'all';
  $('librarySearch').value = ''; $('libraryGenre').value = 'all'; $('librarySource').value = 'all'; $('librarySort').value = 'recent';
  $('libraryStatus').value = 'all';
  if (state.route === 'games' || state.route === 'favorites') renderLibrary();
}

document.addEventListener('click', (event) => {
  let el;
  // In select mode, clicking anywhere on a card ticks it instead of opening it.
  if (state.selectMode && (state.route === 'games' || state.route === 'favorites')
    && (el = event.target.closest('.game-card'))) {
    toggleCardSelected(el.dataset.cardId);
    return;
  }
  if ((el = event.target.closest('[data-time-game]'))) {
    closeLayer('gameLayer');
    openTimeEditor({ gameId: el.dataset.timeGame });
    return;
  }
  if ((el = event.target.closest('[data-sessions-more]'))) {
    state.showAllSessions = !state.showAllSessions;
    if (currentGameId) renderSessions(currentGameId);
    return;
  }
  if ((el = event.target.closest('[data-genre-remove]'))) {
    removeCustomGenre(el.dataset.genreRemove);
    return;
  }
  if ((el = event.target.closest('[data-day-key]'))) { selectDay(el.dataset.dayKey, { scroll: true }); return; }
  if ((el = event.target.closest('[data-go]'))) { navigate(el.dataset.go); return; }
  if ((el = event.target.closest('[data-tag]'))) {
    resetLibraryFilters();
    state.libraryTag = el.dataset.tag;
    navigate('games');
    return;
  }
  if ((el = event.target.closest('[data-launch]'))) { launch(el.dataset.launch); return; }
  if ((el = event.target.closest('[data-edit]'))) {
    closeLayer('gameLayer');
    openEditor('edit', el.dataset.edit);
    return;
  }
  if ((el = event.target.closest('[data-remove]'))) { removeGame(el.dataset.remove); return; }
  if ((el = event.target.closest('[data-details]'))) { openDetails(el.dataset.details); return; }
  if ((el = event.target.closest('[data-favorite]'))) { toggleFavorite(el.dataset.favorite); return; }
  if ((el = event.target.closest('[data-chart-days]'))) {
    state.chartDays = Number(el.dataset.chartDays);
    renderPlaytime();
    return;
  }
  if ((el = event.target.closest('[data-detail-chart-days]'))) {
    state.detailChartDays = Number(el.dataset.detailChartDays);
    document.querySelectorAll('[data-detail-chart-days]').forEach((b) =>
      b.classList.toggle('active', Number(b.dataset.detailChartDays) === state.detailChartDays));
    renderChart('detailChart', { days: state.detailChartDays, gameId: currentGameId });
    return;
  }
  if ((el = event.target.closest('[data-open-monitor]'))) { api.openMonitor(); return; }
  if ((el = event.target.closest('[data-adjust]'))) {
    editState.adjust = el.dataset.adjust;
    syncAdjustPanel();
    return;
  }
  if ((el = event.target.closest('[data-close]'))) { closeLayer(el.dataset.close); }
});

// A click on the dimmed backdrop closes the layer (the setup and PIN layers must be answered).
document.querySelectorAll('.layer').forEach((layer) => {
  layer.addEventListener('mousedown', (e) => {
    if (e.target !== layer) return;
    if (layer.id === 'confirmLayer') settleConfirm(false);
    else if (layer.id !== 'setupLayer' && layer.id !== 'pinLayer') closeLayer(layer.id);
  });
});

document.querySelectorAll('[data-route]').forEach((b) => b.addEventListener('click', () => navigate(b.dataset.route)));
buildGenreList();
initStats();
document.querySelectorAll('[data-toggle-section]').forEach((b) => b.addEventListener('click', () => {
  const collapsed = b.closest('.nav-section').classList.toggle('collapsed');
  b.setAttribute('aria-expanded', String(!collapsed));
}));
document.querySelectorAll('[data-layout]').forEach((b) => b.addEventListener('click', () => {
  state.layout = b.dataset.layout;
  renderLibrary();
}));

$('librarySearch').addEventListener('input', (e) => { state.libraryQuery = e.target.value; renderLibrary(); });
$('libraryGenre').addEventListener('change', (e) => setGenre(e.target.value));
$('librarySource').addEventListener('change', (e) => { state.librarySource = e.target.value; renderLibrary(); });
$('librarySort').addEventListener('change', (e) => { state.librarySort = e.target.value; renderLibrary(); });
$('resetLibraryFilters').addEventListener('click', resetLibraryFilters);
$('libraryStatus').addEventListener('change', (e) => { state.libraryStatus = e.target.value; renderLibrary(); });
$('librarySelectToggle').addEventListener('click', toggleSelectMode);
$('bulkGenreApply').addEventListener('click', () => {
  const genre = $('bulkGenre').value;
  if (!genre) { $('bulkGenre').focus(); return; }
  bulkUpdate(() => ({ genre }), (n) => `Genre set to ${genre} for ${n} ${n === 1 ? 'game' : 'games'}`);
});
$('bulkFavorite').addEventListener('click', () => {
  const list = selectedGames();
  if (!list.length) return;
  const make = !list.every((g) => g.favorite);
  bulkUpdate(() => ({ favorite: make }), (n) => `${make ? 'Added' : 'Removed'} ${n} ${n === 1 ? 'game' : 'games'} ${make ? 'to' : 'from'} favorites`);
});
$('bulkTagApply').addEventListener('click', () => {
  const tag = $('bulkTag').value.trim().slice(0, 24);
  if (!tag) { $('bulkTag').focus(); return; }
  bulkUpdate((g) => ({ tags: g.tags.some((t) => t.toLowerCase() === tag.toLowerCase()) ? g.tags : [...g.tags, tag] }),
    (n) => `Tag “${tag}” added to ${n} ${n === 1 ? 'game' : 'games'}`);
  $('bulkTag').value = '';
});
$('bulkRemove').addEventListener('click', bulkRemove);
$('bulkDone').addEventListener('click', toggleSelectMode);

$('pageAction').addEventListener('click', () => {
  if (state.route === 'playtime') navigate('games');
  else if (state.route === 'vault') lockEverything();
  else openEditor('add');
});
$('featuredOpen').addEventListener('click', (e) => openDetails(e.currentTarget.dataset.details));

$('statsUnlock').addEventListener('click', () => {
  if (state.statsUnlocked) {
    state.statsUnlocked = false;
    renderRoute();
    showToast('Hidden games are left out again');
  } else {
    requestAccess('stats');
  }
});

$('dayPrev').addEventListener('click', () => shiftDay(-1));
$('dayNext').addEventListener('click', () => shiftDay(1));
$('dayToday').addEventListener('click', () => selectDay(dateKey()));
$('dayDate').addEventListener('change', (e) => {
  const value = e.target.value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) selectDay(value);
});
$('dayAddTime').addEventListener('click', () => openTimeEditor({ key: currentDayKey() }));
$('heatmap').addEventListener('keydown', (e) => {
  // Arrow keys walk the calendar like a grid: left/right = one day, up/down = one week.
  const cell = e.target.closest('[data-heat]');
  if (!cell) return;
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
  if (!step) return;
  e.preventDefault();
  const d = new Date(`${cell.dataset.heat}T12:00:00`);
  d.setDate(d.getDate() + step);
  const key = dateKey(d);
  const next = $('heatmap').querySelector(`[data-heat="${key}"]`);
  if (next && !next.classList.contains('future')) { next.tabIndex = 0; cell.tabIndex = -1; next.focus(); }
});

$('pinForm').addEventListener('submit', submitPin);
$('pinCancel').addEventListener('click', () => closeLayer('pinLayer'));

$('editForm').addEventListener('submit', submitEditor);
$('editName').addEventListener('input', (e) => { e.target.setCustomValidity(''); previewRefresh(); });
$('editTheme').addEventListener('change', previewRefresh);
$('editPath').addEventListener('input', previewRefresh);
$('editGenre').addEventListener('change', syncNewGenre);
$('editNewGenre').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
$('pickExe').addEventListener('click', async () => {
  const p = await api.pickExecutable();
  if (!p) return;
  $('editPath').value = p;
  // In the add window, use the executable's file name as the starting title.
  if (editState.mode === 'add' && !$('editName').value.trim()) {
    $('editName').value = p.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  }
  previewRefresh();
});
$('pickPfp').addEventListener('click', () => pickImageInto('pfp'));

/* ---------- extra paths for launcher games ---------- */
const MAX_EXTRA_PATHS_UI = 5;

function renderExtraPaths() {
  const list = $('extraPathsList');
  const launcherDir = $('editPath').value.trim().replace(/[\\/][^\\/]*$/, '');
  const rows = [];
  if (launcherDir) {
    rows.push(`<li class="folder-row"><span class="folder-tile" aria-hidden="true">${icon('folder')}</span>
      <div class="folder-main"><span class="folder-badge">Launcher folder</span><span class="folder-path">${esc(launcherDir)}</span></div></li>`);
  }
  editState.extraPaths.forEach((p, i) => {
    rows.push(`<li class="folder-row"><span class="folder-tile" aria-hidden="true">${icon('folder')}</span>
      <div class="folder-main"><span class="folder-badge extra">Extra folder</span><span class="folder-path">${esc(p)}</span></div>
      <button type="button" class="folder-remove" data-remove="${i}" aria-label="Remove ${esc(p)}">${icon('close')}</button></li>`);
  });
  list.innerHTML = rows.length ? rows.join('') : '<li class="folder-empty">No extra folders yet. Add the folder where the game files are.</li>';
  $('addExtraPath').disabled = editState.extraPaths.length >= MAX_EXTRA_PATHS_UI;
}

/** The section appears only when the game starts through a launcher. */
function syncExtraPaths() {
  $('extraPathsBlock').hidden = !$('editLauncher').checked;
  renderExtraPaths();
}

$('editLauncher').addEventListener('change', syncExtraPaths);
$('editPath').addEventListener('input', renderExtraPaths);

// Swipe left or right on the panel to switch between the background and the profile picture.
const ADJUST_ORDER = ['bg', 'pfp'];
function switchAdjust(step) {
  const available = ADJUST_ORDER.filter((w) => (w === 'bg' ? editState.bgPreview : editState.pfpPreview));
  if (available.length < 2) return;
  const next = available[clamp(available.indexOf(editState.adjust) + step, 0, available.length - 1)];
  if (next === editState.adjust) return;
  editState.adjust = next;
  syncAdjustPanel();
  const panel = $('adjustPanel');
  panel.classList.remove('slide-left', 'slide-right');
  void panel.offsetWidth; // restart the slide animation
  panel.classList.add(step > 0 ? 'slide-left' : 'slide-right');
}
let panelSwipe = null;
$('adjustPanel').addEventListener('pointerdown', (e) => {
  if (!e.target.closest('input')) panelSwipe = { x: e.clientX, y: e.clientY };
});
$('adjustPanel').addEventListener('pointerup', (e) => {
  if (!panelSwipe) return;
  const dx = e.clientX - panelSwipe.x;
  const dy = e.clientY - panelSwipe.y;
  panelSwipe = null;
  if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.5) switchAdjust(dx < 0 ? 1 : -1);
});
$('adjustPanel').addEventListener('pointercancel', () => { panelSwipe = null; });
$('adjustPanel').addEventListener('keydown', (e) => {
  if (e.target.closest('input')) return; // the zoom slider keeps its own arrow keys
  if (e.key === 'ArrowLeft') { e.preventDefault(); switchAdjust(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); switchAdjust(1); }
});
$('addExtraPath').addEventListener('click', async () => {
  if (editState.extraPaths.length >= MAX_EXTRA_PATHS_UI) return;
  const p = await api.pickFolder();
  if (!p) return;
  // A whole drive would make every program on it count as the game.
  if (/^[a-zA-Z]:[\\/]?$/.test(p)) {
    showToast('A whole drive is too broad. Choose the folder the game uses.');
    return;
  }
  if (!editState.extraPaths.some((x) => x.toLowerCase() === p.toLowerCase())) editState.extraPaths.push(p);
  renderExtraPaths();
});
$('extraPathsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove]');
  if (!btn) return;
  editState.extraPaths.splice(Number(btn.dataset.remove), 1);
  renderExtraPaths();
});
$('pickBg').addEventListener('click', () => pickImageInto('bg'));
$('clearImages').addEventListener('click', clearImages);
$('useExeIcon').addEventListener('click', useExeIcon);
$('editZoom').addEventListener('input', (e) => {
  focusOf(editState.adjust).zoom = Number(e.target.value);
  previewRefresh();
});
enableDrag($('previewCover'), 'bg');
enableDrag($('previewPfp'), 'pfp');

/* ---------- drop a file on the editor: an image becomes the cover, an .exe or .lnk becomes the install path ---------- */
const DROP_IMAGE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const DROP_EXE = /\.(exe|lnk|bat|cmd)$/i;

function dropTargetFor(event) {
  if (event.target.closest('#previewPfp')) return 'pfp';
  return 'bg';
}

/** Returns the paths of the dropped files; Electron gives the File objects no usable path otherwise. */
function droppedPaths(event) {
  const files = [...(event.dataTransfer ? event.dataTransfer.files || [] : [])];
  return files.map((f) => (api.pathForFile ? api.pathForFile(f) : f.path) || null).filter(Boolean);
}

async function applyDroppedPath(path, which) {
  if (DROP_IMAGE.test(path)) {
    if (which === 'pfp') {
      editState.pfp = path;
      editState.pfpPreview = fileUrl(path);
      editState.pfpFocus = { ...DEFAULT_FOCUS };
    } else {
      editState.bg = path;
      editState.bgPreview = fileUrl(path);
      editState.bgFocus = { ...DEFAULT_FOCUS };
    }
    editState.adjust = which;
    previewRefresh();
    showToast(which === 'pfp' ? 'Profile picture updated' : 'Background updated');
    return;
  }
  if (DROP_EXE.test(path)) {
    let target = path;
    if (/\.lnk$/i.test(path)) {
      try { target = (await api.resolveShortcut(path)) || path; } catch { target = path; }
    }
    $('editPath').value = target;
    if (editState.mode === 'add' && !$('editName').value.trim()) {
      $('editName').value = target.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    }
    previewRefresh();
    return;
  }
  showToast('Drop a game image, or an .exe or .lnk file.', true);
}

let dropDepth = 0;
$('editLayer').addEventListener('dragenter', (e) => {
  if (!e.dataTransfer || ![...(e.dataTransfer.types || [])].includes('Files')) return;
  e.preventDefault();
  dropDepth++;
  $('editLayer').classList.add('drag-over');
});
$('editLayer').addEventListener('dragover', (e) => {
  if (!e.dataTransfer || ![...(e.dataTransfer.types || [])].includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
$('editLayer').addEventListener('dragleave', () => {
  dropDepth = Math.max(0, dropDepth - 1);
  if (dropDepth === 0) $('editLayer').classList.remove('drag-over');
});
$('editLayer').addEventListener('drop', async (e) => {
  if (!e.dataTransfer) return;
  e.preventDefault();
  dropDepth = 0;
  $('editLayer').classList.remove('drag-over');
  const which = dropTargetFor(e);
  const paths = droppedPaths(e);
  if (!paths.length) {
    showToast('That file could not be read. Use “Choose” instead.', true);
    return;
  }
  for (const p of paths) await applyDroppedPath(p, which);
});

$('confirmOk').addEventListener('click', () => settleConfirm(true));
$('confirmCancel').addEventListener('click', () => settleConfirm(false));

$('setupChoose').addEventListener('click', async () => {
  $('setupError').hidden = true;
  await chooseGamesLocation();
});

$('openSettings').addEventListener('click', openSettings);
$('openFolder').addEventListener('click', async () => {
  const err = await api.openGamesFolder();
  if (err) showToast(err, true);
});
$('changeFolder').addEventListener('click', async () => {
  if (await chooseGamesLocation()) $('settingsFolder').textContent = await api.getGamesFolder();
});
$('lockVault').addEventListener('click', () => {
  closeLayer('settingsLayer');
  lockEverything();
});
$('autoLockMinutes').value = String(autoLockMinutes());
$('autoLockMinutes').addEventListener('change', (e) => {
  localStorage.setItem(AUTO_LOCK_KEY, e.target.value);
  lastActivity = Date.now();
  showToast(`The Vault locks after ${autoLockMinutes()} minutes without activity`);
});
$('lockNow').addEventListener('click', () => lockEverything());
$('manageTags').addEventListener('click', openTagManager);
$('exportStats').addEventListener('click', async () => {
  try {
    const r = await api.exportStats(state.statsUnlocked);
    if (!r.cancelled) showToast(`Playtime exported to ${r.path}`);
  } catch (err) {
    showToast(errorText(err), true);
  }
});
$('exportStatsJson').addEventListener('click', async () => {
  try {
    const r = await api.exportStatsJson(state.statsUnlocked);
    if (!r.cancelled) showToast(`Playtime exported to ${r.path}`);
  } catch (err) {
    showToast(errorText(err), true);
  }
});
$('textSize').addEventListener('change', (e) => applyTextSize(e.target.value));
$('monitorAuto').addEventListener('change', (e) => {
  try { localStorage.setItem(MONITOR_KEY, e.target.checked ? '1' : '0'); } catch { /* session only */ }
  showToast(e.target.checked ? 'The process monitor opens when a game starts' : 'The process monitor stays closed');
});

/* ---------- playtime editor layer ---------- */
$('timeForm').addEventListener('submit', submitTime);
$('timeGame').addEventListener('change', fillTimeFields);
$('timeDate').addEventListener('change', fillTimeFields);
$('timeClear').addEventListener('click', () => saveDayPlaytime(0));

/* ---------- tag manager layer ---------- */
$('tagList').addEventListener('click', async (e) => {
  const renameBtn = e.target.closest('[data-tag-rename]');
  if (renameBtn) {
    const row = renameBtn.closest('[data-tag-row]');
    const from = renameBtn.dataset.tagRename;
    const to = row.querySelector('.tag-rename').value.trim().slice(0, 24);
    if (!to) { row.querySelector('.tag-rename').focus(); return; }
    if (to.toLowerCase() === from.toLowerCase()) return;
    try {
      const n = await api.renameTag(from, to);
      await afterTagChange(`“${from}” renamed to “${to}” (${n} ${n === 1 ? 'game' : 'games'})`);
    } catch (err) {
      showToast(errorText(err), true);
    }
    return;
  }
  const delBtn = e.target.closest('[data-tag-delete]');
  if (delBtn) {
    const tag = delBtn.dataset.tagDelete;
    const ok = await confirmDialog({
      title: `Delete the tag “${tag}”?`,
      text: 'The tag is removed from every game. The games themselves are not touched.',
      okLabel: 'Delete tag'
    });
    if (!ok) return;
    try {
      await api.deleteTag(tag);
      await afterTagChange(`Tag “${tag}” deleted`);
    } catch (err) {
      showToast(errorText(err), true);
    }
    return;
  }
});

async function mergeTags(from, to) {
  const ok = await confirmDialog({
    title: `Merge “${from}” into “${to}”?`,
    text: `Every game tagged “${from}” will be tagged “${to}” instead, and “${from}” disappears.`,
    okLabel: 'Merge tags'
  });
  if (!ok) return;
  try {
    const n = await api.mergeTag(from, to);
    await afterTagChange(`“${from}” merged into “${to}” (${n} ${n === 1 ? 'game' : 'games'})`);
  } catch (err) {
    showToast(errorText(err), true);
  }
}
$('tagList').addEventListener('change', (e) => {
  // The merge select fires change, not click.
  const select = e.target.closest('.tag-merge');
  if (!select) return;
  const from = select.closest('[data-tag-row]').dataset.tagRow;
  const to = select.value;
  select.value = '';
  if (to) mergeTags(from, to);
});
$('scanFolder').addEventListener('click', async () => {
  closeLayer('settingsLayer');
  await startScan();
});
$('scanAdd').addEventListener('click', addScanned);
$('scanCancel').addEventListener('click', () => closeLayer('scanLayer'));
$('scanList').addEventListener('change', (e) => {
  const c = scanItemFor(e.target);
  if (!c) return;
  if (e.target.type === 'checkbox') c.selected = e.target.checked;
  if (e.target.tagName === 'SELECT') c.genre = e.target.value;
  updateScanCount();
});
$('scanList').addEventListener('input', (e) => {
  if (!e.target.classList.contains('scan-title')) return;
  const c = scanItemFor(e.target);
  if (c) c.title = e.target.value;
  updateScanCount();
});
$('exportBackup').addEventListener('click', async () => {
  try {
    const r = await api.exportBackup();
    if (!r.cancelled) showToast(`Backup saved to ${r.path}`);
  } catch (err) {
    showToast(errorText(err), true);
  }
});
$('importBackup').addEventListener('click', async () => {
  try {
    const r = await api.importBackup();
    if (r.cancelled) return;
    games = await api.getGames();
    refreshViews();
    refreshProblems();
    showToast(`${r.imported} ${r.imported === 1 ? 'game' : 'games'} imported`);
  } catch (err) {
    showToast(errorText(err), true);
  }
});

$('winMin').addEventListener('click', () => api.minimizeWindow());
$('winFull').addEventListener('click', () => api.toggleFullscreen());
$('winClose').addEventListener('click', () => api.closeWindow());
api.getWindowState().then((s) => setFullscreenIcon(s.fullscreen));
api.onWindowState((s) => setFullscreenIcon(s.fullscreen));
// Closing always goes through the renderer, so a running game can be confirmed first.
let closeHandled = false;
api.onWindowClosing(async () => {
  if (closeHandled) { api.cancelClose(); return; } // already asking
  closeHandled = true;
  // The main process closes after 30 s if we never answer. Ask first, answer when the user decides.
  api.cancelClose();
  try {
    const game = activeSession ? games.find((g) => g.id === activeSession.gameId) : null;
    if (game) {
      const ok = await confirmDialog({
        title: `Close while ${game.title} is running?`,
        text: `${game.title} is still being tracked. Closing now ends the session; the time played so far is already saved.`,
        okLabel: 'Close anyway'
      });
      if (!ok) return;
    }
    document.body.classList.add('closing');
    setTimeout(() => api.confirmClose(), 200);
  } finally {
    closeHandled = false;
  }
});

document.body.addEventListener('animationend', (e) => {
  if (e.target === document.body) document.body.classList.remove('app-enter');
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    const top = topLayer();
    if (top === 'confirmLayer') settleConfirm(false);
    else if (top && top !== 'setupLayer') closeLayer(top);
    return;
  }
  // Enter or Space on a chart bar or timeline point picks that day.
  if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof Element) {
    const pick = event.target.closest('[data-day-key]');
    if (pick) {
      event.preventDefault();
      selectDay(pick.dataset.dayKey, { focusTitle: true, scroll: true });
      return;
    }
  }
  // Keep Tab inside the open layer, so keyboard users never land behind it.
  if (event.key === 'Tab' && topLayer()) {
    const layer = $(topLayer());
    const items = focusablesIn(layer);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && (document.activeElement === first || !layer.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !layer.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
    return;
  }
  if (event.key === 'F11') {
    event.preventDefault();
    api.toggleFullscreen();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !topLayer()) {
    const key = event.key.toLowerCase();
    if (key === 'k') {
      event.preventDefault();
      navigate('games');
      setTimeout(() => $('librarySearch').focus(), 50);
      return;
    }
    // The rest stay out of the way while typing in a field.
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const shortcuts = {
      p: () => navigate('playtime'),
      h: () => navigate('home'),
      g: () => navigate('games'),
      f: () => navigate('favorites'),
      n: () => openEditor('add'),
      ',': () => openSettings()
    };
    if (shortcuts[key]) {
      event.preventDefault();
      shortcuts[key]();
    }
  }
});

// A file dropped outside the editor must not navigate the window away.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

window.addEventListener('hashchange', () => {
  const next = routeFromHash();
  if (next === 'vault' && !state.vaultUnlocked) {
    requestAccess('vault');
    return;
  }
  state.route = next;
  renderRoute();
  animatePage(next);
});

api.onPlaytimeStarted(({ gameId } = {}) => {
  // A new session began: its saved list will change when it ends.
  if (gameId) state.sessionLogs.delete(gameId);
});
api.onPlaytimeUpdated(async ({ seconds, gameId } = {}) => {
  // A tracked game has closed: take its final totals from the Game folder.
  activeSession = null;
  lastActivity = Date.now();
  if (gameId) state.sessionLogs.delete(gameId);
  games = await api.getGames();
  refreshViews();
  showToast(`Quest complete: ${formatDuration(seconds)} recorded`);
});
api.onPlaytimeSaved(async (gameId) => {
  // Checkpoint: the game is still running. Refresh totals and the quest log.
  if (gameId) state.sessionLogs.delete(gameId);
  activeSession = await api.getActiveSession() || activeSession;
  games = await api.getGames();
  if (state.route === 'playtime') renderPlaytime();
  else updateSessionUI();
});
api.onPlaytimePhase((info) => {
  if (!activeSession || activeSession.gameId !== info.gameId) return;
  activeSession.phase = info.phase;
  if (info.exeName) activeSession.exeName = info.exeName;
  if (info.phase === 'following') showToast('The launcher closed. Following the game…');
  refreshViews();
});

// Live ticking while a session runs.
setInterval(() => {
  if (activeSession) {
    updateSessionUI();
    refreshStats();
  }
}, 1000);

playIntro();
reload().then(() => {
  if (!location.hash) history.replaceState(null, '', '#home');
  state.route = routeFromHash();
  if (state.route === 'vault') state.route = 'home'; // the vault always asks for the PIN first
  renderRoute();
  animatePage(state.route);
});
