// Nevobo API client: metadata, /live probe, Mercure SSE subscription.
//
// Hard rules implemented here (from api.nevobo.nl documentation):
//  1. HTTPS only — every URL we build starts with https://.
//  2. On 429: stop immediately, wait Retry-After (if present) or exponential
//     backoff. Never burst-retry. All requests pass through ONE gate.
//  3. 404 on /live = livescore unavailable: switch to manual, at most one
//     retry per set boundary (caller decides when to call retryLive()).
//  4. Every request (metadata, probe, SSE) carries a descriptive User-Agent.
//
// Zero dependencies; Node >= 18.

import { connectSSE } from './sse.js';
import { backoffMs, fetchTimeout, nevoboCooldown, sleep } from './util.js';
import { logger } from './logger.js';

const HUB_LINK_RE = /<([^>]+)>;\s+rel=(?:mercure|"[^"]*mercure[^"]*")/;

export class NevoboClient {
  /**
   * cfg: {
   *   baseUrl, userAgent,
   *   match: { metadataUrl } | { components:{regio,competitie,poule,code,volgnummer,instantie} },
   *   mercureTopicParam: 'match' (Mercure 1.0 as per docs),
   *   stallTimeoutSec, probeTimeoutMs, requestTimeoutMs
   * }
   * handlers: { onState(ev), onUnavailable(), onMode(mode), capture(fileRec) }
   */
  constructor(cfg, handlers = {}) {
    this.cfg = cfg;
    this.handlers = handlers;
    this.baseUrl = (cfg.baseUrl || 'https://api.nevobo.nl').replace(/^http:/, 'https:');
    this.userAgent = cfg.userAgent || 'NevoboStreamer/1.0.0 (contact@example.com)';

    this.metadataUrl = this._deriveMetadataUrl();
    this.liveUrl = this._deriveLiveUrl();

    // ---- rate-limit gate ----
    this._gateQueue = [];
    this._gateDraining = false;

    // ---- lifecycle ----
    this._stopped = false;
    this._sse = null;
    this._lastEventId = null;
    this._stallTimer = null;
    this._mode = 'idle'; // idle | probing | live | manual-unavailable | error
  }

  _deriveMetadataUrl() {
    if (this.cfg.match?.metadataUrl) return this._https(this.cfg.match.metadataUrl);
    const c = this.cfg.match?.components;
    if (!c) throw new Error('config.match needs metadataUrl or components');
    const seg = [c.regio, c.competitie, c.poule, c.code, c.volgnummer, c.instantie]
      .map(encodeURIComponent).join('/');
    return this._https(`${this.baseUrl}/competitie/wedstrijden/${seg}`);
  }

  _deriveLiveUrl() {
    if (this.cfg.match?.liveUrl) return this._https(this.cfg.match.liveUrl);
    return `${this.metadataUrl.replace(/\/$/, '')}/live`;
  }

  _https(url) {
    if (!url.startsWith('https://')) {
      throw new Error(`refusing non-https URL (rate-limit rule 1): ${url}`);
    }
    return url;
  }

  // -------------------------------------------------------------------------
  // Rate-limit gate: single-flight + global 429 cooldown.
  // -------------------------------------------------------------------------

  async _gated(fn) {
    const rec = { fn, resolve: null, reject: null };
    const p = new Promise((resolve, reject) => { rec.resolve = resolve; rec.reject = reject; });
    this._gateQueue.push(rec);
    this._drainGate();
    return p;
  }

  _drainGate() {
    if (this._gateDraining) return;
    this._gateDraining = true;
    const loop = async () => {
      while (this._gateQueue.length) {
        await nevoboCooldown.wait();
        if (nevoboCooldown.blockedUntil > Date.now()) {
          logger.warn(`rate-limit gate: cooling down ${((nevoboCooldown.blockedUntil - Date.now()) / 1000).toFixed(0)}s`);
          await nevoboCooldown.wait();
        }
        const rec = this._gateQueue.shift();
        try {
          rec.resolve(await rec.fn());
          nevoboCooldown.ok();
        } catch (err) {
          if (err?.status === 429) {
            const waitMs = nevoboCooldown.note429(err.retryAfter, 20000, 300000);
            logger.warn(`429 received: cooling down ${waitMs / 1000}s (Retry-After=${Number(err.retryAfter) || 'none'})`);
          }
          rec.reject(err);
        }
      }
      this._gateDraining = false;
    };
    loop();
  }

  async _request(url, opts = {}) {
    return this._gated(async () => {
      let res;
      try {
        res = await fetchTimeout(url, {
          redirect: 'follow', // only same-https redirects expected; rule 1 enforced on our side
          headers: { 'user-agent': this.userAgent, accept: 'application/json', ...opts.headers },
          signal: opts.signal,
        }, this.cfg.requestTimeoutMs || 15000);
      } catch (err) {
        const e = new Error(`network error: ${err.message}`);
        e.transient = true;
        throw e;
      }
      if (res.status === 429) {
        const err = new Error('429 Too Many Requests');
        err.status = 429;
        err.retryAfter = res.headers.get('retry-after') || 0;
        res.body?.cancel().catch(() => {});
        throw err;
      }
      return res;
    });
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  async fetchMetadata(related = true) {
    const res = await this._request(this.metadataUrl);
    if (res.status === 404) return { notFound: true };
    if (!res.ok) throw Object.assign(new Error(`metadata HTTP ${res.status}`), { status: res.status });
    const json = await res.json();
    const meta = this.handlers.mapMetadata?.(json) ?? null;
    if (!related || !meta) return meta;

    // Related resources. VERIFIED live (2026-11-12): the metadata `teams`
    // array contains Pouleindeling IRIs whose `omschrijving` is the display
    // name — one request each. Team-IRI and sporthal fetches are optional.
    const safeGet = async (url, mapFn) => {
      if (!url) return null;
      try {
        const r = await this._request(new URL(url, this.metadataUrl).toString());
        if (!r.ok) return null;
        return mapFn(await r.json());
      } catch { return null; }
    };
    const [teamA, teamB, sporthal] = await Promise.all([
      safeGet(meta.teamIrIs[0], this.handlers.mapPouleindeling ?? this.handlers.mapTeam),
      safeGet(meta.teamIrIs[1], this.handlers.mapPouleindeling ?? this.handlers.mapTeam),
      safeGet(meta.sporthalIri, this.handlers.mapSporthal),
    ]);
    meta.related = { teamA, teamB, sporthal };
    return meta;
  }

  // -------------------------------------------------------------------------
  // /live probe (rule 3: 404 means unavailable — never hammer it)
  // -------------------------------------------------------------------------

  /**
   * GET /live once. Returns:
   *  {ok:true, body}         — livescore available; `body` holds current state
   *  {ok:false, unavailable} — 404: livescore not available for this match
   */
  async probeLive() {
    this._capture({ kind: 'probe', at: Date.now(), url: this.liveUrl });
    const res = await this._request(this.liveUrl, { headers: { accept: 'application/json' } });
    this._capture({ kind: 'probe-status', at: Date.now(), status: res.status });
    if (res.status === 404) return { ok: false, unavailable: true };
    if (res.status === 429) return { ok: false, rateLimited: true };
    if (!res.ok) return { ok: false, status: res.status };
    let body = null;
    try { body = await res.json(); } catch { /* empty body is fine */ }
    const hubUrl = parseMercureHub(res.headers.get('link'));
    return { ok: true, body, hubUrl };
  }

  // -------------------------------------------------------------------------
  // Mercure subscription (long-lived)
  // -------------------------------------------------------------------------

  /** Probe once and subscribe if available. Runs until stop(). */
  async start() {
    this._stopped = false;
    this._scheduleMetadataRefresh();
    await this._emitMetadata();
    while (!this._stopped) {
      this._setMode('probing');
      let probe;
      try {
        probe = await this.probeLive();
      } catch (err) {
        if (this._stopped) return;
        logger.warn(`live probe failed: ${err.message}`);
        await sleep(backoffMs(2, 2000, 60000));
        continue;
      }
      if (this._stopped) return;

      if (probe.unavailable) {
        // Rule 3: livescore not available → manual fallback. We do NOT poll.
        // The app calls retryLive() (e.g. at a set boundary) to re-probe once.
        this._setMode('manual-unavailable');
        this.handlers.onUnavailable?.();
        await this._waitResumed();
        continue;
      }

      // Probe 200 body = current state; emit it before/alongside SSE.
      if (probe.body) {
        const ev = this.handlers.mapLivescoreEvent?.(probe.body);
        if (ev) this.handlers.onState(ev);
      }

      if (!probe.hubUrl) {
        logger.warn('no mercure hub in Link header; retrying later');
        await sleep(backoffMs(1, 5000, 60000));
        continue;
      }

      await this._subscribe(probe.hubUrl);
      // _subscribe returns on error/close; small cool-down then re-probe
      if (this._stopped) return;
      await sleep(backoffMs(1, 2000, 30000));
    }
  }

  _waitResumed() {
    this._resumeResolve = null;
    return new Promise((resolve) => { this._resumeResolve = resolve; });
  }

  /** Load metadata once now; also emitted by the bounded periodic refresh. */
  /** Refetch metadata NOW (public): called after a manual reset, which wipes
   *  the team names — without this the overlay would show placeholders until
   *  the hourly refresh. */
  async refreshMetadata() {
    await this._emitMetadata();
  }

  async _emitMetadata() {
    try {
      const meta = await this.fetchMetadata(true);
      if (meta && !meta.notFound) this.handlers.onMetadata?.(meta);
      else logger.warn(`metadata not found (404): ${this.metadataUrl}`);
    } catch (err) {
      logger.warn(`metadata fetch failed: ${err.message}`);
      // one bounded retry: a failed fetch (e.g. network still settling at
      // selection/boot) otherwise leaves placeholder team names for up to an
      // hour. A 404 (match unknown) is NOT retried — the hourly timer covers
      // pre-match cases.
      setTimeout(() => { if (!this._stopped) this._emitMetadata().catch(() => {}); }, 20000);
    }
  }

  /** Bounded metadata refresh (rate-limit friendly: default once per hour). */
  _scheduleMetadataRefresh() {
    const minutes = this.cfg.metadataRefreshMin ?? 60;
    if (this._metaTimer) clearInterval(this._metaTimer);
    this._metaTimer = setInterval(() => {
      if (!this._stopped) this._emitMetadata();
    }, minutes * 60000);
  }

  /** Called by the app (e.g. at set start) to re-probe /live once. */
  retryLive() {
    if (this._mode === 'manual-unavailable' && this._resumeResolve) {
      const r = this._resumeResolve;
      this._resumeResolve = null;
      r();
    }
  }

  /**
   * Hub event handler. Measured 2026-11-14 on a live regio-west match: the hub
   * delivers revision N while the /live file already holds N+1 (~30–60 s =
   * 1–2 rallies behind the bench). So: apply the hub payload immediately
   * (fallback), then fetch the newest /live once — bounded (≥ catchUpMinGapSec
   * apart, default 20 s), single-flight through the shared gate, 429-aware.
   */
  _onLiveEvent(ev) {
    const mapped = this.handlers.mapLivescoreEvent?.(ev.data);
    if (mapped) {
      this.handlers.onState(mapped);
      this._catchUp().catch(() => { /* hub payload already applied */ });
    } else {
      logger.warn('unmapped SSE event (see capture file); schema assumptions may need updating', { id: ev.id });
    }
  }

  async _catchUp() {
    if (this._stopped || this._mode !== 'live') return;
    const now = Date.now();
    const minGap = (this.cfg.catchUpMinGapSec ?? 20) * 1000;
    if (this._lastCatchUpAt && now - this._lastCatchUpAt < minGap) return;
    if (this._catchUpInflight) return;
    this._catchUpInflight = true;
    this._lastCatchUpAt = now;
    try {
      const probe = await this.probeLive();
      if (this._stopped || !probe?.body) return;
      const ev2 = this.handlers.mapLivescoreEvent?.(probe.body);
      if (ev2) this.handlers.onState(ev2);
    } finally {
      this._catchUpInflight = false;
    }
  }

  async _subscribe(hubUrl) {
    const hub = new URL(hubUrl, this.metadataUrl);
    // Mercure 1.0 topic param per the docs example: `match`, set to the match
    // (/live) URI — exactly as in the official snippet.
    const topicParam = this.cfg.mercureTopicParam || 'match';
    hub.searchParams.append(topicParam, this.liveUrl);
    const url = hub.toString();

    logger.info(`subscribing to mercure hub: ${hub.origin}${hub.pathname} (topic=${topicParam})`);
    this._setMode('live');
    let evCount = 0;
    const deadline = () => Date.now() + (this.cfg.stallTimeoutSec || 90) * 1000;
    this._stallAt = deadline();
    this._stallTimer = setInterval(() => {
      if (this._stopped || this._mode !== 'live') return;
      if (Date.now() > this._stallAt) {
        logger.warn(`stall: no events for ${this.cfg.stallTimeoutSec || 90}s while live — reconnecting`);
        this._sse?.abort(new Error('stall timeout'));
      }
    }, 10000);

    const headers = { 'user-agent': this.userAgent, accept: 'text/event-stream' };
    if (this._lastEventId) headers['last-event-id'] = this._lastEventId;

    await new Promise((resolve) => {
      this._sse = connectSSE(url, {
        headers,
        onDone: () => resolve(), // clean close → reconnect via start()'s loop now, not after the stall timeout
        onResponse: (res) => {
          if (res instanceof Error) {
            logger.warn(`SSE connection error: ${res.message}`);
            resolve();
          } else if (res.status === 429) {
            // Respect Retry-After via the SHARED cooldown: this cools every
            // Nevobo request path, not just this client's own gate.
            const ra = Number(res.headers.get('retry-after')) || 0;
            const waitMs = nevoboCooldown.note429(ra, 30000, 300000);
            logger.warn(`SSE 429: cooldown ${Math.round(waitMs / 1000)}s`);
            resolve();
          } else if (res.status !== 200) {
            logger.warn(`SSE HTTP ${res.status}`);
            resolve();
          } else {
            logger.info('SSE connected');
          }
        },
        onEvent: (ev) => {
          evCount++;
          this._stallAt = deadline();
          if (ev.id) this._lastEventId = ev.id;
          this._capture({ kind: 'event', at: Date.now(), id: ev.id, data: ev.data });
          this._onLiveEvent(ev);
        },
      });
      const origAbort = this._sse.abort.bind(this._sse);
      this._sse.abort = (reason) => { origAbort(reason); resolve(); };
    });

    clearInterval(this._stallTimer);
    logger.info(`SSE ended after ${evCount} events; will reconnect with backoff`);
    // Reconnect handled by start()'s loop: fresh probe → fresh SSE. This also
    // re-fetches state (probe body), complying with "re-fetch state on stall".
  }

  _setMode(mode) {
    if (this._mode === mode) return;
    this._mode = mode;
    this.handlers.onMode?.(mode);
  }

  get mode() { return this._mode; }

  stop() {
    this._stopped = true;
    this._sse?.abort(new Error('stopped'));
    clearInterval(this._stallTimer);
    clearInterval(this._metaTimer);
    if (this._resumeResolve) { const r = this._resumeResolve; this._resumeResolve = null; r(); }
  }

  _capture(rec) {
    this.handlers.capture?.(rec);
  }
}

/** Parse `Link` header for the mercure rel URL. Returns URL string or null. */
export function parseMercureHub(linkHeader) {
  if (!linkHeader) return null;
  const m = linkHeader.match(HUB_LINK_RE);
  return m ? m[1] : null;
}
