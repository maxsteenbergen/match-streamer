#!/usr/bin/env node
// capture.js — record raw Nevobo livescore events (SSE/Mercure) to JSONL.
//
//   node bin/capture.js --match-url 'https://api.nevobo.nl/competitie/wedstrijden/…' \
//        --out events.jsonl [--seconds 7200]
//
// Records probes + raw event payloads exactly as delivered, with epoch-ms
// timestamps so replay can reproduce timing. To replay:
//   node bin/replay.js --file events.jsonl --speed 2
// or run the service with: --source replay:events.jsonl

import { parseArgs } from 'node:util';
import { appendFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NevoboClient, parseMercureHub } from '../lib/nevobo.js';
import { sleep } from '../lib/util.js';
import { logger } from '../lib/logger.js';

const _parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    'match-url': { type: 'string' },
    out: { type: 'string', default: 'capture.jsonl' },
    seconds: { type: 'string', default: '7200' },
    'user-agent': { type: 'string' },
  },
});
const args = _parsed.values;
if (!args['match-url']) {
  console.error('usage: capture.js --match-url <metadata-or-live-url> --out file.jsonl [--seconds N]');
  process.exit(2);
}

const out = resolve(args.out);
await writeFile(out, `{"kind":"capture-meta","at":${Date.now()},"matchUrl":${JSON.stringify(args['match-url'])},"schemaVersion":"openapi-documented-2026-11"}\n`);

const append = (rec) => appendFile(out, `${JSON.stringify(rec)}\n`).catch((e) => logger.error(`capture write: ${e.message}`));

const client = new NevoboClient(
  {
    match: { metadataUrl: args['match-url'] },
    userAgent: args['user-agent'] || 'NevoboStreamer-capture/1.0.0 (contact@example.com)',
    stallTimeoutSec: 120,
  },
  {
    mapLivescoreEvent: (x) => x, // capture does not need mapping
    mapMetadata: (x) => x,
    onState: () => {},
    onUnavailable: () => logger.warn('livescore not available for this match (404) — nothing to capture'),
    capture: (rec) => append(rec),
  },
);

const seconds = Number(args.seconds);
client.start().catch((e) => logger.error('capture source crashed', e));
logger.info(`capturing to ${out} for ${seconds}s — Ctrl-C to stop earlier`);
await sleep(seconds * 1000);
client.stop();
logger.info('capture done');
process.exit(0);
