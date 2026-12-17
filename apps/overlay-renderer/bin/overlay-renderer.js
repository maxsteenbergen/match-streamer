#!/usr/bin/env node
// overlay-renderer — drives the HTML overlay in headless Chromium and writes
// PNG frames (1280x720, alpha) to stdout. FFmpeg reads them via
// `-f image2pipe -i pipe:<fd>` and composites with the overlay filter.
//
// CPU profile: Chromium only repaints when pixels change (CDP screencast).
// We re-send the LAST frame at a steady rate (default 5 fps) so ffmpeg's
// image2pipe input never stalls, while real render work stays near zero when
// the scoreboard is static.
//
// Usage (usually supervised; stdout goes into ffmpeg):
//   node bin/overlay-renderer.js --url http://127.0.0.1:8080/overlay?delay=15 [--fps 5]
//
// Requires chromium on PATH (or CHROMIUM_BIN env var).

import { spawn } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { logger } from '../../score-service/lib/logger.js';

const _parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8080/overlay?delay=15&static=1' },
    fps: { type: 'string', default: '30' },
    'chromium-bin': { type: 'string' },
    // Explicit chromium user-data dir. Needed when chromium runs under a
    // hardened systemd unit (ProtectSystem=strict): the default data dir
    // under $HOME is then on a read-only filesystem and chromium aborts
    // with "Failed to create headless user data directory container".
    // Point it at a path listed in the unit's ReadWritePaths (e.g.
    // /var/lib/aspasia/chromium on the appliance). Unset = chromium default.
    'user-data-dir': { type: 'string' },
    width: { type: 'string', default: '1280' },
    height: { type: 'string', default: '720' },
  },
});
const args = _parsed.values;

const W = Number(args.width), H = Number(args.height);
const RESEND_MS = Math.round(1000 / Number(args.fps));

const chromium = args['chromium-bin'] || process.env.CHROMIUM_BIN || 'chromium';
const chromeArgs = [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  '--window-size=' + W + ',' + H,
  '--remote-debugging-port=0',
  ...(args['user-data-dir'] ? ['--user-data-dir=' + args['user-data-dir']] : []),
  'about:blank',
];
logger.info(`launching ${chromium}`);
const proc = spawn(chromium, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });

// chromium prints "DevTools listening on ws://..." on stderr
const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('chromium did not report DevTools port')), 15000);
  proc.stderr.on('data', (d) => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
  proc.on('exit', (c) => { clearTimeout(timer); reject(new Error(`chromium exited early (${c})`)); });
});
logger.info('devtools: ' + wsUrl);

// The debugging target we want is the page target, not the browser ws.
// Target list lives on the DevTools HTTP endpoint root: http://127.0.0.1:PORT/json
const httpBase = new URL(wsUrl.replace(/^ws:/, 'http:')).origin;
let targets = [];
for (let i = 0; i < 20; i++) {
  try { targets = await (await fetch(`${httpBase}/json`)).json(); } catch { /* http not up yet */ }
  if (targets.find((t) => t.type === 'page')) break;
  await sleep(250);
}
const page = targets.find((t) => t.type === 'page');
if (!page) throw new Error(`no page target (got ${targets.length} targets)`);
const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise((r) => ws.once('open', r));

let msgId = 0;
const pending = new Map();
function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}

// Chromium wedge watchdog (verified 2026-12-17): the headless chromium can
// hang silently — the page freezes (DOM, timers, screencast) while this node
// keeps re-sending the LAST frame, freezing the on-air scoreboard forever.
// The page cannot detect its own hang, so heartbeat from here: every 5 s a
// trivial Runtime.evaluate; ANY incoming CDP message (answer or screencast
// frame) proves the browser is pumping. 10 s of total silence → exit; the
// supervisor restarts renderer + encoder (~10 s stream blip).
let lastCdpTrafficAt = Date.now();
ws.on('message', () => { lastCdpTrafficAt = Date.now(); });
setInterval(() => {
  try { ws.send(JSON.stringify({ id: ++msgId, method: 'Runtime.evaluate', params: { expression: '1' } })); }
  catch { process.exit(2); } // CDP socket dead
  if (Date.now() - lastCdpTrafficAt > 10000) {
    logger.error('chromium not answering CDP heartbeat — restarting renderer');
    process.exit(2);
  }
}, 5000);
ws.on('message', (data) => {
  const msg = JSON.parse(data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
  }
  if (msg.method === 'Page.screencastFrame') {
    // keep the latest frame; ack immediately so chromium keeps producing
    lastFrame = Buffer.from(msg.params.data, 'base64');
    ws.send(JSON.stringify({ id: ++msgId, method: 'Page.screencastFrameAck', params: { sessionId: msg.params.sessionId } }));
  }
});

let lastFrame = null;

// stdout = frame pipe. Re-send the last frame at a steady rate; send a fresh
// frame immediately when screencast delivers one.
//
// PACING: image2pipe assigns each PNG the NEXT nominal-frame timestamp, so the
// overlay clock advances per SENT frame. If sends drift slow (setInterval
// coalescing!), the overlay clock falls behind the camera clock and the whole
// filtergraph paces down to it → choppy output. So we pace with a drift-
// corrected loop: always schedule the next send at (last + interval) on the
// monotonic clock, and catch up immediately when a send fires late.
let stdoutOk = true;
process.stdout.on('error', (e) => {
  // stdout (frame pipe) broke — EXIT so the supervisor restarts us cleanly.
  // Staying alive muted wedges the whole pipeline: encoder restarts then get
  // no frames and idle forever ("no frame within 15s").
  logger.error('stdout closed: ' + e.message);
  process.exit(2);
});

function writeFrame(buf) {
  if (!stdoutOk || !buf) return;
  // image2pipe: raw PNG bytes back-to-back works with -f image2pipe
  try { process.stdout.write(buf); } catch { /* downstream gone */ }
}

// Startup: emit an immediate FULL-SIZE transparent PNG so the overlay pts
// clock starts at t≈0 instead of stalling the whole filtergraph for
// chromium's warmup (~2 s of primary frames would otherwise be
// CFR-duplicated). The frame MUST be W×H, not a 1×1 placeholder: image2pipe
// renegotiates the stream (and re-initializes the filtergraph, restarting
// the anullsrc audio branch from pts 0 → "Non-monotonic DTS" churn) when a
// frame's dimensions differ from the previous one. All frames in the stream
// must share one size. The overlay chain scales it; it is fully transparent.
function crc32(buf) {
  let c, table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makeTransparentPng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); // full frame size
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  // raw scanlines: per row filter byte 0 + W fully transparent RGBA pixels
  const idat = deflateSync(Buffer.alloc(H * (1 + W * 4))); // all zeros
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
// Start the paced loop IMMEDIATELY with the transparent startup frame as
// lastFrame: this keeps the overlay pts clock aligned with wallclock from
// t≈0 (no chromium-warmup lag). When screencast delivers the first real
// frame, lastFrame swaps in seamlessly within one 33 ms tick.
lastFrame = makeTransparentPng();
writeFrame(lastFrame);
pacedResendLoop();

await send('Page.enable');// Transparent stage: without this, screencast flattens alpha onto an opaque
// background and the camera feed would be hidden behind an opaque frame.
await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
// Navigate + VERIFY the overlay page actually loaded. The page is served by
// score-service, and at boot the stream unit can start while it is still
// binding: a refused connection leaves chromium's error page on screen —
// which screencast would then put on air forever. Retry until the overlay
// DOM exists; the transparent startup frame keeps flowing meanwhile, so the
// encoder never sees garbage.
await send('Runtime.enable');
for (;;) {
  await send('Page.navigate', { url: args.url });
  await sleep(1500); // let the page connect its SSE and render the first state
  let ready = false;
  try {
    const r = await send('Runtime.evaluate', {
      expression: "!!document.getElementById('stage') && !!document.getElementById('scoreboard')",
      returnByValue: true,
    });
    ready = !!r?.result?.value;
  } catch { /* evaluate failed: page not loaded yet */ }
  if (ready) break;
  logger.warn(`overlay page not ready (${args.url}) — retrying in 2 s`);
  await sleep(2000);
}
// everyNthFrame stays 1: captures follow the page's REAL paints, and the
// page guarantees one paint per resend tick via the keepalive element in
// overlay.js (compositor-only CSS animations do NOT trigger captures —
// verified Pi 5, 2026-12-17: a static page produced zero frames). The CPU
// fix for the old 60 Hz flood is the reduced paint rate, not the sample rate.
await send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: W, maxHeight: H });

logger.info(`streaming overlay frames to stdout (${W}x${H} PNG, paced ${RESEND_MS}ms resend)`);
// NOTE: screencast frames are NOT written immediately — that would push the
// frame count (and thus the image2pipe pts clock) ahead of schedule. The
// paced loop (already running since startup) picks new frames up within
// one interval.

function pacedResendLoop() {
  // Drift-corrected pacing with CATCH-UP: each tick owns one frame slot at
  // exactly RESEND_MS spacing on the monotonic schedule; a late tick fires
  // immediately (setTimeout 0) so the average rate is exactly the nominal
  // one. NEVER resync-drop slots: every shed slot is a permanent frame-count
  // deficit vs the encoder's count-based overlay pts — it showed up on air
  // as scoreboard lag ratcheting ~2.5 min/hour (verified 2026-12-17).
  let next = Date.now();
  const tick = () => {
    if (!stdoutOk) return;
    writeFrame(lastFrame);
    next += RESEND_MS;
    setTimeout(tick, Math.max(0, next - Date.now()));
  };
  tick();
}

// Keep process alive; exit with chromium.
proc.on('exit', (c) => { logger.warn(`chromium exited (${c}); renderer ends`); process.exit(1); });
process.on('SIGTERM', () => { proc.kill('SIGTERM'); process.exit(0); });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
