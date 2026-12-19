// Local HTTP service: admin page, match selection, state API (JSON + SSE with
// delayed channel), manual scoring, static pages. Zero dependencies.
// Serves the venue LAN only; never exposes stream keys or other secrets.

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchProgramme, partitionProgramme } from './programme.js';
import { mapLivescoreEvent } from './mapping/nevobo.js';
import { applyLivescore, emptyState } from './state.js';
import { fetchTimeout, nevoboCooldown, sleep } from './util.js';
import { logger } from './logger.js';
import { netFlipMap } from '../../stream/lib/orientation.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, '..', '..', '..', 'web');
const OVERLAY_ROOT = join(HERE, '..', '..', '..', 'overlay');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export class Server {
  /**
   * opts: { host, port, assetsDir, runDir, club: {code, iri, name}, baseUrl, userAgent,
   *         store: { getState, onManual, onSelectMatch, getSelectedMatch } }
   */
  constructor(opts) {
    this.opts = opts;
    this.password = opts.auth?.password || process.env.ASPASIA_UI_PASSWORD || null;
    this.insecure = !!opts.auth?.insecure;
    this.clients = new Set(); // SSE subscribers: {res, delaySec, lastSent}
    this.httpServer = null;
    this._programmeCache = { at: 0, data: null, inflight: null };
    // Ticker /live probes: serialised queue (429 cooldown is the SHARED
    // nevoboCooldown from util.js).
    this._liveGate = { chain: Promise.resolve() };
  }

  listen() {
    let { host = '0.0.0.0', port = 8080 } = this.opts;
    // Fail closed: without a password the write endpoints would be open to the
    // whole LAN. Bind to localhost only unless the operator opts out
    // explicitly (--insecure) — the venue runbook requires the password.
    if (!this.password && !this.insecure && host !== '127.0.0.1' && host !== 'localhost') {
      host = '127.0.0.1';
      logger.warn('no ASPASIA_UI_PASSWORD set — binding to 127.0.0.1 ONLY; '
        + 'set the password in secrets.env or pass --insecure for LAN access');
    }
    return new Promise((resolve, reject) => {
      this.httpServer = createServer((req, res) => {
        this._route(req, res).catch((e) => {
          logger.error('request error', e?.stack || e);
          try { this._json(res, { error: 'internal error' }, 500); } catch { /* sent */ }
        });
      });
      this.httpServer.headersTimeout = 10000;
      this.httpServer.requestTimeout = 30000;
      this.httpServer.once('error', reject);
      this.httpServer.listen(port, host, resolve);
    });
  }

  close() { this.httpServer?.close(); }

  /** Push full state to all zero-delay SSE clients (delayed ones pull on interval). */
  broadcast(state) {
    const payload = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const c of this.clients) {
      if (c.delaySec > 0) continue;
      try { c.res.write(payload); } catch { this.clients.delete(c); }
    }
  }

  async _route(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    // ---- auth (write endpoints + scoring/admin pages) ----------------------
    // HTTP Basic; password comes from ASPASIA_UI_PASSWORD (secrets.env) or
    // config server.password (discouraged). Unset → open (dev / home test).
    // Reads stay open: /status, /overlay, /api/state, /api/events (SSE),
    // /api/health — the status page and the Chromium renderer never log in.
    if (['/manual', '/admin', '/api/manual', '/api/select', '/api/deselect', '/api/inject', '/api/cam-orientation'].includes(p) && this.password) {
      const ok = this._checkBasicAuth(req);
      if (!ok) {
        res.writeHead(401, {
          'www-authenticate': 'Basic realm="aspasia", charset="UTF-8"',
          'content-type': 'application/json; charset=utf-8',
        });
        return res.end(JSON.stringify({ error: 'authentication required' }));
      }
    }

    // ---- pages ------------------------------------------------------------
    if (p === '/' || p === '/admin') return this._static(res, join(WEB_ROOT, 'admin.html'));
    if (p === '/status') return this._static(res, join(WEB_ROOT, 'status.html'));
    if (p === '/manual') return this._static(res, join(WEB_ROOT, 'manual.html'));
    if (p === '/overlay' || p === '/overlay/') return this._static(res, join(OVERLAY_ROOT, 'overlay.html'));
    if (p.startsWith('/overlay/')) return this._static(res, join(OVERLAY_ROOT, p.slice('/overlay/'.length)));
    if (p.startsWith('/assets/')) {
      return this._static(res, join(this.opts.assetsDir || WEB_ROOT, p.slice('/assets/'.length)));
    }

    // ---- API --------------------------------------------------------------
    if (p === '/api/matches') return this._apiMatches(res);
    if (p === '/api/live') return this._apiLive(req, res);
    if (p === '/api/inject') return this._apiInject(req, res);
    if (p === '/api/cam-orientation') return this._apiCamOrientation(req, res);
    if (p === '/api/select') return this._apiSelect(req, res);
    if (p === '/api/deselect') return this._apiDeselect(req, res);
    if (p === '/api/state') return this._json(res, this.opts.store.getState());
    if (p === '/api/events') return this._sse(req, res);
    if (p === '/api/manual') return this._apiManual(req, res);
    if (p === '/api/health') {
      const st = this.opts.store.getState();
      const age = st.match.feedLastEventAt ? (Date.now() - Date.parse(st.match.feedLastEventAt)) / 1000 : null;
      return this._json(res, { clients: this.clients.size, feedAgeSec: age, mode: st.match.mode });
    }
    if (p === '/api/stream-status') {
      // Stream-supervisor state (runDir/stream-status.json, written every
      // ~10 s). null when the supervisor isn't running or the file is being
      // rewritten (torn read) — the status page shows a fallback line.
      try {
        return this._json(res, JSON.parse(await readFile(join(this.opts.runDir, 'stream-status.json'), 'utf8')));
      } catch { return this._json(res, null); }
    }
    if (p === '/api/stream-live') return this._apiStreamLive(req, res);
    if (p === '/api/match-info') {
      return this._json(res, this.opts.store.getSelectedMatch?.() ?? null);
    }

    this._json(res, { error: 'not found' }, 404);
  }

  // ---- programme fetch with a 60 s cache (shared by /api/matches and
  // the boot-time auto-preselection) ----
  async _programme() {
    const club = this.opts.club;
    if (!club?.code) throw new Error('no club configured (config.nevobo.club.code)');
    if (!this._programmeCache.data || Date.now() - this._programmeCache.at > 60000) {
      if (!this._programmeCache.inflight) {
        this._programmeCache.inflight = fetchProgramme({
          baseUrl: this.opts.baseUrl,
          clubCode: club.code,
          userAgent: this.opts.userAgent,
          clubName: club.name,
        }).then((data) => {
          this._programmeCache = { at: Date.now(), data, inflight: null };
        }).catch((e) => {
          this._programmeCache.inflight = null;
          throw e;
        });
      }
      await this._programmeCache.inflight;
    }
    return partitionProgramme(this._programmeCache.data);
  }

  // ---- GET /api/matches: club programme (single RSS request, 60 s cache) ----
  async _apiMatches(res) {
    try {
      const parts = await this._programme();
      const selected = this.opts.store.getSelectedMatch?.();
      return this._json(res, {
        club: this.opts.club.name || this.opts.club.code,
        generatedAt: new Date().toISOString(),
        selectedCode: selected?.code ?? null,
        now: parts.now, soon: parts.soon, later: parts.later, past: parts.past,
      });
    } catch (e) {
      logger.error('/api/matches failed', e);
      return this._json(res, { error: `programme unavailable: ${e.message}` }, e.status === 429 ? 429 : 502);
    }
  }

  // ---- boot-time auto-preselection (plug-in-and-go) ------------------------
  // selection.json is intentionally NOT persisted across reboots, so a box
  // locked away overnight boots with an empty selection. Auto-select picks
  // the club's nearest upcoming HOME match by team priority:
  //   1. H/D-prefixed teams by index, alternating H before D within the same
  //      index: HS 1, DS 1, HS 2, DS 2, HS 3, DS 3, HS 4, DS 4, …
  //   2. teams NOT prefixed H/D, ranked by second letter then index
  //      (MB1 < MC1, MB2 < XC1)
  // Ties break on earliest start time. Never overrides a manual selection;
  // leaves the box idle when no home match is upcoming (better an honest
  // "Team A/Team B" than the wrong match). Set match.autoSelect: false to
  // disable.
  async autoSelectOnBoot() {
    if (this.opts.autoSelect === false) return;
    if (this.opts.store.getSelectedMatch?.()) return;
    let parts;
    try {
      parts = await this._programme();
    } catch (e) {
      logger.warn(`auto-select: programme unavailable (${e.message}) — leaving selection empty`);
      return;
    }
    const pool = [...(parts.now || []), ...(parts.soon || []), ...(parts.later || [])]
      .filter((m) => m.code && m.atHome && m.status !== 'vervallen');
    if (!pool.length) {
      logger.info('auto-select: no upcoming home matches — leaving selection empty');
      return;
    }
    const norm = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim();
    const clubN = norm(this.opts.club?.name);
    // Team suffix = club name stripped off the home team name, e.g.
    // "Aspasia HS 1" → "HS 1", "Aspasia MB1" → "MB1".
    const suffixOf = (m) => {
      const h = norm(m.home);
      return clubN && h.startsWith(clubN) ? h.slice(clubN.length).trim() : h;
    };
    const rank = (m) => {
      const sfx = suffixOf(m);
      // Team index = the TRAILING number ("HS 1" → 1, "MB1" → 1) — not
      // "everything after the first letter" ("DS 3" would read as S3).
      const idx = parseInt((sfx.match(/(\d+)\D*$/) || [])[1] || '99', 10);
      const c1 = sfx[0] || 'Z', c2 = sfx[1] || 'Z';
      if ('HD'.includes(c1)) return [0, idx, c1 === 'H' ? 0 : 1]; // HS before DS per index
      // non-H/D: SECOND LETTER first (MB2 < XC1), then index, then first
      return [1, 0, c2, idx, c1];
    };
    pool.sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      for (let i = 0; i < ra.length; i++) {
        if (ra[i] !== rb[i]) return typeof ra[i] === 'string' ? (ra[i] < rb[i] ? -1 : 1) : ra[i] - rb[i];
      }
      return new Date(a.startsAt) - new Date(b.startsAt); // tie: earliest start
    });
    const pick = pool[0];
    logger.info(`auto-select ranking: ${pool.slice(0, 3).map((m) => `${suffixOf(m)} (${m.startsAt.slice(0, 10)})`).join(' > ')}`);
    try {
      await this.opts.store.onSelectMatch(pick.code);
      logger.info(`auto-selected "${pick.label}" on ${pick.venue ?? '?'}`);
    } catch (e) {
      logger.warn(`auto-select of ${pick.code} failed: ${e.message}`);
    }
  }

  // ---- GET /api/live?code=H3E-DB: ONE gated /live probe for one match ------
  // Used by the overlay ticker to fetch live scores for OTHER Aspasia matches:
  // one separate call per match, serialised + 429-cooled (Nevobo rate rules).
  async _apiLive(req, res) {
    const code = new URL(req.url, 'http://localhost').searchParams.get('code');
    if (!code) return this._json(res, { error: 'missing ?code' }, 400);
    const resolver = this.opts.resolver;
    if (!resolver) return this._json(res, { code, ok: false, reason: 'no-resolver' }, 500);
    try {
      const w = await resolver.resolve(code);
      const metadataUrl = new URL(w['@id'], this.opts.baseUrl).toString();
      const liveUrl = `${metadataUrl.replace(/\/$/, '')}/live`;
      const out = await this._gatedLive(async () => {
        const r = await fetchTimeout(liveUrl, {
          headers: { 'user-agent': this.opts.userAgent, accept: 'application/json' },
        }, 15000);
        if (r.status === 429) {
          const e = new Error('429 on ticker /live probe');
          e.status = 429;
          e.retryAfter = r.headers.get('retry-after') || 0;
          r.body?.cancel().catch(() => {});
          throw e;
        }
        if (r.status === 404) return { ok: false, reason: 'unavailable' }; // rule 3: no livescore
        if (!r.ok) return { ok: false, reason: `http ${r.status}` };
        let body = null;
        try { body = await r.json(); } catch { /* empty body is fine */ }
        const ev = mapLivescoreEvent(body);
        if (!ev) return { ok: true, live: false };
        const st = emptyState(liveUrl);
        applyLivescore(st, ev);
        return {
          ok: true,
          live: st.sets.length > 0 || !!st._stand,
          sets: st.sets,
          setsWon: st.setsWon,
          stand: st._stand,
          status: st.match.status,
          updatedAt: st.updatedAt,
        };
      });
      return this._json(res, { code, ...out });
    } catch (e) {
      if (e?.notFound) return this._json(res, { code, ok: false, reason: 'not-found' });
      if (e?.status === 429) {
        return this._json(res, { code, ok: false, reason: 'rate-limited', retryAfter: Number(e.retryAfter) || null }, 429);
      }
      logger.warn(`/api/live probe failed for ${code}: ${e?.message || e}`);
      return this._json(res, { code, ok: false, reason: 'error' }, 502);
    }
  }

  /**
   * Serialised, spaced /live probes. The 429 cooldown is the SHARED one from
   * util.js (nevoboCooldown) — a 429 here also cools the feed client and the
   * resolver, per the rate-limit rules.
   */
  _gatedLive(fn) {
    const g = this._liveGate;
    const run = async () => {
      await nevoboCooldown.wait();
      try {
        const out = await fn();
        nevoboCooldown.ok();
        return out;
      } catch (e) {
        if (e?.status === 429) {
          const waitMs = nevoboCooldown.note429(e.retryAfter, 20000, 300000);
          logger.warn(`ticker /live 429: cooling down ${Math.round(waitMs / 1000)}s (shared gate)`);
        }
        throw e;
      } finally {
        await sleep(400); // polite spacing between per-match probes
      }
    };
    const p = g.chain.then(run, run);
    g.chain = p.catch(() => {});
    return p;
  }

  // ---- POST /api/select {code}: resolve + start the livescore feed ---------
  async _apiSelect(req, res) {
    const body = await this._readJson(req, res);
    if (body === null) return;
    const code = body?.code || null;
    if (!code) return this._json(res, { error: 'body must be {"code":"H3E-DB"}' }, 400);
    try {
      const result = await this.opts.store.onSelectMatch(code);
      return this._json(res, result ?? { ok: true });
    } catch (e) {
      logger.error('/api/select failed', e);
      return this._json(res, { error: e.message, notFound: !!e.notFound }, e.notFound ? 404 : 502);
    }
  }

  async _apiDeselect(req, res) {
    try {
      const result = await this.opts.store.onDeselectMatch?.();
      return this._json(res, result ?? { ok: true });
    } catch (e) {
      logger.error('/api/deselect failed', e);
      return this._json(res, { error: e.message }, 500);
    }
  }

  async _apiManual(req, res) {
    const body = await this._readJson(req, res);
    if (body === null) return;
    if (!body?.type) return this._json(res, { error: 'body must be {"type": ...}' }, 400);
    try {
      const state = this.opts.store.onManual(body);
      return this._json(res, state);
    } catch (e) {
      logger.error('/api/manual failed', e);
      return this._json(res, { error: e.message }, 400);
    }
  }

  // ---- go-live toggle (stop/start pushing to Twitch+YouTube) --------------
  // Default is ON (no file = enabled) so a plug-in boot streams automatically.
  // The flag lives in runDir (tmpfs) and is NOT persisted across reboots.
  // The stream-supervisor polls this file and stops/starts pushers accordingly.
  _streamLivePath() { return join(this.opts.runDir, 'stream-live.json'); }
  async _readStreamLive() {
    try {
      const d = JSON.parse(await readFile(this._streamLivePath(), 'utf8'));
      return { enabled: d.enabled !== false };
    } catch {
      // No session flag (fresh boot, tmpfs wiped): report the supervisor's
      // fail-closed boot default, not a hardcoded ON — the dashboard must
      // never claim "streaming" when the truth is unknown.
      return { enabled: this.opts.autoStreamOnBoot === true };
    }
  }
  async _apiStreamLive(req, res) {
    if (req.method === 'POST') {
      if (this.password && !this._checkBasicAuth(req)) {
        res.writeHead(401, {
          'www-authenticate': 'Basic realm="aspasia", charset="UTF-8"',
          'content-type': 'application/json; charset=utf-8',
        });
        return res.end(JSON.stringify({ error: 'authentication required' }));
      }
      const body = await this._readJson(req, res);
    if (body === null) return;
      if (typeof body?.enabled !== 'boolean') {
        return this._json(res, { error: 'body must be {"enabled": true|false}' }, 400);
      }
      await mkdir(this.opts.runDir, { recursive: true }).catch(() => {});
      await writeFile(this._streamLivePath(), JSON.stringify({ enabled: body.enabled, at: new Date().toISOString() }) + '\n');

      logger.info(`stream-live: ${body.enabled ? 'enabled' : 'disabled'}`);
      // Also start/stop the systemd units so the button works even when the
      // supervisor isn't running. Needs the sudoers rule installed by
      // deploy/provision.sh; failure is non-fatal (flag still written).
      const { execFile: _execFile } = await import('node:child_process');
      const run = (cmd, args) => new Promise((resolve) => _execFile(cmd, args, { timeout: 15000 }, (err) => resolve(!err)));
      if (body.enabled) {
        await run('sudo', ['-n', 'systemctl', 'start', 'mediamtx.service']);
        await run('sudo', ['-n', 'systemctl', 'start', 'aspasia-stream.service']);
      } else {
        await run('sudo', ['-n', 'systemctl', 'stop', 'aspasia-stream.service']);
        // keep mediamtx/score alive; only the publisher stops
      }
      return this._json(res, { ok: true, enabled: body.enabled });
    }
    // Include service state so the UI can show when supervisor is down.
    let serviceActive = null;
    try {
      const { execFile: _execFile } = await import('node:child_process');
      serviceActive = await new Promise((resolve) => _execFile('systemctl', ['is-active', 'aspasia-stream.service'], { timeout: 5000 }, (_e, out) => resolve(String(out||'').trim() === 'active')));
    } catch { /* */ }
    return this._json(res, { ...(await this._readStreamLive()), serviceActive });
  }

  // ---- camera orientation (admin UI control). Persisted to a file, then
  // pushed into the running ffmpeg via its zmq command socket: the flip
  // lands on the next frame with no restart and no stream blip. If ffmpeg
  // is not running (or zeromq is unavailable) the state still persists and
  // the orientation applies at the next stream start (initial streamselect
  // map, profiles.js). Axis-aligned transforms only: the filter graph has no
  // 90/270 branches (they would swap width/height).
  async _apiCamOrientation(req, res) {
    if (req.method === 'POST') {
      const body = await this._readJson(req, res);
      if (body === null) return;
      const rotate = Number(body?.rotate) || 0;
      if (![0, 180].includes(rotate)) {
        return this._json(res, { error: 'rotate must be 0 or 180 — the filter graph only carries axis-aligned flips' }, 400);
      }
      const hflip = !!body?.hflip, vflip = !!body?.vflip;
      await mkdir('/var/lib/aspasia', { recursive: true }).catch(() => {});
      await writeFile('/var/lib/aspasia/cam-orientation.json', JSON.stringify({ rotate, hflip, vflip }) + '\n').catch(() => {});
      logger.info(`cam-orientation: rotate=${rotate} hflip=${hflip} vflip=${vflip}`);
      const { map } = netFlipMap({ rotate, hflip, vflip });
      let applied = false, detail = '';
      try {
        const zmq = (await import('zeromq').then(m => m.default ?? m).catch(() => null));
        if (!zmq) throw new Error('zeromq module not installed');
        const sock = new zmq.Request();
        sock.receiveTimeout = 2000;
        sock.connect('tcp://127.0.0.1:5555');
        await sock.send(`streamselect map ${map}`);
        const [reply] = await sock.receive();
        applied = reply.toString().startsWith('0');
        if (!applied) detail = reply.toString().trim();
        sock.close();
      } catch (e) {
        detail = e.message;
      }
      logger.info(`cam-orientation applied=${applied} map=${map}${detail ? ` (${detail})` : ''}`);
      return this._json(res, { ok: true, rotate, hflip, vflip, applied, detail });
    }
    try {
      const d = JSON.parse(await readFile('/var/lib/aspasia/cam-orientation.json', 'utf8'));
      return this._json(res, { rotate: Number(d.rotate) || 0, hflip: !!d.hflip, vflip: !!d.vflip });
    } catch {
      return this._json(res, { rotate: 0, hflip: false, vflip: false });
    }
  }

  // ---- POST /api/inject {raw}: feed one captured raw livescore event into
  // the running service (replay.js target; see docs/03-test-plan.md).
  async _apiInject(req, res) {
    const body = await this._readJson(req, res);
    if (body === null) return;
    if (body?.raw == null) return this._json(res, { error: 'body must be {"raw": <event>}' }, 400);
    const out = this.opts.store.onInject?.(body.raw);
    if (!out?.ok) return this._json(res, out ?? { ok: false, error: 'inject not supported' }, 400);
    return this._json(res, out);
  }

  _sse(req, res) {
    const delaySec = Number(new URL(req.url, 'http://x').searchParams.get('delay') || 0);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(':connected\n\n');
    // lastSent starts undefined (not null): a pre-match state has updatedAt
    // null, and null === null would suppress the very first delayed send.
    const client = { res, delaySec, lastSent: undefined };
    this.clients.add(client);
    // immediate snapshot for zero-delay viewers
    if (delaySec <= 0) {
      try { res.write(`event: state\ndata: ${JSON.stringify(this.opts.store.getState())}\n\n`); } catch { /* */ }
    }
    const ka = setInterval(() => { try { res.write(':ka\n\n'); } catch { /* */ } }, 15000);
    req.on('close', () => { clearInterval(ka); this.clients.delete(client); });
  }

  _checkBasicAuth(req) {
    const h = req.headers.authorization || '';
    const m = /^Basic (.+)$/i.exec(h);
    if (!m) return false;
    let user, pass;
    try { [user, pass] = Buffer.from(m[1], 'base64').toString('utf8').split(/:(.+)/, 2); }
    catch { return false; }
    if (user !== 'aspasia') return false;
    // constant-time: hash first so the compare can't leak length or content
    const a = createHash('sha256').update(String(pass)).digest();
    const b = createHash('sha256').update(String(this.password)).digest();
    return timingSafeEqual(a, b);
  }

  // Reads and parses a JSON request body. Resolves null (after answering
  // 413/400) when the body is over the size limit or not valid JSON — callers
  // must check and bail. Resolves {} for an empty body.
  _readJson(req, res, limit = 1e6) {
    return new Promise((resolve) => {
      let body = '';
      let done = false;
      const finish = (fn) => { if (!done) { done = true; fn(); } };
      req.on('data', (c) => {
        body += c;
        if (body.length > limit) finish(() => {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'body too large' }));
          req.destroy();
          resolve(null);
        });
      });
      req.on('end', () => finish(() => {
        try { resolve(body ? JSON.parse(body) : {}); }
        catch {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          resolve(null);
        }
      }));
      req.on('error', () => finish(() => resolve(null)));
    });
  }

  _json(res, obj, status = 200) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  }

  async _static(res, path) {
    const safe = normalize(path);
    // Serve only from the configured roots: the pages' static dirs (web/,
    // overlay/) plus the assets dir, wherever it is configured. The sep
    // suffix matters: a plain startsWith would also accept a sibling dir
    // ('/opt/aspasia/web-evil' starts with '/opt/aspasia/web').
    const assetsRoot = this.opts.assetsDir ? resolve(this.opts.assetsDir) : null;
    const under = (root, p) => p === root || p.startsWith(root + sep);
    if (!under(WEB_ROOT, safe) && !under(OVERLAY_ROOT, safe) &&
        !(assetsRoot && under(assetsRoot, safe))) {
      return this._json(res, { error: 'forbidden' }, 403);
    }
    try {
      const data = await readFile(safe);
      res.writeHead(200, { 'content-type': MIME[safe.match(/\.[a-z0-9]+$/i)?.[0]?.toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache, no-store, must-revalidate' });
      res.end(data);
    } catch {
      this._json(res, { error: 'not found' }, 404);
    }
  }
}

/** score.txt for the pure-FFmpeg drawtext profile (best effort, never fatal). */
export async function writeScoreTxt(runDir, state) {
  try {
    await mkdir(runDir, { recursive: true });
    const sets = (state.sets || []).map((s) => `${s.a}-${s.b}`).join(' ');
    const line = `${state.teams.a.short} ${state.setsWon?.a ?? 0}-${state.setsWon?.b ?? 0} ${state.teams.b.short}  ${sets}`;
    await writeFile(join(runDir, 'score.txt'), line);
  } catch (e) {
    logger.warn(`score.txt write failed: ${e.message}`);
  }
}
