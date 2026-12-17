// resolve.js — map a club-programme match code ("H3E-DB") to the API
// wedstrijd @id that the livescore client needs as metadataUrl.
//
// The wedstrijden collection is paginated (30/page) and cannot be sorted
// server-side, so resolution walks pages until the code is found. Results
// are cached for the lifetime of the process; page walk is single-flight
// per code to respect the rate-limit rules.

import { fetchTimeout, nevoboCooldown } from './util.js';
import { logger } from './logger.js';

export class MatchResolver {
  constructor({ baseUrl, clubIri, userAgent, requestTimeoutMs = 15000 }) {
    this.baseUrl = baseUrl;
    this.clubIri = clubIri;
    this.userAgent = userAgent;
    this.requestTimeoutMs = requestTimeoutMs;
    this.byCode = new Map();     // code → wedstrijd resource object
    this.pagesFetched = new Set();
    this._inflight = new Map();  // code → Promise
  }

  _url(page) {
    const u = new URL('/competitie/wedstrijden', this.baseUrl);
    u.searchParams.set('vereniging', this.clubIri);
    u.searchParams.set('datum[after]', new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10));
    if (page > 1) u.searchParams.set('page', String(page));
    if (u.protocol !== 'https:') throw new Error('refusing non-https URL (rate-limit rule 1)');
    return u.toString();
  }

  async _fetchPage(page) {
    // Respect the SHARED Nevobo cooldown (feed client + ticker + resolver).
    await nevoboCooldown.wait();
    const res = await fetchTimeout(this._url(page), {
      headers: { 'user-agent': this.userAgent, accept: 'application/ld+json' },
    }, this.requestTimeoutMs);
    if (res.status === 429) {
      const err = new Error('429 during match resolution');
      err.status = 429;
      err.retryAfter = res.headers.get('retry-after') || 0;
      res.body?.cancel().catch(() => {});
      nevoboCooldown.note429(err.retryAfter);
      throw err;
    }
    if (!res.ok) throw new Error(`wedstrijden page ${page} HTTP ${res.status}`);
    const json = await res.json();
    nevoboCooldown.ok();
    const members = json['hydra:member'] || [];
    for (const m of members) if (m.code) this.byCode.set(m.code, m);
    this.pagesFetched.add(page);
    return members.length;
  }

  /**
   * Resolve a code → { @id, uuid, tijdstip, status, teams, sporthal, … }.
   * Throws with .notFound = true when the code is not in the collection.
   */
  resolve(code) {
    let p = this._inflight.get(code);
    if (!p) {
      p = this._resolve(code).finally(() => this._inflight.delete(code));
      this._inflight.set(code, p);
    }
    return p;
  }

  async _resolve(code) {
    if (this.byCode.has(code)) return this.byCode.get(code);
    if (!code) { const e = new Error('no code'); e.notFound = true; throw e; }

    for (let page = 1; page <= 12; page++) {
      if (this.pagesFetched.has(page)) continue; // already scanned
      const count = await this._fetchPage(page);
      if (this.byCode.has(code)) return this.byCode.get(code);
      if (count < 30) break; // last page
    }
    if (this.byCode.has(code)) return this.byCode.get(code);
    const e = new Error(`match code ${code} not found in vereniging programme`);
    e.notFound = true;
    logger.warn(e.message);
    throw e;
  }
}
