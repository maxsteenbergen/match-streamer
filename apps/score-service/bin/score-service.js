#!/usr/bin/env node
// score-service entrypoint.
//
// Default flow (venue operation):
//   starts IDLE → admin page lists the club's real programme (Nevobo RSS,
//   one request) → operator selects a match → the livescore feed for THAT
//   match starts (metadata + /live probe + Mercure SSE, 404→manual rule).
//
// Dev sources (no internet needed):
//   --source mock            synthetic match
//   --source replay:<file>   captured JSONL
//
// Manual scoring is always available over REST regardless of source.
//
// Examples:
//   node bin/score-service.js --config ../../config/config.mac.json
//   node bin/score-service.js --source mock --delay 0

import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { Server, writeScoreTxt } from '../lib/server.js';
import { MatchResolver } from '../lib/resolve.js';
import { DelayedTimeline, applyLivescore, applyMetadata, derive, emptyState, manualAction } from '../lib/state.js';
import { NevoboSource, MockSource, ReplaySource } from '../lib/sources.js';
import {
  FIXTURES, fixtureMetadata, fixtureTeams, mapLivescoreEvent, mapMetadata, mapPouleindeling, mapSporthal, mapTeam, metadataToState,
} from '../lib/mapping/nevobo.js';
import { setLogLevel, logger } from '../lib/logger.js';

const _parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    config: { type: 'string' },
    source: { type: 'string', default: 'nevobo' },
    capture: { type: 'string' },
    port: { type: 'string' },
    delay: { type: 'string', default: '15' },
    speed: { type: 'string', default: '1' },
    'match-url': { type: 'string' },
    'log-level': { type: 'string', default: 'info' },
    'run-dir': { type: 'string' },
    host: { type: 'string' },
    insecure: { type: 'boolean', default: false },
    loop: { type: 'boolean', default: false },
  },
});
const args = _parsed.values;
setLogLevel(args['log-level']);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
let cfg = {
  app: { name: 'NevoboStreamer', version: '1.0.0', contact: 'contact@example.com' },
  server: { host: '0.0.0.0', port: 8080 },
  overlay: { scoreDelaySec: 15 },
  nevobo: {
    baseUrl: 'https://api.nevobo.nl',
    mercureTopicParam: 'match',
    stallTimeoutSec: 90,
    // club: { iri: '/relatiebeheer/verenigingen/ckl9s0b', code: 'CKL9S0B', name: 'Aspasia' }
  },
  match: { metadataUrl: null, components: null },
  runDir: '/run/aspasia',
  assetsDir: null,
};
if (args.config) {
  cfg = { ...cfg, ...JSON.parse(await readFile(resolve(args.config), 'utf8')) };
}
if (args['match-url']) cfg.match = { ...cfg.match, metadataUrl: args['match-url'] };
if (args.port) cfg.server.port = Number(args.port);
if (args.host) cfg.server.host = args.host;
if (args['run-dir']) cfg.runDir = args['run-dir'];
cfg.overlay.scoreDelaySec = Number(args.delay);
const runDir = cfg.runDir;

const userAgent = `${cfg.app.name}/${cfg.app.version} (${cfg.app.contact})`;
const isDevSource = args.source === 'mock' || args.source.startsWith('replay');

// ---------------------------------------------------------------------------
// State store + delayed timeline
// ---------------------------------------------------------------------------
let currentMatch = null;     // { code, label, metadataUrl, … } | null (idle)

// Selection persistence: an admin-selected match survives service restarts
// and power loss. The saved metadataUrl is reused directly (no re-resolution),
// so a venue reboot before internet is up still points at the right match;
// the source retries connecting on its own (404 → manual mode as usual).
const SELECTION_FILE = resolve(runDir, 'selection.json');
async function saveSelection(m) {
  try {
    await mkdir(runDir, { recursive: true });
    await writeFile(SELECTION_FILE, JSON.stringify(
      { code: m.code, metadataUrl: m.metadataUrl, savedAt: new Date().toISOString() },
      null, 2,
    ) + '\n');
  } catch (e) { logger.warn(`could not persist match selection: ${e.message}`); }
}
async function loadSelection() {
  try { return JSON.parse(await readFile(SELECTION_FILE, 'utf8')); }
  catch { return null; }
}
async function clearSelection() {
  try { await rm(SELECTION_FILE, { force: true }); } catch { /* */ }
}

const state = emptyState(null);
state.match.mode = isDevSource ? (args.source.startsWith('replay') ? 'replay' : 'mock') : 'none';
const timeline = new DelayedTimeline(1800); // keep 30 min

// Dev sources get fixture metadata immediately so overlays never show "Team A".
if (state.match.mode === 'mock' || state.match.mode === 'replay') {
  const meta = fixtureMetadata();
  if (meta) {
    const [teamA, teamB] = fixtureTeams();
    applyMetadata(state, metadataToState(meta, {
      teamA, teamB, sporthal: mapSporthal(FIXTURES.sporthal),
    }));
  }
}

// ---------------------------------------------------------------------------
// Capture (--capture file): raw events + probes, JSONL
// ---------------------------------------------------------------------------
const captureFile = args.capture || null;
// Size-capped capture: keep ONE previous generation (file.1); the current file
// is rotated once it exceeds maxCaptureBytes. Bounds SD wear; a live match is
// a few MB at most, so the cap only bites on long captures/mock runs.
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
let captureRecords = 0;
const rotateCapture = async () => {
  try {
    const s = await stat(captureFile);
    if (s.size < MAX_CAPTURE_BYTES) return;
    await rename(captureFile, `${captureFile}.1`);
    logger.info(`capture rotated at ${s.size} bytes → ${captureFile}.1`);
  } catch { /* stat fails = file absent; nothing to rotate */ }
};
const captureSink = async (rec) => {
  if (!captureFile) return;
  try {
    if ((++captureRecords & 0x3ff) === 0) await rotateCapture(); // check size every 1024 records
    await appendFile(captureFile, `${JSON.stringify(rec)}\n`);
  }
  catch (e) { logger.error(`capture write failed: ${e.message}`); }
};

// ---------------------------------------------------------------------------
// Nevobo handlers (shared by every selected match)
// ---------------------------------------------------------------------------
const mappingHandlers = {
  mapLivescoreEvent, mapMetadata, mapTeam, mapPouleindeling, mapSporthal,
  capture: captureSink,
  onMetadata: (meta) => {
    applyMetadata(state, metadataToState(meta, meta.related || {}));
    timeline.push(state);
    server.broadcast(state);
    writeScoreTxt(runDir, state);
    schedulePreMatchReprobes(meta.scheduledAt);
  },
  onState: onMappedEvent,
  onUnavailable: () => {
    state.match.mode = 'manual';
    state.match.feedOk = false;
    state.match.feedLastEventAt = null;
    timeline.push(state);
    server.broadcast(state);
    logger.warn('livescore unavailable (404) → manual scoring mode; one re-probe per set start');
  },
  onMode: (mode) => {
    if (mode === 'live' && state.match.mode !== 'manual') state.match.mode = 'nevobo';
    if (mode === 'manual-unavailable') state.match.mode = 'manual';
  },
};

function onMappedEvent(mapped) {
  if (!mapped) return;
  // Manual override: while the operator owns the score (state.match
  // .manualOverride, see onManual), source events are ignored — otherwise the
  // next feed event undoes the correction within seconds. Released only via
  // the resume-feed action (or a match switch / reset, which build fresh state).
  if (state.match.manualOverride) return;
  const { changed } = applyLivescore(state, mapped);
  if (changed || !timeline.snapshots.length) timeline.push(state);
  if (changed) {
    server.broadcast(state);
    writeScoreTxt(runDir, state);
    maybeRetryLiveAtSetBoundary();
  }
}

// Rule 3: if livescore was 404, allow ONE retry at each set boundary.
let lastSetCount = 0;
function maybeRetryLiveAtSetBoundary() {
  if (state.sets.length !== lastSetCount) {
    lastSetCount = state.sets.length;
    if (activeClient?.mode === 'manual-unavailable' && cfg.nevobo?.liveRetryPerSet !== false) {
      logger.info(`set ${state.sets.length} started: single /live re-probe`);
      activeClient.retryLive();
    }
  }
}

// Pre-match: a 404 before the match may just mean livescore is not active yet.
// BOUNDED re-probes around the scheduled start (no polling loop).
const scheduledReprobes = new Set();
function schedulePreMatchReprobes(scheduledAt) {
  if (!scheduledAt) return;
  const t = Date.parse(scheduledAt);
  if (!Number.isFinite(t)) return;
  for (const offsetMs of [2 * 60000, 30 * 60000]) {
    const when = t + offsetMs;
    if (when <= Date.now()) continue;
    if (scheduledReprobes.has(offsetMs)) continue;
    scheduledReprobes.add(offsetMs);
    setTimeout(() => {
      if (activeClient?.mode === 'manual-unavailable') {
        logger.info('scheduled /live re-probe (pre-match fallback window)');
        activeClient.retryLive();
      }
    }, when - Date.now());
  }
}

// ---------------------------------------------------------------------------
// Match switching: the admin page drives this (POST /api/select {code})
// ---------------------------------------------------------------------------
let activeSource = null;
let activeClient = null; // NevoboClient of the active source (for retryLive)
const resolver = new MatchResolver({
  baseUrl: cfg.nevobo.baseUrl,
  clubIri: cfg.nevobo.club?.iri || null,
  userAgent,
});

async function selectMatchByCode(code) {
  if (!cfg.nevobo.club?.iri) {
    throw new Error('config.nevobo.club.iri missing — cannot resolve matches');
  }
  const w = await resolver.resolve(code); // throws .notFound when absent
  const metadataUrl = new URL(w['@id'], cfg.nevobo.baseUrl).toString();
  const match = {
    code: w.code,
    label: w.code,
    metadataUrl,
    uuid: w.uuid ?? null,
    scheduledAt: w.tijdstip ?? null,
    status: w.status?.waarde ?? null,
  };
  await startNevoboFor(match);
  return match;
}

async function startNevoboFor(match) {
  // stop previous source cleanly
  activeSource?.stop();
  activeSource = null;
  activeClient = null;

  // fresh state for the new match; keep nothing from the previous one
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, emptyState(match.metadataUrl));
  state.match.mode = 'probing';
  lastSetCount = 0;
  scheduledReprobes.clear();
  timeline.clear?.();
  currentMatch = match;
  saveSelection(match);

  activeSource = new NevoboSource({
    baseUrl: cfg.nevobo.baseUrl,
    userAgent,
    match: { metadataUrl: match.metadataUrl },
    mercureTopicParam: cfg.nevobo.mercureTopicParam,
    stallTimeoutSec: cfg.nevobo.stallTimeoutSec,
    requestTimeoutMs: cfg.nevobo.requestTimeoutMs,
  }, mappingHandlers);
  activeClient = activeSource.client;
  await activeSource.start();
  timeline.push(state);
  server.broadcast(state);
  logger.info(`match selected: ${match.code} → ${match.metadataUrl}`);
}

async function deselectMatch() {
  if (isDevSource) throw new Error('match deselection disabled while running a dev source (mock/replay)');
  activeSource?.stop();
  activeSource = null;
  activeClient = null;
  scheduledReprobes.clear();
  currentMatch = null;
  await clearSelection();
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, emptyState(null));
  state.match.mode = 'none';
  lastSetCount = 0;
  timeline.clear?.();
  timeline.push(state);
  server.broadcast(state);
  writeScoreTxt(runDir, state);
  logger.info('match deselected — idle (open stream, no scoring)');
  return { ok: true, state };
}

// Dev sources (mock / replay) — started once, never switched.
function startDevSource() {
  if (args.source === 'mock') {
    activeSource = new MockSource({ onEvent: (data) => mappingHandlers.onState(mapLivescoreEvent(data)) });
  } else { // replay:<file>
    activeSource = new ReplaySource({
      file: args.source.slice(7),
      speed: Number(args.speed),
      loop: !!args.loop,
      onEvent: (data) => mappingHandlers.onState(mapLivescoreEvent(data)),
      onEnd: () => logger.info('replay finished (state retained)'),
    });
  }
}

// ---------------------------------------------------------------------------
// HTTP server + delayed SSE loop
// ---------------------------------------------------------------------------
const server = new Server({
  host: cfg.server.host,
  port: cfg.server.port,
  // Boot default for the go-live flag when /run/aspasia/stream-live.json is
  // absent (tmpfs). Must match the supervisor's fail-closed default — the
  // dashboard must not claim "streaming" when the truth is unknown
  // (2026-12-19: default-ON here vs OFF in the supervisor showed AAN on the
  // dashboard all day while nothing was pushed).
  autoStreamOnBoot: cfg.stream?.autoStreamOnBoot === true,
  assetsDir: cfg.assetsDir,
  // env ASPASIA_UI_PASSWORD is preferred (secrets.env); --insecure opts out of
  // the fail-closed localhost binding when no password is set (dev only)
  auth: { password: cfg.server?.password || undefined, insecure: !!args.insecure },
  runDir,
  baseUrl: cfg.nevobo.baseUrl,
  userAgent,
  club: cfg.nevobo.club || null,
  // Boot-time auto-preselection: pick the club's nearest upcoming HOME match
  // by team priority (H/D alternating by index, then non-H/D by second
  // letter). Set match.autoSelect: false to disable.
  autoSelect: cfg.match?.autoSelect !== false,
  resolver,
  store: {
    getState: () => state,
    getSelectedMatch: () => currentMatch,
    onSelectMatch: async (code) => {
      if (isDevSource) throw new Error('match selection disabled while running a dev source (mock/replay)');
      const match = await selectMatchByCode(code);
      return {
        ok: true,
        match: { code: match.code, scheduledAt: match.scheduledAt, status: match.status, metadataUrl: match.metadataUrl },
        state,
      };
    },
    onDeselectMatch: async () => deselectMatch(),
    onManual: (action) => {
      // resume-feed: hand score control back to the source (manual page button).
      if (action?.type === 'resume-feed') {
        state.match.manualOverride = false;
        state.match.mode = isDevSource
          ? (args.source.startsWith('replay') ? 'replay' : 'mock')
          : (activeClient?.mode === 'live' ? 'nevobo' : state.match.mode);
        logger.info(`manual override released → mode=${state.match.mode}`);
        timeline.push(state);
        server.broadcast(state);
        writeScoreTxt(runDir, state);
        return state;
      }
      const prevMode = state.match.mode;
      manualAction(state, action);
      // 'reset' wipes team names along with the score — refetch metadata
      // immediately so the overlay keeps real names (else placeholders sit
      // there until the hourly refresh).
      if (action?.type === 'reset') activeSource?.client?.refreshMetadata?.().catch(() => {});
      const scoreAction = ['point', 'undo', 'next-set', 'correct-set', 'reset'].includes(action.type);
      if (scoreAction) {
        // deliberate: manual overrides feed — source events are now ignored
        // until the operator resumes the feed (manual page button). This holds
        // after 'reset' too: the operator scored by hand, the feed stays off.
        state.match.manualOverride = true;
        if (prevMode === 'nevobo') {
          state.match.mode = 'manual';
          logger.info('manual scoring action while feed active → mode=manual');
        }
      }
      timeline.push(state);
      server.broadcast(state);
      writeScoreTxt(runDir, state);
      return state;
    },
    onInject: (raw) => {
      const ev = mapLivescoreEvent(raw);
      if (!ev) return { ok: false, error: 'unmapped event (see capture file)' };
      onMappedEvent(ev);
      return { ok: true };
    },
    getRedactedConfig: () => ({
      app: cfg.app,
      match: { metadataUrl: currentMatch?.metadataUrl ?? cfg.match?.metadataUrl ?? null, components: cfg.match?.components },
      overlay: cfg.overlay,
      source: isDevSource ? args.source : 'nevobo (admin-selected)',
    }),
  },
});

await server.listen();

// Boot-time auto-preselection: fire and forget — it fetches the club
// programme (15 s timeout) and never blocks the API or the watchdog.
server.autoSelectOnBoot().catch((e) => logger.warn(`auto-select failed: ${e.message}`));

// systemd watchdog heartbeat. The unit declares WatchdogSec=30, which makes
// systemd SIGABRT the process if it never sends WATCHDOG=1 — without this
// heartbeat the score service was silently executed every 30 s since boot
// (verified on the Debian VM dry run: 131 kills). systemd sets NOTIFY_SOCKET
// and WATCHDOG_USEC in our environment only when the unit declares a
// watchdog; beat at 1/3 of the limit via systemd-notify (ships with
// systemd — keeps the app zero-dependency; node cannot send unix datagrams
// natively).
if (process.env.NOTIFY_SOCKET && process.env.WATCHDOG_USEC) {
  const intervalMs = Math.max(1000, Math.round(parseInt(process.env.WATCHDOG_USEC, 10) / 3000));
  const beat = () => execFile('systemd-notify', ['WATCHDOG=1'], () => {});
  beat();
  const beatTimer = setInterval(beat, intervalMs);
  beatTimer.unref?.();
  logger.info(`systemd watchdog heartbeat every ${Math.round(intervalMs / 1000)}s`);
} else {
  logger.info('no systemd watchdog (NOTIFY_SOCKET unset) — heartbeat disabled');
}

// Delayed SSE viewers pull their snapshot here.
setInterval(() => {
  const now = Date.now();
  for (const c of server.clients) {
    if (c.delaySec <= 0) continue;
    // Pre-match: the timeline only fills when state changes, so a fresh boot
    // with no feed/manual activity would leave delayed viewers a blank screen
    // forever. Until the first snapshot exists, show the CURRENT pre-match
    // state (team names, no scores) — nothing to spoil.
    let snap = timeline.at(now - c.delaySec * 1000);
    if (!snap && !timeline.snapshots.length) snap = state;
    if (snap && snap.updatedAt !== c.lastSent) {
      c.lastSent = snap.updatedAt;
      try { c.res.write(`event: state\ndata: ${JSON.stringify(snap)}\n\n`); }
      catch { server.clients.delete(c); }
    }
  }
}, 1000);

// Boot
if (isDevSource) {
  startDevSource();
  await activeSource.start();
} else if (cfg.match?.metadataUrl && !cfg.nevobo?.requireSelection) {
  // Optional: a config-pinned match still works, but the admin page is the way.
  const m = { code: 'config', label: 'config', metadataUrl: cfg.match.metadataUrl };
  await startNevoboFor(m).catch((e) => logger.error('startup match failed', e));
} else {
  // Restore the last admin-selected match (survives restarts / power loss).
  const saved = await loadSelection();
  if (saved?.metadataUrl) {
    const m = { code: saved.code || 'saved', label: saved.code || 'saved', metadataUrl: saved.metadataUrl };
    await startNevoboFor(m).catch((e) => logger.error('restoring saved selection failed', e));
    if (currentMatch) logger.info(`restored saved selection: ${saved.code}`);
  }
  if (!currentMatch) logger.info('idle: no match selected — open the admin page and pick one');
}

process.on('SIGTERM', () => { activeSource?.stop(); server.close(); process.exit(0); });
process.on('SIGINT', () => { activeSource?.stop(); server.close(); process.exit(0); });
