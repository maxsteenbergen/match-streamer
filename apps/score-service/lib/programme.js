// programme.js — Aspasia club programme via ONE Nevobo request.
//
// The club's programme export (programma.rss) lists every upcoming match with
// team names, exact start time, status and venue in a single HTTP request —
// no pagination, no per-match extra fetches. Rate-limit friendly by design.
//
// Join key to the API wedstrijd resource: the RSS description contains
// "Wedstrijd: <poulecode> <PAIR>" (e.g. "3000H3E   DB"); stripping the leading
// digits of the poulecode gives the API `code` ("H3E-DB"). The wedstrijd @id
// (needed as livescore metadataUrl) is resolved lazily at selection time.

import { fetchTimeout } from './util.js';
import { logger } from './logger.js';

export function clubProgrammeUrl(baseUrl, clubCode) {
  const url = new URL(`/export/vereniging/${encodeURIComponent(clubCode)}/programma.rss`, baseUrl);
  if (url.protocol !== 'https:') throw new Error(`refusing non-https URL (rate-limit rule 1): ${url}`);
  return url.toString();
}

function cdata(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`));
  return m ? m[1].trim() : null;
}

/** "Wedstrijd: 3000H3E   DB, Datum: …" → "H3E-DB" (the API `code`). */
export function codeFromDescription(desc) {
  const m = desc && desc.match(/^Wedstrijd:\s*(\S+)\s+(\S+)\s*,/);
  if (!m) return null;
  return `${m[1].replace(/^\d+/, '')}-${m[2]}`;
}

/** "13 nov 19:30: VSTS HS 2 - Aspasia HS 4" → { home, away }. */
export function teamsFromTitle(title) {
  const m = title && title.match(/^\d+ \w+ \d+:\d+:\s*(.+?)\s+-\s+(.+)$/);
  if (!m) return { home: null, away: null };
  return { home: m[1].trim(), away: m[2].trim() };
}

/**
 * Fetch + parse the club programme. Returns an array:
 * [{ code, home, away, label, startsAt, status, venue, permalink, atHome }]
 * Never throws on individual item parse problems.
 */
export async function fetchProgramme({ baseUrl, clubCode, userAgent, timeoutMs = 15000, clubName }) {
  const clubLc = (clubName || '').toLowerCase();
  const url = clubProgrammeUrl(baseUrl, clubCode);
  const res = await fetchTimeout(url, {
    headers: { 'user-agent': userAgent, accept: 'application/rss+xml, application/xml, text/xml' },
  }, timeoutMs);
  if (res.status === 429) {
    const err = new Error('429 on programme fetch');
    err.status = 429;
    err.retryAfter = res.headers.get('retry-after') || 0;
    res.body?.cancel().catch(() => {});
    throw err;
  }
  if (!res.ok) throw new Error(`programme HTTP ${res.status} for ${url}`);
  const xml = await res.text();

  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  const out = [];
  for (const it of items) {
    try {
      const title = cdata(it, 'title');
      const desc = cdata(it, 'description');
      const pub = (it.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]?.trim() || null;
      const status = (it.match(/<nevobo:status>([\s\S]*?)<\/nevobo:status>/) || [])[1]?.trim() || null;
      const link = (it.match(/<link>([\s\S]*?)<\/link>/) || [])[1]?.trim() || null;
      const startsAt = pub ? new Date(pub) : null;
      if (!title || !startsAt || Number.isNaN(startsAt.getTime())) continue;
      const teams = teamsFromTitle(title);
      if (!teams.home && !teams.away) continue;
      const venueMatch = desc && desc.match(/Speellocatie:\s*([^,]+(?:,\s*[^,]+)*?),?\s*(?:$|Hal\s)/);
      const courtMatch = desc && desc.match(/\bveld\s*(\d+)/i);
      out.push({
        code: codeFromDescription(desc),           // null for toernooien — not selectable
        home: teams.home,
        away: teams.away,
        label: `${teams.home ?? '?'} – ${teams.away ?? '?'}`,
        startsAt: startsAt.toISOString(),
        status,                                     // gepland | gespeeld | vervallen | …
        venue: venueMatch ? venueMatch[1].trim() : null,
        court: courtMatch ? `veld ${courtMatch[1]}` : null,
        permalink: link,
        // Home = the club's own name appears as the FIRST (home) team in the title.
        atHome: clubLc ? (teams.home || '').toLowerCase().includes(clubLc) : true,
      });
    } catch (e) {
      logger.warn(`programme item skipped: ${e.message}`);
    }
  }
  out.sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
  return out;
}

/**
 * Admin window: what the operator cares about.
 *  - "now"      : started ≤ NOW_PLAYING_MIN ago (match length ≈ 2–2.5 h) — may be live
 *  - "soon"     : starts within SOON_HOURS
 *  - "later"    : next LATER_DAYS, after "soon"
 * Returns { now, soon, later } arrays of the same items.
 */
const NOW_PLAYING_MIN = 150 * 60 * 1000;
const SOON_HOURS = 6 * 3600 * 1000;
const LATER_DAYS = 7 * 24 * 3600 * 1000;

export function partitionProgramme(items, now = Date.now()) {
  const buckets = { now: [], soon: [], later: [], past: [] };
  for (const it of items) {
    const t = new Date(it.startsAt).getTime();
    if (Number.isNaN(t)) continue;
    if (t <= now && now - t <= NOW_PLAYING_MIN) it.phase = 'now';
    else if (t > now && t - now <= SOON_HOURS) it.phase = 'soon';
    else if (t > now && t - now <= LATER_DAYS) it.phase = 'later';
    else it.phase = 'past'; // finished/old: shown collapsed, still selectable
    buckets[it.phase].push(it);
  }
  buckets.now.sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
  return buckets;
}
