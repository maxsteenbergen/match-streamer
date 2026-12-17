// Overlay driver: connects to the local SSE state feed and renders.
// Query params:
//   ?delay=15     subscribe to the delayed channel (score must not spoil video)
//   ?preview=1    checkerboard background for browser preview
//   ?static=1     never hide the scoreboard (renderer default ON)
//   ?scale=0.75   scoreboard size factor (default 0.75; 1 = original 620 px)
//
// News ticker: shows every OTHER Aspasia match. Live scores come from ONE
// separate /api/live?code=<match> call per match (the service probes the
// Nevobo /live endpoint for that match, serialised + rate-limit gated).

const params = new URLSearchParams(location.search);
const delay = Math.max(0, Number(params.get('delay')) || 0);
if (params.get('preview')) document.body.dataset.preview = '1';
// Scoreboard size: 620px design width × scale (0.4–1.5, default 0.75).
const sbScale = Math.min(1.5, Math.max(0.4, Number(params.get('scale')) || 0.75));
document.documentElement.style.setProperty('--sb-scale', String(sbScale));
// Logo height knob: ?logoH=52 (px, 24–160). Source: ?logo=/assets/xxx.png
// overrides the default. Default tries /assets/logo.svg, falls back to
// /assets/logo.png (clubs usually have a PNG); absent → hidden entirely.
const logoH = Math.min(160, Math.max(24, Number(params.get('logoH')) || 52));
document.documentElement.style.setProperty('--logo-h', String(logoH) + 'px');
const logoImg = document.getElementById('club-logo');
if (logoImg) {
  const logoSrc = params.get('logo') || '/assets/logo.svg';
  let triedPng = logoSrc.endsWith('.png');
  const gone = () => logoImg.remove();
  logoImg.addEventListener('error', () => {
    if (triedPng) gone();
    else { triedPng = true; logoImg.src = '/assets/logo.png'; }
  });
  // If the initial HTML src already failed before this script ran, re-assign
  // to retrigger the load (and the error listener).
  logoImg.src = logoSrc;
  if (logoImg.complete && logoImg.naturalWidth === 0 && !triedPng) {
    triedPng = true;
    logoImg.src = '/assets/logo.png';
  }
}

const el = (id) => document.getElementById(id);
const els = {
  sb: el('scoreboard'),
  ptsA: el('pts-a'), ptsB: el('pts-b'),
  nameA: el('name-a'), nameB: el('name-b'),
  setsA: el('sets-a'), setsB: el('sets-b'),
  serveA: el('serve-a'), serveB: el('serve-b'),
  timeout: el('timeout-banner'), timeoutTeam: el('timeout-team'),
};

// ===========================================================================
// Scoreboard (selected match) — driven by SSE state events.
// ===========================================================================

// Belt & suspenders for the boot race and beyond: the renderer verifies the
// page load, but an EventSource can also wedge later (verified 2026-12-17).
// Reload when (a) no state arrived within 20 s of page load, or (b) the SSE
// connection has been in error/reconnect state for >15 s. NOTE: quiet-match
// silence (no state CHANGES for a while) is normal and must NOT reload —
// a hung page is caught by the overlay-renderer's CDP heartbeat instead.
let gotState = false;
let loadedAt = Date.now();
let sseBrokenSince = 0;
setInterval(() => {
  const bootRace = !gotState && Date.now() - loadedAt > 20000;
  const sseDead = sseBrokenSince && Date.now() - sseBrokenSince > 15000;
  if (bootRace || sseDead) location.reload();
}, 5000);

let prev = { a: null, b: null };

function render(s) {
  // Open-stream mode (no match selected / deselected): NO scoreboard and NO
  // ticker — a fake "Team A 0-0 Team B" on a live open stream would be worse
  // than none, and the ticker's Nevobo probing is pointless without a match.
  const open = s.match?.mode === 'none';
  el('ticker')?.classList.toggle('hidden', open); // idempotent; covers the first render
  if (open !== openStream) {
    openStream = open;
    if (open) { tickerMatches = []; updateTicker(); }
    else refreshTicker();
  }
  const showSb = !open;
  els.sb.classList.toggle('hidden', !showSb);
  if (!showSb) return;

  const setsWon = s.setsWon || { a: 0, b: 0 };
  renderRow('a', s, setsWon);
  renderRow('b', s, setsWon);

  // Timeout banner
  const t = s.timeouts?.active;
  if (t) {
    els.timeoutTeam.textContent = (t.team === 'a' ? s.teams.a.name : s.teams.b.name) || '';
    els.timeout.classList.remove('hidden');
  } else {
    els.timeout.classList.add('hidden');
  }
}

function renderRow(team, s, setsWon) {
  const ptsEl = team === 'a' ? els.ptsA : els.ptsB;
  const nameEl = team === 'a' ? els.nameA : els.nameB;
  const setsEl = team === 'a' ? els.setsA : els.setsB;
  const serveEl = team === 'a' ? els.serveA : els.serveB;

  // Big left number = sets won by this team.
  setScore(ptsEl, setsWon[team] ?? 0, team);
  nameEl.textContent = s.teams[team]?.name || `Team ${team.toUpperCase()}`;
  serveEl.classList.toggle('on', s.serving === team);
  renderSetCols(setsEl, team, s);
}

function renderSetCols(container, team, s) {
  container.innerHTML = '';
  const totalSets = Math.max(4, s.sets.length);
  for (let i = 0; i < totalSets; i++) {
    const set = s.sets[i];
    const notStarted = !set;                       // no entry yet: set has not begun
    const myScore = set ? (team === 'a' ? set.a : set.b) : 0;
    const oppScore = set ? (team === 'a' ? set.b : set.a) : 0;
    const won = !!set?.complete && myScore > oppScore;
    const isCurrent = !notStarted && i === s.sets.length - 1;
    const col = document.createElement('div');
    col.className = 'setcol'
      + (won ? ' won' : '')
      + (isCurrent ? ' current' : '')              // ONLY the current set is bold
      + (notStarted ? ' notstarted' : '');         // not yet started: greyed out
    col.textContent = String(myScore);
    container.appendChild(col);
  }
}

function setScore(elm, val, side) {
  const v = String(val);
  if (elm.textContent !== v) {
    elm.textContent = v;
    elm.classList.remove('flash');
    void elm.offsetWidth; // restart CSS animation
    elm.classList.add('flash');
  }
  prev[side] = val;
}

// Compositor heartbeat: force one REAL (main-thread) paint per resend tick so
// CDP screencast keeps producing captures even when nothing else changes —
// otherwise the encoder composites the last transparent startup frame forever
// (logo/scoreboard invisible; verified 2026-12-17 in open-stream mode).
// Compositor-only CSS animations do NOT trigger screencast captures, so this
// must be a real style mutation: a 1 px element nudged left/right each tick.
const kaEl = document.getElementById('keepalive');
let kaPhase = 0;
// 100 ms = 10 paints/s: cheap (1 px damage) and ≥ the paced resend rate for
// any sane overlayRenderer.fps. (RESEND_MS lives in the node renderer, not here.)
if (kaEl) setInterval(() => {
  kaPhase = 1 - kaPhase;
  kaEl.style.left = kaPhase + 'px';
}, 100);

function connect() {
  const url = `/api/events?delay=${delay}`;
  const es = new EventSource(url);
  es.addEventListener('state', (ev) => {
    gotState = true;
    sseBrokenSince = 0;
    try { render(JSON.parse(ev.data)); } catch (e) { console.error('bad state event', e); }
  });
  es.onopen = () => { sseBrokenSince = 0; };
  es.onerror = () => {
    // EventSource reconnects automatically; keep the last state on screen.
    // Persistent failure (dead service) → the watchdog reloads.
    if (!sseBrokenSince) sseBrokenSince = Date.now();
  };
}

// ===========================================================================
// News ticker — other Aspasia matches, live via separate /api/live?code=
// calls (one per match; the service gates and spaces them at Nevobo).
// ===========================================================================

const TICKER_SPEED_PX_S = 90;   // scroll pace: content px per second
const TICKER_REFRESH_MS = 45000; // full refresh cycle (list + live scores)

let tickerMatches = [];          // [{code, home, away, startsAt, phase, live}]
let lastTickerJson = null;
// Open-stream mode (no match selected): the ticker is hidden and its Nevobo
// programme/live probing stops entirely.
let openStream = true;           // assumed until the first state event says otherwise

// Phase order: playing first, then upcoming, then the rest.
const PHASE_RANK = { now: 0, soon: 1, later: 2, past: 3 };
const phaseRank = (m) => PHASE_RANK[m.phase] ?? 9;

/**
 * One item: {teamA} [{curA - curB}] {teamB} / Set {N}  {setsWonA:setsWonB}
 * Finished matches show the sets score; matches without live data show time.
 */
function buildParts(m) {
  const parts = [{ text: m.home || '?', cls: 'tk-team' }];
  const live = m.live;
  if (live && (live.sets?.length || live.stand)) {
    const won = live.setsWon || live.stand || { a: 0, b: 0 };
    if (live.sets?.length) {
      const cur = live.sets[live.sets.length - 1];
      parts.push({ text: `[${cur.a} - ${cur.b}]`, cls: 'tk-score' });
      parts.push({ text: m.away || '?', cls: 'tk-team' });
      parts.push({ text: `/ Set ${live.sets.length}`, cls: 'tk-set' });
      parts.push({ text: `${won.a}:${won.b}`, cls: 'tk-final' });
    } else {
      parts.push({ text: `[${won.a} - ${won.b}]`, cls: 'tk-score' });
      parts.push({ text: m.away || '?', cls: 'tk-team' });
      parts.push({ text: live.status === 'finished' ? '· afgerond' : '· live', cls: 'tk-set' });
    }
  } else {
    const time = new Date(m.startsAt).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
    parts.push({ text: m.away || '?', cls: 'tk-team' });
    parts.push({ text: `· ${Number.isNaN(new Date(m.startsAt).getTime()) ? '' : time}`.trim(), cls: 'tk-score' });
  }
  return parts;
}

async function fetchLive(code) {
  try {
    const r = await fetch(`/api/live?code=${encodeURIComponent(code)}`);
    if (!r.ok) return null; // 429/5xx: keep previous data
    const d = await r.json();
    if (!d.ok) return null; // 404 → no livescore for this match
    if (!d.live) return null;
    return { sets: d.sets || [], setsWon: d.setsWon || null, stand: d.stand || null, status: d.status || null };
  } catch { return null; }
}

async function refreshTicker() {
  if (openStream) return;
  try {
    const r = await fetch('/api/matches');
    if (!r.ok) return;
    const d = await r.json();
    const selected = d.selectedCode;
    const all = [...(d.now || []), ...(d.soon || []), ...(d.later || []), ...(d.past || [])];
    const others = all.filter((m) => m.code && m.code !== selected);

    // Keep previously fetched live data so scores never flicker away mid-cycle.
    const prior = new Map(tickerMatches.map((m) => [m.code, m]));
    tickerMatches = others.map((m) => ({ ...m, live: prior.get(m.code)?.live ?? null }));
    updateTicker(); // programme info immediately (start times etc.)

    // Live scores: ONE separate call per match, playing matches first.
    for (const m of [...tickerMatches].sort((x, y) => phaseRank(x) - phaseRank(y))) {
      const live = await fetchLive(m.code);
      if (live) m.live = live; // on failure keep the previous score
    }
    updateTicker();
  } catch { /* keep the last known items on screen */ }
}

function updateTicker() {
  // Only touch the DOM when data actually changed: rebuilding on every SSE
  // event would restart the marquee animation each point (jumping text).
  const json = JSON.stringify(tickerMatches);
  if (json === lastTickerJson) return;
  lastTickerJson = json;
  renderTicker(tickerMatches);
}

function renderTicker(matches) {
  const track = el('ticker-track');
  if (!track) return;
  track.innerHTML = '';
  if (!matches.length) return;

  const mkSeq = () => {
    const seq = document.createElement('span');
    seq.className = 'ticker-seq';
    for (const m of matches) {
      const copy = document.createElement('span');
      copy.className = 'ticker-copy';
      for (const p of buildParts(m)) {
        const node = document.createElement('span');
        node.className = p.cls; // class names already carry the tk- prefix
        node.textContent = p.text;
        copy.appendChild(node);
      }
      seq.appendChild(copy);
    }
    return seq;
  };

  // Build ONE half of the loop, wide enough to fill the viewport so the
  // translateX(-50%) animation never shows a gap, then duplicate that half.
  track.appendChild(mkSeq());
  const viewport = track.parentElement?.clientWidth || 1280;
  const seqW = track.firstElementChild.getBoundingClientRect().width;
  const reps = Math.max(1, Math.ceil(viewport / Math.max(seqW, 1)));
  for (let i = 1; i < reps; i++) track.appendChild(mkSeq());
  const n = track.childNodes.length;
  for (let i = 0; i < n; i++) track.appendChild(track.childNodes[i].cloneNode(true));

  // Duration from actual content width → same visual speed for 3 or 30 items.
  const halfW = seqW * reps;
  track.style.animationDuration = `${Math.max(10, Math.round(halfW / TICKER_SPEED_PX_S))}s`;
}

function initTicker() {
  refreshTicker();
  setInterval(refreshTicker, TICKER_REFRESH_MS);
}

connect();
initTicker();
