// ============================================================================
// mapping/nevobo.js — THE ONLY MODULE THAT MAY TOUCH RAW NEVOBO FIELD NAMES.
// ============================================================================
// Schema status: the live-event and metadata shapes below follow the examples
// documented in the official Nevobo OpenAPI 3.2 spec (api.nevobo.nl/docs):
//   CompetitieLivescore: { wedstrijdinstantie, stand:[a,b], sets:[[a,b],…], updatedAt }
//   Wedstrijdinstantie:  { teams:[iri,…], tijdstip, sporthal, status, … }
// The spec explicitly warns the API is NOT stable ("endpoints, properties, …
// kunnen veranderen"). If a captured payload differs, this file is the ONLY
// place to edit. Everything downstream consumes the normalised model.
// ============================================================================

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const SCHEMA_VERSION = 'openapi-documented-2026-11';

const fixturesFile = join(dirname(fileURLToPath(import.meta.url)), 'fixtures.json');
export const FIXTURES = JSON.parse(readFileSync(fixturesFile, 'utf8'));

function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }

/**
 * Normalise one raw SSE event (the `data` of a Mercure message).
 * Returns {kind:'livescore', matchId, stand, sets, at} or null when the event
 * is not recognisable (callers should log `raw` for capture/analysis).
 */
export function mapLivescoreEvent(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return null; }
  }
  if (!isObj(data)) return null;

  const sets = normalizeSets(data.sets);
  const stand = normalizePair(data.stand);
  if (!sets && !stand) return null;

  return {
    kind: 'livescore',
    matchId: typeof data.wedstrijdinstantie === 'string' ? data.wedstrijdinstantie : null,
    // `stand` = sets won [a,b]; kept only as fallback (derivable from `sets`).
    stand,
    sets,
    at: typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString(),
  };
}

function normalizePair(v) {
  if (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(Number(n)))) {
    return [Number(v[0]), Number(v[1])];
  }
  return null;
}

function normalizeSets(v) {
  if (!Array.isArray(v)) return null;
  const sets = v.map(normalizePair).filter(Boolean);
  return sets.length ? sets : null;
}

/**
 * Normalise the metadata GET response (Wedstrijdinstantie). Related resources
 * (teams, sporthal) may be resolved later via mapTeam/mapSporthal.
 */
export function mapMetadata(json) {
  if (!isObj(json)) return null;
  const out = {
    kind: 'metadata',
    matchId: typeof json.uuid === 'string' ? json.uuid : null,
    scheduledAt: typeof json.tijdstip === 'string' ? json.tijdstip : null,
    venue: null,
    statusText: normalizeStatus(json.status),
    teamIrIs: Array.isArray(json.teams) ? json.teams.filter((t) => typeof t === 'string') : [],
    sporthalIri: typeof json.sporthal === 'string' ? json.sporthal : null,
    livescoreIri: typeof json.livescore === 'string' ? json.livescore : null,
  };
  return out;
}

/** Nevobo `status` is a StringWaarde ({waarde?, omschrijving?}); spec shows empty object. */
function normalizeStatus(s) {
  const val = isObj(s) ? (s.waarde ?? s.omschrijving ?? s.naam) : s;
  if (typeof val !== 'string') return null;
  const v = val.toLowerCase();
  // Best-effort Dutch status words; unknown values return null (we derive instead).
  if (v.includes('gepland') || v.includes('vooruitzien')) return 'pre-match';
  if (v.includes('afgerond') || v.includes('gespeeld') || v.includes('afgelopen')) return 'finished';
  return null;
}

/**
 * Normalise a Pouleindeling resource — THIS is what the metadata `teams`
 * array actually contains (verified against the live API, 2026-11-12):
 * { omschrijving: "Aspasia HS 3", indelingsletter: "H", team: "<Team IRI>", … }
 */
export function mapPouleindeling(json) {
  if (!isObj(json)) return null;
  return {
    name: typeof json.omschrijving === 'string' ? json.omschrijving : null,
    letter: typeof json.indelingsletter === 'string' ? json.indelingsletter : null,
    teamIri: typeof json.team === 'string' ? json.team : null,
  };
}

/**
 * Map a Competitie.Team resource (fetched via its IRI; optional — the
 * pouleindeling `omschrijving` is usually the same name). NOTE: `afkorting`
 * was not present in the live response; short names must be derived or
 * configured locally.
 */
export function mapTeam(json) {
  if (!isObj(json)) return null;
  return {
    name: typeof json.naam === 'string' ? json.naam : null,
    short: typeof json.afkorting === 'string' ? json.afkorting : null,
  };
}

/** Map a Sporthal resource (venue name for the overlay footer). */
export function mapSporthal(json) {
  if (!isObj(json)) return null;
  const naam = typeof json.naam === 'string' ? json.naam : null;
  if (!naam) return null;
  const plaats = isObj(json.adres) ? json.adres.plaats : null;
  return { venue: typeof plaats === 'string' && plaats ? `${naam}, ${plaats}` : naam };
}

/** Metadata as consumed by state.applyMetadata (after related fetches resolved). */
export function metadataToState(meta, { teamA, teamB, sporthal } = {}) {
  return {
    teams: {
      a: teamA ?? null,
      b: teamB ?? null,
    },
    scheduledAt: meta.scheduledAt,
    venue: sporthal?.venue ?? null,
    statusText: meta.statusText,
  };
}

/** Mock/replay fixture helpers — same normalised shape. */
export function fixtureLivescoreEvent() {
  return mapLivescoreEvent(FIXTURES.livescoreEvent);
}
export function fixtureMetadata() {
  return mapMetadata(FIXTURES.wedstrijdMetadata);
}
export function fixtureTeams() {
  return [
    mapPouleindeling(FIXTURES.pouleindelingA),
    mapPouleindeling(FIXTURES.pouleindelingB),
  ];
}
