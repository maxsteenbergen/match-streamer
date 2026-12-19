// Net orientation mapping: rotate180 == hflip+vflip, XORed with the flags.
// Branch order in the filtergraph: 0=none, 1=h, 2=v, 3=hv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { netFlipMap } from '../apps/stream/lib/orientation.js';

test('no orientation -> branch 0', () => {
  assert.equal(netFlipMap({ rotate: 0, hflip: false, vflip: false }).map, 0);
});

test('rotate 180 -> branch 3 (h+v)', () => {
  const r = netFlipMap({ rotate: 180, hflip: false, vflip: false });
  assert.equal(r.map, 3);
  assert.equal(r.h, true);
  assert.equal(r.v, true);
});

test('hflip only -> branch 1', () => {
  assert.equal(netFlipMap({ hflip: true }).map, 1);
});

test('vflip only -> branch 2', () => {
  assert.equal(netFlipMap({ vflip: true }).map, 2);
});

test('rotate 180 + hflip cancels h -> branch 2 (v only)', () => {
  const r = netFlipMap({ rotate: 180, hflip: true });
  assert.equal(r.h, false);
  assert.equal(r.v, true);
  assert.equal(r.map, 2);
});

test('rotate 180 + vflip cancels v -> branch 1 (h only)', () => {
  const r = netFlipMap({ rotate: 180, vflip: true });
  assert.equal(r.h, true);
  assert.equal(r.v, false);
  assert.equal(r.map, 1);
});

test('rotate 180 + both flips -> branch 0 (none)', () => {
  const r = netFlipMap({ rotate: 180, hflip: true, vflip: true });
  assert.equal(r.map, 0);
});

test('missing fields default to 0', () => {
  assert.equal(netFlipMap({}).map, 0);
  assert.equal(netFlipMap().map, 0);
});
