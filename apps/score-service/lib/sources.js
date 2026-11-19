// Source drivers: where match-state updates come from.
//  - NevoboSource   : live Mercure feed via NevoboClient (production)
//  - ReplaySource   : captured JSONL, replayed at configurable speed
//  - MockSource     : synthetic match (documented schema) for no-internet tests
// Manual scoring is NOT a source: manual actions are always accepted via REST.

import { readFile } from 'node:fs/promises';
import { NevoboClient } from './nevobo.js';
import { logger } from './logger.js';

export class NevoboSource {
  constructor(cfg, handlers) { this.client = new NevoboClient(cfg, handlers); }
  async start() { this.client.start().catch((e) => logger.error('nevobo source crashed', e)); }
  stop() { this.client.stop(); }
}

export class ReplaySource {
  /**
   * file: JSONL written by capture: {"at":<epochMs>, kind:"event"|"probe", data}
   * speed: 0 = as fast as possible; 1 = real time; 2 = twice as fast…
   * loop: restart from the top when the file ends.
   */
  constructor({ file, speed = 1, loop = false, onEvent, onEnd }) {
    this.file = file;
    this.speed = speed;
    this.loop = loop;
    this.onEvent = onEvent;
    this.onEnd = onEnd;
    this._stopped = false;
    this._timer = null;
  }

  async start() {
    const text = await readFile(this.file, 'utf8');
    const recs = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
      .filter((r) => r.kind === 'event' && r.data != null)
      .sort((a, b) => a.at - b.at);
    if (!recs.length) { logger.warn(`replay file has no events: ${this.file}`); this.onEnd?.(); return; }
    logger.info(`replay: ${recs.length} events from ${this.file} at speed=${this.speed}`);

    const emitAll = async () => {
      let prev = recs[0].at;
      for (const r of recs) {
        if (this._stopped) return;
        const gap = r.at - prev;
        prev = r.at;
        if (this.speed > 0 && gap > 0) {
          await new Promise((res) => { this._timer = setTimeout(res, gap / this.speed); });
        }
        this.onEvent?.(r.data);
      }
      if (this._stopped) return;
      if (this.loop) {
        logger.info('replay: looping');
        await emitAll();
      } else {
        this.onEnd?.();
      }
    };
    emitAll().catch((e) => logger.error('replay crashed', e));
  }

  stop() { this._stopped = true; clearTimeout(this._timer); }
}

/**
 * MockSource: generates a full synthetic match against the documented
 * CompetitieLivescore schema. Lets the entire system (overlay, stream, delay)
 * be tested with zero internet and zero captures.
 */
export class MockSource {
  constructor({ onEvent, onEnd, intervalMs = 2000 }) {
    this.onEvent = onEvent;
    this.onEnd = onEnd;
    this.intervalMs = intervalMs;
    this._stopped = false;
  }

  start() {
    const sets = [[0, 0]];
    let stand = [0, 0];
    let i = 0;
    const tick = () => {
      if (this._stopped) return;
      const cur = sets[sets.length - 1];
      const serving = (i % 2 === 0) ? 0 : 1; // alternate for demo purposes
      cur[serving] += 1;
      const setIndex = sets.length - 1;
      const target = setIndex === 4 ? 15 : 25;
      const [p, q] = cur;
      const done = (p >= target || q >= target) && Math.abs(p - q) >= 2;
      if (done) {
        stand = [stand[0] + (p > q ? 1 : 0), stand[1] + (q > p ? 1 : 0)];
        if (stand[0] >= 3 || stand[1] >= 3) {
          this.onEvent?.(JSON.stringify({
            wedstrijdinstantie: 'mock/1', stand, sets, updatedAt: new Date().toISOString(),
          }));
          logger.info('mock match finished');
          this.onEnd?.();
          return;
        }
        sets.push([0, 0]);
      }
      this.onEvent?.(JSON.stringify({
        wedstrijdinstantie: 'mock/1',
        stand,
        sets: sets.slice(0, -1).concat([[cur[0], cur[1]]]),
        updatedAt: new Date().toISOString(),
      }));
      i++;
      this._timer = setTimeout(tick, this.intervalMs + Math.random() * 800);
    };
    // Opening event (empty state) so overlays show a scoreboard immediately.
    this.onEvent?.(JSON.stringify({
      wedstrijdinstantie: 'mock/1', stand, sets, updatedAt: new Date().toISOString(),
    }));
    this._timer = setTimeout(tick, this.intervalMs);
  }

  stop() { this._stopped = true; clearTimeout(this._timer); }
}
