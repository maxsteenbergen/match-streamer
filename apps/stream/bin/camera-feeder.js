#!/usr/bin/env node
// camera-feeder: owns the rpicam-vid co-process and feeds the encoder's
// rawvideo input without EOF. See docs/08-camera-feeder-plan.md.
//
// Spawned by the stream supervisor with:
//   stdio: ['ignore', 'pipe', 'inherit', 'ipc']
//   --frame-bytes N --width W --height H --fps N --rotate R [--hflip] [--vflip]
//   --input-json '<cfg.input as JSON>'
// The supervisor wires feeder.stdout as the encoder's input fd and sends
// {cmd: 'restart-camera', orientation} over IPC for orientation changes.

import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { writeSync } from 'node:fs';
import { FrameFeeder } from '../lib/camera-feeder-core.js';
import { logger } from '../../score-service/lib/logger.js';

const _parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    'frame-bytes': { type: 'string' },
    width: { type: 'string' },
    height: { type: 'string' },
    fps: { type: 'string', default: '30' },
    rotate: { type: 'string', default: '0' },
    hflip: { type: 'boolean', default: false },
    vflip: { type: 'boolean', default: false },
    'input-json': { type: 'string' },
  },
});
const a = _parsed.values;
const frameBytes = Number(a['frame-bytes']);
const fps = Number(a.fps) || 30;
const width = Number(a.width);
const height = Number(a.height);
const inputCfg = JSON.parse(a['input-json'] || '{}');
const bin = inputCfg.bin || 'rpicam-vid';
let orientation = { rotate: Number(a.rotate) || 0, hflip: !!a.hflip, vflip: !!a.vflip };

// Bulk data goes through fs.writeSync, NOT process.stdout: Node's
// process.stdout.write() on a socket/pipe buffers internally and the
// feeder spun at 100% CPU with zero bytes delivered (verified
// 2026-12-19). writeSync blocks until the kernel pipe accepts the bytes —
// the encoder's read pace then throttles the feeder naturally.
function writeAll(buf) {
  let off = 0;
  while (off < buf.length) {
    try {
      off += writeSync(1, buf, off, buf.length - off);
    } catch (e) {
      // EPIPE: the encoder died — the supervisor will SIGTERM us shortly.
      // Hold the pace until then instead of spinning on a dead fd.
      logger.warn(`feeder write failed (${e.code || e.message}) — holding`);
      const until = Date.now() + 100;
      while (Date.now() < until) { /* brief hold */ }
    }
  }
}

const feeder = new FrameFeeder({
  frameBytes,
  width,
  height,
  fps,
  write: writeAll,
  onHoldChange: (active) => {
    try { process.send?.({ event: 'hold', active }); } catch { /* ipc gone */ }
  },
});

process.on('message', (m) => {
  if (m?.cmd === 'restart-camera') {
    orientation = m.orientation || orientation;
    logger.info(`feeder: restarting camera (rotate=${orientation.rotate} hflip=${orientation.hflip} vflip=${orientation.vflip})`);
    restartCamera();
  }
});

process.on('SIGTERM', () => {
  logger.info('feeder: SIGTERM — exiting with the supervisor');
  if (cam) cam.kill('SIGTERM');
  process.exit(0);
});
process.on('SIGINT', () => process.exit(0));

let cam = null;
let respawnTimer = null;

function stripOrientationArgs(list) {
  // --rotation takes a value; --hflip/--vflip are flags
  const out = [];
  for (let k = 0; k < list.length; k++) {
    if (list[k] === '--rotation') { k++; continue; }
    if (list[k] === '--hflip' || list[k] === '--vflip') continue;
    out.push(list[k]);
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

function cameraArgs() {
  return [
    '--width', String(width), '--height', String(height),
    '--framerate', String(fps),
    '--timeout', '0', '--nopreview', '--output', '-',
    ...stripOrientationArgs(inputCfg.extraArgs || []),
    ...orientationArgs(orientation),
  ];
}

function startCamera() {
  feeder.onCameraStart(); // accumulator reset + hold exit
  cam = spawn(bin, cameraArgs(), { stdio: ['ignore', 'pipe', 'inherit'] });
  cam.stdout.on('data', (c) => feeder.onCameraData(c));
  cam.on('exit', (code) => {
    cam = null;
    logger.warn(`rpicam-vid exited (${code}) — hold-mode until respawn`);
    feeder.onCameraGone();
    respawnTimer = setTimeout(startCamera, 1000);
  });
  cam.on('error', (e) => logger.error(`camera spawn failed: ${e.message}`));
  logger.info(`feeder: camera started (rotate=${orientation.rotate} hflip=${orientation.hflip} vflip=${orientation.vflip})`);
}

function restartCamera() {
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  if (cam) cam.kill('SIGTERM'); // the exit handler holds + respawns with the new orientation
  else startCamera();
}

startCamera();
logger.info(`feeder: running (frameBytes=${frameBytes} fps=${fps})`);
