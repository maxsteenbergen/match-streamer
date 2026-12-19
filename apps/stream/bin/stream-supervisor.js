#!/usr/bin/env node
// stream-supervisor — owns the single encode and all distribution.
//
// Architecture:
//   encoder (ffmpeg, one pass) ──flv──▶ MediaMTX (localhost) ──┬─ pusher ffmpeg -c copy → YouTube
//                                                             └─ pusher ffmpeg -c copy → Twitch
//  - Each pusher restarts independently with backoff; a destination that keeps
//    failing is SHED (dropped, retried after cooldown) without touching the rest.
//  - Link health is measured from the streams themselves (encoder `-progress`:
//    speed / dropped frames; pusher stalls + reconnect counts). No speed-test.
//  - Sustained congestion → profile step-down (restart encoder at lower
//    bitrate). Stability with headroom → step-up. Hysteresis on both.
//  - Writes /run/aspasia/stream-status.json for the local status page.
//
// Zero dependencies. Node >= 18.

import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { backoffMs } from '../../score-service/lib/util.js';
import { buildEncoderArgs, buildPusherArgs, PROFILES } from '../lib/profiles.js';
import { setLogLevel, logger } from '../../score-service/lib/logger.js';

const _parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    config: { type: 'string' },
    'log-level': { type: 'string', default: 'info' },
    'dry-run': { type: 'string' },
  },
});
const args = _parsed.values;
setLogLevel(args['log-level']);

let cfg = await readConfig(args.config);
const runDir = cfg.runDir || '/run/aspasia';
const stateDir = '/var/lib/aspasia';

// Secrets: cfg.secretsFile, else .env / secrets.env next to the config or cwd.
const secrets = {};
{
  const here = args.config ? dirname(resolve(args.config)) : process.cwd();
  const candidates = cfg.secretsFile
    ? [cfg.secretsFile]
    : [join(here, '.env'), join(here, 'secrets.env'), '.env', 'secrets.env'];
  for (const p of candidates) {
    if (loadSecretsFile(p)) { logger.info(`secrets: loaded ${p}`); break; }
  }
}

// Redact stream keys from ALL supervisor output: ffmpeg prints the full ingest
// URL (key included) when a connection fails, and its stderr is inherited into
// the same file. Keys must never land in logs.
const secretStrings = [
  ...Object.entries(secrets).filter(([k]) => k.startsWith('STREAM_KEY_')).map(([, v]) => v),
  ...Object.entries(process.env).filter(([k, v]) => k.startsWith('STREAM_KEY_') && v).map(([, v]) => v),
].filter((v) => v && v.length >= 8);
/** Redact stream keys from a string. Used for logs AND stream-status.json —
 *  ffmpeg prints the full ingest URL (key included) on connection failures,
 *  and pusher stderr slices land in the status file + unauthenticated API. */
function redact(s) {
  let out = typeof s === 'string' ? s : String(s);
  for (const k of secretStrings) out = out.split(k).join('<redacted>');
  return out;
}
for (const stream of [process.stdout, process.stderr]) {
  const orig = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => orig(redact(typeof chunk === 'string' ? chunk : chunk.toString()), ...rest);
}

// ---------------- state ----------------
const state = {
  profile: cfg.stream?.startProfile || 'high',
  destinations: {},      // name -> {state, detail, attempts, shedUntil}
  encoder: null,
  startedAt: Date.now(),
};
let encoderProc = null;
let encoderProgress = { speed: 1, fps: 0, bitrateKbps: 0, dropped: 0, dupFrames: 0, outTimeSec: 0 };
let dropBase = 0;
let congestionWindow = [];
let stableWindow = [];
let stepDowns = 0;

const ORDER = ['high', 'balanced', 'low', 'emergency'];

async function readConfig(path) {
  if (!path) {
    return {
      input: { mode: 'lavfi-test' },
      audio: { enabled: true, device: null, denoiser: 'afftdn' },
      encoder: { type: 'libx264', preset: 'veryfast' },
      overlay: { mode: 'none' },
      output: { mode: 'single', url: 'rtmp://127.0.0.1:8000/aspasia' },
      destinations: {},
    };
  }
  return JSON.parse(await readFile(path, 'utf8'));
}

function streamKey(envName, file) {
  // Secrets come from env, a .env-style file (runbook format: KEY=value),
  // or a bare key file — never from config, never logged.
  if (process.env[envName]) return process.env[envName].trim();
  if (secrets[envName]) return secrets[envName];
  if (file) {
    try { return readFileSync(file, 'utf8').trim(); } catch { /* below */ }
  }
  return null;
}

/** Parse a .env-style secrets file (KEY=value lines; quotes tolerated). */
function loadSecretsFile(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return false; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const val = m[2].replace(/^["']|["']$/g, '');
    if (val) secrets[m[1]] = val;
  }
  return true;
}

// ---------------- status ----------------
async function writeStatus() {
  const obj = {
    at: new Date().toISOString(),
    profile: state.profile,
    bitrateKbps: PROFILES[state.profile]?.videoKbps,
    encoder: {
      ok: !!encoderProc,
      state: encoderProc ? 'running' : 'stopped',
      speed: Number(encoderProgress.speed.toFixed(2)),
      fps: encoderProgress.fps,
      dropped: encoderProgress.dropped,
      dupFrames: encoderProgress.dupFrames,
      bitrateKbps: encoderProgress.bitrateKbps,
    },
    destinations: Object.fromEntries(Object.entries(state.destinations).map(([k, v]) => [k, {
      ok: v.stateName === 'live' || v.stateName === 'pushing',
      state: v.stateName, detail: v.detail, attempts: v.attempts,
    }])),
    stepDowns,
  };
  try {
    await mkdir(runDir, { recursive: true });
    await writeFile(`${runDir}/stream-status.json`, JSON.stringify(obj, null, 2));
  } catch (e) {
    logger.warn(`cannot write stream-status.json: ${e.message}`);
  }
}

// ---------------- overlay renderer (optional, owns the frame pipe) ----------------
let rendererProc = null;
let rendererRestarting = false;
let rendererReady = false;

function waitForFirstFrame(stream, timeoutMs) {
  return new Promise((resolve) => {
    if (!stream) return resolve(false);
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); stream.removeListener('data', onData); stream.removeListener('end', onEnd); resolve(v); };
    const t = setTimeout(() => finish(false), timeoutMs);
    const onData = () => finish(true);
    const onEnd = () => finish(false);
    stream.on('data', onData);
    stream.on('end', onEnd);
  });
}

// Chromium orphans: if the renderer (or the whole unit) dies without reaping,
// chromium keeps running detached (PPID 1) holding the profile SingletonLock —
// every later chromium then exits 21 ("profile in use") and the renderer
// crash-loops forever. Kill leftovers scoped to OUR profile path and clear
// stale singleton links before every renderer start.
function cleanupOrphanChromium(userDataDir) {
  if (!userDataDir) return;
  return new Promise((resolve) => {
    // Only chromium instances carry `--user-data-dir=<path>` with '=' in their
    // cmdline; the renderer node uses a space-separated form, so it never matches.
    execFile('pkill', ['-9', '-f', `user-data-dir=${userDataDir}`], () => resolve());
  }).then(() => Promise.all(
    ['SingletonLock', 'SingletonCookie', 'SingletonSocket']
      .map((f) => rm(join(userDataDir, f), { force: true }).catch(() => {})),
  ));
}

async function startRenderer() {
  if (!cfg.overlayRenderer || cfg.overlayRenderer.mode === 'none') return null;
  const profileDir = cfg.overlayRenderer.userDataDir;
  if (profileDir) await cleanupOrphanChromium(profileDir);
  const script = new URL('../../overlay-renderer/bin/overlay-renderer.js', import.meta.url).pathname;
  const args = [
    script,
    '--url', cfg.overlayRenderer.url || 'http://127.0.0.1:8080/overlay?delay=15&static=1',
    '--fps', String(cfg.overlayRenderer.fps || 5),
  ];
  if (cfg.overlayRenderer.chromiumBin) args.push('--chromium-bin', cfg.overlayRenderer.chromiumBin);
  // Hardened-unit chromium needs a writable data dir (see renderer notes).
  if (cfg.overlayRenderer.userDataDir) args.push('--user-data-dir', cfg.overlayRenderer.userDataDir);
  logger.info(`starting overlay renderer (${cfg.overlayRenderer.chromiumBin || 'chromium'})`);
  rendererReady = false;
  rendererProc = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  rendererProc.on('error', (err) => logger.error(`renderer spawn failed: ${err.message}`));
  rendererProc.on('exit', (code) => {
    logger.warn(`overlay renderer exited (${code}) — restarting it and the encoder`);
    rendererProc = null;
    if (!stopping && !rendererRestarting) {
      rendererRestarting = true;
      setTimeout(() => {
        rendererRestarting = false;
        stopEncoder(); // encoder's overlay pipe got EOF; restart to reconnect
      }, 1000);
    }
  });
  return rendererProc;
}

function stopRenderer() {
  if (rendererProc) { const p = rendererProc; rendererProc = null; p.kill('SIGTERM'); }
}

// ---------------- camera co-process (Pi CSI: rpicam-vid) ----------------
// Runtime orientation (admin UI -> score service -> /var/lib file -> polled
// here). Axis-aligned transforms only: the camera ISP rejects 90/270
// ("transforms requiring transpose not supported" — verified 2026-12-19);
// a side-mount needs a config edit with swapped width/height instead.
const CAM_ORIENT_FILE = '/var/lib/aspasia/cam-orientation.json';
function readCamOrientation() {
  try {
    const d = JSON.parse(readFileSync(CAM_ORIENT_FILE, 'utf8'));
    return { rotate: Number(d.rotate) || 0, hflip: !!d.hflip, vflip: !!d.vflip };
  } catch { return { rotate: 0, hflip: false, vflip: false }; }
}
function stripOrientationArgs(args) {
  // --rotation takes a value; --hflip/--vflip are flags
  const out = [];
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '--rotation') { k++; continue; }
    if (args[k] === '--hflip' || args[k] === '--vflip') continue;
    out.push(args[k]);
  }
  return out;
}
function orientationArgs(o) {
  const out = [];
  if (o.rotate === 180) out.push('--rotation', '180');
  if (o.hflip) out.push('--hflip');
  if (o.vflip) out.push('--vflip');
  return out;
}
let lastCamOrientation = null;
// libcamera sensors are not readable by ffmpeg directly (raw Bayer device),
// so rpicam-vid runs as a co-process doing the ISP conversion and streams
// raw YUV420 frames on its stdout, which the encoder reads as a rawvideo
// pipe input. Same ownership pattern as the overlay renderer: spawn → feed
// → restart on exit, with the encoder restarted alongside on pipe loss.
let camProc = null;
let camRestarting = false;

function startCamera() {
  if (cfg.input?.mode !== 'rpicam') return null;
  const i = cfg.input;
  const bin = i.bin || 'rpicam-vid';
  const args = [
    '--width', String(i.width || 1536),
    '--height', String(i.height || 864),
    '--framerate', String(i.fps || 30),
    '--timeout', '0', // run until killed (the default 5 s would end the feed)
    '--nopreview',
    '--output', '-',
    ...stripOrientationArgs(i.extraArgs || []), // e.g. exposure/AWB locks for 50 Hz gyms
    ...orientationArgs(readCamOrientation()),
  ];
  logger.info(`starting camera co-process: ${bin} ${i.width}x${i.height}@${i.fps || 30}`);
  camProc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  camProc.on('error', (err) => {
    logger.error(`rpicam-vid spawn failed: ${err.message}`);
    camProc = null;
    if (!stopping) setTimeout(startCamera, 5000);
  });
  camProc.on('exit', (code) => {
    logger.warn(`rpicam-vid exited (${code}) — restarting it and the encoder`);
    camProc = null;
    if (!stopping && !camRestarting) {
      camRestarting = true;
      setTimeout(() => {
        camRestarting = false;
        stopEncoder(); // encoder's camera pipe got EOF; restart to reconnect
      }, 1000);
    }
  });
  return camProc;
}

function stopCamera() {
  if (camProc) { const p = camProc; camProc = null; p.kill('SIGTERM'); }
}

// ---------------- encoder ----------------
async function startEncoder() {
  const profile = state.profile;
  const dests = enabledDestinations();
  let output;
  if (!dests.length) {
    // No destinations: local sink only (home test / dry run).
    output = cfg.output?.url
      ? { mode: 'single', url: cfg.output.url }
      : { mode: 'relay', url: cfg.relay?.url || 'rtmp://127.0.0.1:8000/aspasia' };
  } else {
    output = { mode: cfg.output?.mode || 'relay', ...outputArgs() };
  }

  const overlay = cfg.overlayRenderer && cfg.overlayRenderer.mode !== 'none'
    ? { mode: 'pipe', fps: cfg.overlayRenderer.fps || 5 }
    : (cfg.overlay || { mode: 'none' });

  // fd layout (spawn stdio index = fd number):
  //   overlay + camera: fd3 = overlay PNG frames, fd4 = camera YUV frames, fd5 = progress
  //   camera only:      fd3 = camera YUV frames, fd4 = progress
  //   overlay only:     fd3 = overlay PNG frames, fd4 = progress
  //   none:             fd3 = progress
  const camPipe = cfg.input?.mode === 'rpicam';
  let overlayFd = null, camFd = null, progressFd;
  if (camPipe && overlay.mode === 'pipe') { overlayFd = 3; camFd = 4; progressFd = 5; }
  else if (camPipe) { camFd = 3; progressFd = 4; }
  else if (overlay.mode === 'pipe') { overlayFd = 3; progressFd = 4; }
  else progressFd = 3;

  if (overlay.mode === 'pipe') {
    if (!rendererProc) await startRenderer(); // first, so its stdout can feed fd 3
    // Wait for the renderer's first frame before spawning ffmpeg so the
    // image2pipe overlay input has data when the complex filtergraph binds
    // (cold start race → "Error binding filtergraph inputs" → ffmpeg exits).
    rendererReady = await waitForFirstFrame(rendererProc?.stdout, 15000);
    if (!rendererReady) {
      logger.warn('overlay renderer produced no frame within 15s — retrying');
      // Don't idle forever: retry. If the renderer is wedged (EPIPE-muted),
      // the exit handler / renderer restart will eventually replace it.
      setTimeout(() => startEncoder().catch(() => {}), 5000);
      return;
    }
  } else {
    rendererReady = true;
  }

  // Camera pipe: NO first-frame wait. ffmpeg binds a rawvideo input purely
  // from argv (-video_size / -pixel_format / -framerate), so a slow camera
  // start only delays the first frame instead of failing the filtergraph
  // bind. Never peek at this stream: a consumed 'data' chunk would shift
  // the fixed-size YUV frame alignment permanently.
  if (camPipe) {
    if (!camProc) startCamera();
    if (!camProc) {
      logger.warn('rpicam-vid could not be started — retrying');
      setTimeout(() => startEncoder().catch(() => {}), 5000);
      return;
    }
  }

  const encArgs = buildEncoderArgs({
    profile,
    encoder: cfg.encoder,
    input: camPipe ? { ...cfg.input, fd: camFd } : cfg.input,
    audio: cfg.audio,
    overlay: overlay.mode === 'pipe' ? { ...overlay, fd: overlayFd } : overlay,
    output,
    progressFd,
  });

  logger.info(`starting encoder: profile=${profile} → ${dests.map((d) => d.name).join(', ') || 'local sink'}`);
  // fd 0-2 = std; pipe fds per the layout above (frame pipes from the
  // owning co-process, progress from a fresh pipe). ffmpeg gets
  // `-progress pipe:<progressFd>`.
  const stdio = ['ignore', 'ignore', 'inherit'];
  for (let f = 3; f <= progressFd; f++) {
    if (f === camFd) stdio[f] = camProc.stdout;               // raw YUV frames
    else if (f === overlayFd) stdio[f] = rendererProc.stdout; // PNG frames
    else stdio[f] = 'pipe';                                    // -progress
  }
  encoderProc = spawn('ffmpeg', encArgs, { stdio });
  encoderProgress = { speed: 1, fps: 0, bitrateKbps: 0, dropped: 0, dupFrames: 0, outTimeSec: 0 };
  dropBase = 0;

  let pbuf = '';
  const progressStream = encoderProc.stdio[progressFd];
  if (progressStream) {
    progressStream.on('data', (d) => {
      pbuf += d;
      let i;
      while ((i = pbuf.indexOf('\n')) >= 0) {
        const line = pbuf.slice(0, i).trim(); pbuf = pbuf.slice(i + 1);
        const [k, v] = line.split('=');
        if (!k) continue;
        if (k === 'speed') encoderProgress.speed = parseFloat(v) || 0;
        if (k === 'fps') encoderProgress.fps = parseFloat(v) || 0;
        if (k === 'bitrate') encoderProgress.bitrateKbps = Math.round((parseFloat(v) || 0) * 1000);
        if (k === 'drop_frames') encoderProgress.dropped = parseInt(v, 10) || 0;
        if (k === 'dup_frames') encoderProgress.dupFrames = parseInt(v, 10) || 0;
        if (k === 'out_time_us') encoderProgress.outTimeSec = (parseInt(v, 10) || 0) / 1e6;
      }
    });
  }

  encoderProc.on('error', (err) => {
    logger.error(`encoder spawn failed: ${err.message}`);
    encoderProc = null;
    if (!stopping) setTimeout(startEncoder, 5000);
  });
  encoderProc.on('exit', (code, signal) => {
    logger.warn(`encoder exited (code=${code} signal=${signal})`);
    encoderProc = null;
    if (!stopping) {
      // The renderer's stdout pipe broke with the encoder (EPIPE mutes it) —
      // restart the renderer too so the next attempt gets frames.
      stopRenderer();
      // Same for the camera co-process: its pipe died with the encoder, so
      // the next encoder run needs a fresh rpicam-vid on a fresh pipe.
      stopCamera();
      setTimeout(() => startEncoder().catch(() => {}), 2000); // auto-recover
    }
    writeStatus();
  });
  writeStatus();
}

function stopEncoder() {
  if (encoderProc) { const p = encoderProc; encoderProc = null; p.kill('SIGTERM'); }
}

function stopAll() {
  stopEncoder();
  stopRenderer();
  stopCamera();
}

// ---------------- destinations ----------------
function enabledDestinations() {
  return Object.entries(cfg.destinations || {})
    .filter(([, d]) => d.enabled !== false)
    .map(([name, d]) => ({ name, ...d }));
}

function outputArgs() {
  if ((cfg.output?.mode || 'relay') === 'single') {
    const d = enabledDestinations()[0];
    if (!d) throw new Error('no destination enabled');
    return { url: destUrl(d) };
  }
  return { url: cfg.relay?.url || 'rtmp://127.0.0.1:8000/aspasia' };
}

function destUrl(d) {
  const key = streamKey(d.keyEnv || `STREAM_KEY_${d.name.toUpperCase()}`, d.keyFile);
  if (!key) {
    logger.error(`stream key for ${d.name} missing (env ${d.keyEnv} or file ${d.keyFile})`);
    return null;
  }
  return `${d.ingest.replace(/\/$/, '')}/${key}`;
}

class Pusher {
  constructor(dest) {
    this.dest = dest;
    this.proc = null;
    this.attempts = 0;
    this.stateName = 'init';
    this.detail = '';
    this.shedUntil = 0;
    this.stopped = false;
    this.paused = false;
  }

  set(st, detail = '') {
    this.stateName = st;
    this.detail = redact(detail); // detail can carry ffmpeg stderr (ingest URL + key)
    state.destinations[this.dest.name] = this;
    writeStatus();
  }

  start() {
    if (this.stopped || this.paused) return;
    const url = destUrl(this.dest);
    if (!url) { this.set('no-key', 'stream key missing'); scheduleRetry(this, 60000); return; }
    if (Date.now() < this.shedUntil) { this.set('shed', 'cooldown'); scheduleRetry(this, Math.max(1000, this.shedUntil - Date.now())); return; }

    this.attempts++;
    this.set('connecting', `attempt ${this.attempts}`);
    const pullUrl = cfg.relay?.url || 'rtmp://127.0.0.1:8000/aspasia';
    // progressFd 3 = stdio[3] in the spawn stdio array below — MUST match or
    // the progress pipe goes unread, fills (~64 KB), and ffmpeg wedges
    // writing its own status (stall → watchdog kill → session churn).
    this.proc = spawn('ffmpeg', buildPusherArgs({
      relayUrl: pullUrl, destUrl: url, progressFd: 3,
    }), { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] }); // fd2 = stderr, fd3 = progress

    let errbuf = '';
    this.proc.stderr.on('data', (d) => {
      errbuf = (errbuf + d).slice(-4000);
      if (/Connection refused|Connection timed out|Failed to update|Error|error/i.test(d.toString())) {
        this.detail = d.toString().trim().slice(0, 160);
      }
    });
    // progress fd4: a pusher that falls behind reports speed < 1
    let pbuf = '';
    this.lastProgressAt = Date.now();
    this.proc.stdio[3]?.on('data', (d) => {
      this.lastProgressAt = Date.now();
      pbuf += d;
      let i;
      while ((i = pbuf.indexOf('\n')) >= 0) {
        const line = pbuf.slice(0, i).trim(); pbuf = pbuf.slice(i + 1);
        const [k, v] = line.split('=');
        if (k === 'speed') this.speed = parseFloat(v) || 0;
      }
    });
    // Progress-stall watchdog: ffmpeg reports progress every second, so 30 s
    // of silence means the process is hung (e.g. blocked writing to a
    // half-closed ingest socket — see profiles.js rw_timeout note). Kill it;
    // the 'exit' handler reconnects.
    this.stallTimer = setInterval(() => {
      if (this.stopped || this.paused || !this.proc) return;
      if (Date.now() - this.lastProgressAt > 30000) {
        logger.warn(`pusher ${this.dest.name} progress stalled >30s — killing for reconnect`);
        this.proc.kill('SIGKILL'); // no graceful exit possible; it's stuck in a syscall
      }
    }, 10000);

    this.proc.on('error', (err) => {
      clearInterval(this.stallTimer);
      this.proc = null;
      this.set('error', `spawn failed: ${err.message}`);
      scheduleRetry(this, backoffMs(Math.min(this.attempts, 6), 3000, 60000));
    });
    this.proc.on('exit', () => {
      clearInterval(this.stallTimer);
      this.proc = null;
      if (this.stopped || this.paused) return;
      this.reconnects = (this.reconnects || 0) + 1;
      // Include the captured stderr tail (redacted) — without it, "why did
      // the ingest drop us" is unanswerable (detail regex often misses).
      logger.warn(`pusher ${this.dest.name} exited; reconnect #${this.reconnects} — last stderr: ${errbuf.split('\n').slice(-3).join(' | ')}`);
      this.set('reconnect', this.detail);
      scheduleRetry(this, backoffMs(Math.min(this.attempts, 6), 3000, 60000));
      checkShed(this);
    });
    this.set('pushing');
  }

  stop() {
    this.stopped = true;
    clearInterval(this.stallTimer);
    this.proc?.kill('SIGTERM');
  }

  pause() {
    if (this.paused || this.stopped) return;
    this.paused = true;
    clearTimeout(retryTimers.get(this.dest.name));
    clearInterval(this.stallTimer);
    if (this.proc) { const p = this.proc; this.proc = null; p.kill('SIGTERM'); }
    this.set('paused', 'go-live off');
  }

  resume() {
    if (this.stopped) return;
    // robust: handles both the flag-paused and display-only-paused states
    if (this.proc) { this.paused = false; return; }
    this.paused = false;
    this.attempts = 0;
    this.reconnects = 0;
    this.shedUntil = 0;
    this.start();
  }
}

const retryTimers = new Map();
function scheduleRetry(pusher, ms) {
  if (pusher.stopped || pusher.paused) return;
  // Per-destination restart cooldown (restartCooldownSec, default 0).
  // YouTube Stream-now needs >= 5 min between session restarts; reconnecting
  // sooner leaves the dashboard stuck on "Preparing stream".
  const cd = (pusher.dest.restartCooldownSec || 0) * 1000;
  const wait = Math.max(ms, cd);
  clearTimeout(retryTimers.get(pusher.dest.name));
  retryTimers.set(pusher.dest.name, setTimeout(() => pusher.start(), wait));
}

function checkShed(pusher) {
  // Too many failures in a row → shed this destination for a cooldown.
  if (pusher.reconnects >= (cfg.adapt?.shedAfterFails || 6)) {
    pusher.reconnects = 0;
    pusher.attempts = 0;
    const cooldown = (cfg.adapt?.shedCooldownSec || 120) * 1000;
    pusher.shedUntil = Date.now() + cooldown;
    logger.warn(`shedding destination ${pusher.dest.name} for ${cooldown / 1000}s`);
    pusher.set('shed', 'too many failures');
  }
}

const pushers = new Map();

// ---------------- link-health / adaptation ----------------
const WINDOW_MS = 10000;
setInterval(() => {
  if (!encoderProc) return;
  // Encoder warmup: the first seconds report misleading speed/out_time.
  if (encoderProgress.outTimeSec < 10) return;
  const congested =
    encoderProgress.speed < 0.9 ||
    (encoderProgress.dropped - dropBase) > 0;
  dropBase = encoderProgress.dropped;
  congestionWindow.push(congested);
  stableWindow.push(encoderProgress.speed > 0.97 && encoderProgress.dropped === 0);
  if (congestionWindow.length > (cfg.adapt?.windowCount || 2)) congestionWindow.shift();
  if (stableWindow.length > (cfg.adapt?.stepUpWindows || 30)) stableWindow.shift();

  // Step DOWN: sustained congestion (all recent windows bad)
  if (congestionWindow.length >= 2 && congestionWindow.every(Boolean) && stepDowns < 10) {
    const idx = ORDER.indexOf(state.profile);
    const next = ORDER[Math.min(idx + 1, ORDER.length - 1)];
    if (next !== state.profile) {
      logger.warn(`link congestion: stepping down ${state.profile} → ${next} (encoder restart)`);
      state.profile = next;
      stepDowns++;
      restartEncoderAtNewProfile();
    }
    congestionWindow = [];
  }

  // Step UP: long stable period with encoder keeping up. Never step above
  // maxProfile (clamped in ORDER): lower index = higher quality.
  if (stableWindow.length >= (cfg.adapt?.stepUpWindows || 30) && stableWindow.every(Boolean)) {
    const idx = ORDER.indexOf(state.profile);
    const max = ORDER.indexOf(cfg.stream?.maxProfile || 'high');
    const next = ORDER[Math.max(idx - 1, Math.max(max, 0))];
    if (next !== state.profile) {
      logger.info(`link stable: stepping up ${state.profile} → ${next}`);
      state.profile = next;
      restartEncoderAtNewProfile();
    }
    stableWindow = [];
  }
  writeStatus().catch(() => {});
}, WINDOW_MS);

function restartEncoderAtNewProfile() {
  stopEncoder(); // 'exit' handler restarts it at the new profile
}

// ---------------- main ----------------
let stopping = false;
let liveEnabled = true;

async function readLiveEnabled() {
  // Boot default = config preference stream.autoStreamOnBoot (fail closed:
  // unset = OFF). The /run flag (tmpfs) is the SESSION toggle: the admin
  // page's Ga live / Stop stream writes it, and it wins until the next
  // reboot.
  try {
    const d = JSON.parse(await readFile(join(runDir, 'stream-live.json'), 'utf8'));
    return d.enabled !== false;
  } catch { /* fall through to config */ }
  return cfg.stream?.autoStreamOnBoot === true;
}

async function syncLiveEnabled() {
  const next = await readLiveEnabled();
  if (next === liveEnabled) return;
  liveEnabled = next;
  logger.info(`go-live ${liveEnabled ? 'ENABLED' : 'DISABLED'}`);
  if (!liveEnabled) {
    for (const p of pushers.values()) p.pause();
  } else {
    for (const p of pushers.values()) p.resume();
  }
}

async function main() {
  liveEnabled = await readLiveEnabled();
  // Ensure MediaMTX is up before the encoder starts pushing to it (best effort).
  await waitForRelay(cfg.relay?.url, 15000).catch(() => logger.warn('relay not confirmed; encoder will still start'));

  // Relay mode: encoder → MediaMTX → pushers per destination.
  // 'single' output mode: the encoder pushes DIRECTLY to the first enabled
  // destination — no relay, no pushers (a home/Mac test or single-platform venue).
  if ((cfg.output?.mode || 'relay') !== 'single') {
    for (const d of enabledDestinations()) {
      const p = new Pusher(d);
      pushers.set(d.name, p);
    }
  }
  await startEncoder();
  // Start pushers only once the encoder is actually producing output. The
  // old fixed 3 s delay raced the overlay renderer's chromium warm-up: the
  // pusher died on an unpublished relay and its retry then burned the
  // destination's restart cooldown (5 min on YouTube). Poll out_time; hard
  // cap so a broken encoder can't hold pushers hostage forever.
  const t0 = Date.now();
  const waitPublished = setInterval(() => {
    if (encoderProgress.outTimeSec >= 2 || Date.now() - t0 > 30000) {
      clearInterval(waitPublished);
      if (liveEnabled) {
        for (const p of pushers.values()) p.start();
      } else {
        // pause() (not set()): the paused FLAG must be set, else the later
        // go-live resume() is a no-op and the pushers stay paused forever
        // (verified 2026-12-17: supervisor booted with go-live off, Ga live
        // click never resumed).
        for (const p of pushers.values()) p.pause();
      }
    }
  }, 500);

  // Poll the go-live flag (toggled via admin UI). runDir is tmpfs so default
  // is ON after reboot — preserving the plug-in-and-go safe ritual.
  setInterval(() => {
    syncLiveEnabled().catch(() => {});
    // runtime camera orientation: a change restarts the camera co-process,
    // whose exit cascades into an encoder restart with the new args (~5 s blip)
    if (cfg.input?.mode === 'rpicam') {
      const o = readCamOrientation();
      const key = JSON.stringify(o);
      if (lastCamOrientation === null) lastCamOrientation = key; // boot: already applied
      else if (key !== lastCamOrientation) {
        lastCamOrientation = key;
        logger.info(`cam orientation changed: ${key} — restarting camera + encoder`);
        stopCamera(); // rpicam-vid exit cascades: stopEncoder -> auto-restart
      }
    }
  }, 5000);
}

function waitForRelay(url, timeoutMs) {
  if (!url) return Promise.resolve();
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: u.hostname, port: Number(u.port) || 1935, timeout: 3000 });
    sock.once('connect', () => { sock.destroy(); resolve(); });
    sock.once('error', reject);
    sock.once('timeout', () => { sock.destroy(); reject(new Error('relay timeout')); });
    setTimeout(() => reject(new Error('relay wait timeout')), timeoutMs);
  });
}

process.on('SIGTERM', () => {
  stopping = true;
  pushers.forEach((p) => p.stop());
  stopAll();
  process.exit(0);
});

main().catch((e) => { logger.error('supervisor failed', e); process.exit(1); });
