import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mapLivescoreEvent, mapMetadata, mapPouleindeling, mapTeam, mapSporthal, metadataToState, FIXTURES, SCHEMA_VERSION,
} from '../apps/score-service/lib/mapping/nevobo.js';
import { applyLivescore, applyMetadata } from '../apps/score-service/lib/state.js';

// The mapping module is the ONLY place allowed to know Nevobo field names.
// These tests pin the documented schema (api.nevobo.nl OpenAPI 3.2 examples).

test('documented livescore example maps fully', () => {
  const ev = mapLivescoreEvent(FIXTURES.livescoreEvent);
  assert.equal(ev.kind, 'livescore');
  assert.equal(ev.matchId, '/competitie/wedstrijden/regio-west/3000-seniorencompetitie/regio-west-h2l-8/FB/1/1');
  assert.deepEqual(ev.stand, [2, 1]);
  assert.deepEqual(ev.sets, [[25, 23], [13, 25], [25, 21], [3, 1]]);
  const { state: s } = applyLivescore(require0(), ev);
  assert.equal(s.setsWon.a, 2);
  assert.equal(s.match.status, 'live');
});

test('livescore event as raw JSON string also maps (SSE data arrives as string)', () => {
  const ev = mapLivescoreEvent(JSON.stringify(FIXTURES.livescoreEvent));
  assert.deepEqual(ev.sets[0], [25, 23]);
});

test('unknown/garbage events map to null (logged for capture, never crash)', () => {
  assert.equal(mapLivescoreEvent('not json'), null);
  assert.equal(mapLivescoreEvent({ foo: 1 }), null);
  assert.equal(mapLivescoreEvent(null), null);
});

test('metadata maps teams IRIs, time, venue and livescore IRI', () => {
  const meta = mapMetadata(FIXTURES.wedstrijdMetadata);
  assert.equal(meta.scheduledAt, '2026-11-12T19:15:00+01:00');
  assert.equal(meta.teamIrIs.length, 2);
  assert.equal(meta.statusText, 'pre-match');
});

test('pouleindeling mapping (VERIFIED live shape: omschrijving is the display name)', () => {
  const t = mapPouleindeling(FIXTURES.pouleindelingB);
  assert.equal(t.name, 'Aspasia HS 3');
  assert.equal(t.letter, 'H');
  assert.equal(t.teamIri, '/competitie/teams/ckl9s0b/heren/3');
});

test('team + sporthal mapping and metadataToState wiring', () => {
  const team = mapTeam(FIXTURES.team);
  assert.equal(team.name, 'Aspasia HS 3');
  const sporthal = mapSporthal(FIXTURES.sporthal);
  assert.equal(sporthal.venue, 'Nieuwe Bankrashal, Amstelveen');
  const meta = mapMetadata(FIXTURES.wedstrijdMetadata);
  const ms = metadataToState(meta, {
    teamA: mapPouleindeling(FIXTURES.pouleindelingA),
    teamB: mapPouleindeling(FIXTURES.pouleindelingB),
    sporthal,
  });
  const s = applyMetadata(require0(), ms);
  assert.equal(s.teams.a.name, 'AMVJ-Martinus HS 2');
  assert.equal(s.teams.b.name, 'Aspasia HS 3');
  assert.equal(s.match.venue, 'Nieuwe Bankrashal, Amstelveen');
  assert.equal(s.match.scheduledAt, '2026-11-12T19:15:00+01:00');
  assert.equal(s.match.status, 'pre-match');
});

// schema version marker must exist so future payload changes are trackable
test('schema version is recorded', () => {
  assert.equal(typeof SCHEMA_VERSION, 'string');
});

function require0() {
  // fresh empty state
  return { match: { status: 'unknown', mode: 'test', scheduledAt: null, startedAt: null, venue: null, feedOk: false, feedLastEventAt: null }, teams: { a: {}, b: {} }, sets: [], serving: null, timeouts: { a: 0, b: 0, active: null }, updatedAt: null };
}
