#!/usr/bin/env node
// replay.js — play captured or mock events back into a RUNNING score-service
// at configurable speed. (For fully self-contained replay, run the service
// with --source replay:file.jsonl instead.)
//
//   node bin/replay.js --file events.jsonl --speed 2 [--target http://127.0.0.1:8080/api/inject] [--loop]

import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { logger } from '../lib/logger.js';

const _parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    file: { type: 'string' },
    target: { type: 'string', default: 'http://127.0.0.1:8080/api/inject' },
    speed: { type: 'string', default: '1' },
    loop: { type: 'boolean', default: false },
  },
});
const args = _parsed.values;
if (!args.file) { console.error('usage: replay.js --file capture.jsonl [--speed 2] [--loop]'); process.exit(2); }

const recs = (await readFile(args.file, 'utf8')).split('\n').filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .filter((r) => r.kind === 'event' && r.data != null)
  .sort((a, b) => a.at - b.at);

if (!recs.length) { console.error('no events in file'); process.exit(1); }
logger.info(`replaying ${recs.length} events at speed=${args.speed} → ${args.target}`);

const post = (data) => fetch(args.target, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ raw: data }),
}).then((r) => { if (!r.ok) logger.warn(`inject rejected: HTTP ${r.status}`); })
  .catch((e) => logger.error(`inject failed: ${e.message}`));

do {
  let prev = recs[0].at;
  for (const r of recs) {
    const gap = r.at - prev;
    prev = r.at;
    if (Number(args.speed) > 0 && gap > 0) await new Promise((s) => setTimeout(s, gap / Number(args.speed)));
    await post(r.data);
  }
  logger.info('replay pass done');
} while (args.loop);
