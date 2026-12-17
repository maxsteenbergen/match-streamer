import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyState, applyLivescore, derive, manualAction, setComplete, DelayedTimeline,
} from '../apps/score-service/lib/state.js';

const base = () => emptyState('test/1');

test('setComplete: regulation sets to 25 with 2-point margin', () => {
  assert.equal(setComplete(25, 23, 0), true);
  assert.equal(setComplete(25, 24, 0), false);
  assert.equal(setComplete(26, 24, 0), true);
  assert.equal(setComplete(20, 18, 0), false);
});

test('setComplete: decider set to 15 with 2-point margin', () => {
  assert.equal(setComplete(15, 13, 4), true);
  assert.equal(setComplete(15, 14, 4), false);
  assert.equal(setComplete(12, 10, 3), false); // set 4 still uses 25
});

test('livescore event maps documented example into full set state', () => {
  const s = base();
  const { changed } = applyLivescore(s, {
    kind: 'livescore', matchId: 'x',
    stand: [2, 1],
    sets: [[25, 23], [13, 25], [25, 21], [3, 1]],
    at: '2026-11-12T19:01:22Z',
  });
  assert.equal(changed, true);
  assert.equal(s.sets.length, 4);
  assert.equal(s.setsWon.a, 2);
  assert.equal(s.setsWon.b, 1);
  assert.equal(s.match.status, 'live');
  assert.equal(s.sets[0].complete, true);
  assert.equal(s.sets[3].complete, false);
});

test('finished when a side reaches 3 sets', () => {
  const s = base();
  applyLivescore(s, { kind: 'livescore', sets: [[25, 20], [25, 22], [25, 18]], at: 't' });
  assert.equal(s.match.status, 'finished');
});

test('pre-match metadata yields to live once sets arrive', () => {
  const s = base();
  s.match.scheduledAt = '2026-11-12T19:15:00+01:00';
  s.match.status = 'pre-match'; // e.g. metadata said "gepland"
  applyLivescore(s, { kind: 'livescore', sets: [[3, 1]], at: 't' });
  assert.equal(s.match.status, 'live');
  // finished stays sticky: a later feed event cannot un-finish a match
  s.match.status = 'finished';
  applyLivescore(s, { kind: 'livescore', sets: [[4, 1]], at: 't2' });
  assert.equal(s.match.status, 'finished');
});

test('stand-only event (no sets array) still produces setsWon', () => {
  const s = base();
  applyLivescore(s, { kind: 'livescore', stand: [1, 0], at: 't' });
  assert.deepEqual(s.setsWon, { a: 1, b: 0 });
});

test('manual point increments current set and sets serving', () => {
  const s = base();
  manualAction(s, { type: 'point', team: 'a' }, 't1');
  manualAction(s, { type: 'point', team: 'a' }, 't2');
  manualAction(s, { type: 'point', team: 'b' }, 't3');
  assert.deepEqual(s.sets[0], { a: 2, b: 1, complete: false });
  assert.equal(s.serving, 'b');
});

test('manual undo reverts the last action', () => {
  const s = base();
  manualAction(s, { type: 'point', team: 'a' }, 't1');
  manualAction(s, { type: 'point', team: 'b' }, 't2');
  manualAction(s, { type: 'undo' }, 't3');
  assert.deepEqual(s.sets[0], { a: 1, b: 0, complete: false });
  manualAction(s, { type: 'undo' }, 't4');
  assert.equal(s.sets.length, 0); // before the first point there was no set row
});

test('manual next-set completes current set and starts a new one', () => {
  const s = base();
  manualAction(s, { type: 'point', team: 'a' }, 't1');
  manualAction(s, { type: 'next-set' }, 't2');
  assert.equal(s.sets.length, 2);
  assert.equal(s.sets[0].complete, true);
  assert.deepEqual(s.sets[1], { a: 0, b: 0, complete: false });
});

test('delayed timeline serves snapshots from the past', async () => {
  const tl = new DelayedTimeline(600);
  const s1 = base(); s1.sets.push({ a: 1, b: 0, complete: false }); s1.updatedAt = 'u1';
  const s2 = base(); s2.sets.push({ a: 2, b: 0, complete: false }); s2.updatedAt = 'u2';
  const t0 = Date.now();
  tl.push(s1, t0);
  await new Promise((r) => setTimeout(r, 30));
  tl.push(s2, Date.now());
  assert.equal(tl.at(t0).updatedAt, 'u1');
  assert.equal(tl.at(t0 + 40).updatedAt, 'u2');
  assert.equal(tl.at(t0 - 10), null);
});
