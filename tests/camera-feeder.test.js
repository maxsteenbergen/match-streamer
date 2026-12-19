import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameFeeder, makeBlackFrame } from '../apps/stream/lib/camera-feeder-core.js';

const FB = 12; // tiny frame: width 3 x height 2 yuv420 = 3*2*1.5 = 9? no — tests use 12 for clean slicing
const mk = () => {
  const writes = [];
  const feeder = new FrameFeeder({
    frameBytes: FB, width: 4, height: 2, fps: 30,
    write: (b) => { writes.push(Buffer.from(b)); return true; },
  });
  return { feeder, writes };
};
const frame = (seed) => Buffer.from(Array.from({ length: FB }, (_, i) => (seed + i) % 256));

test('passthrough writes complete frames and keeps the partial tail aligned', () => {
  const { feeder, writes } = mk();
  feeder.onCameraData(frame(1));
  feeder.onCameraData(frame(2));
  feeder.onCameraData(Buffer.from([9, 9, 9])); // partial (1/4 frame)
  assert.equal(writes.length, 2);
  feeder.onCameraData(Buffer.from([7, 7, 7, 7, 7, 7, 7, 7, 7])); // completes the frame
  assert.equal(writes.length, 3);
  // the third emitted frame = the contiguous stream slice: [9,9,9] + [7,7,7,7,7,7,7,7,7][0..9)
  const expected = Buffer.concat([Buffer.from([9, 9, 9]), Buffer.from([7, 7, 7, 7, 7, 7, 7, 7, 7])]).subarray(0, FB);
  assert.deepEqual(writes[2], expected);
});

test('mid-frame cut: hold-mode re-emits only the last COMPLETE frame', async () => {
  const { feeder, writes } = mk();
  feeder.onCameraData(frame(1));               // complete
  feeder.onCameraData(Buffer.from([5, 5, 5])); // camera dies MID-FRAME
  feeder.onCameraGone();                       // hold-mode
  const n0 = writes.length;
  try {
    await new Promise((r) => setTimeout(r, 120)); // a few hold ticks (33 ms each)
    assert.ok(writes.length > n0, 'hold must emit frames');
    for (const w of writes.slice(n0)) assert.deepEqual(w, frame(1)); // never the partial tail
  } finally { feeder.stop(); }
});

test('boot without a camera: hold emits a black frame', async () => {
  const writes = [];
  const feeder = new FrameFeeder({
    frameBytes: FB, width: 4, height: 2, fps: 30,
    write: (b) => { writes.push(Buffer.from(b)); return true; },
  });
  try {
    feeder.onCameraGone(); // camera never delivered anything
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(writes.length >= 1, 'black frame must be emitted');
    const black = makeBlackFrame(4, 2);
    assert.equal(writes[0].length, black.length);
    assert.deepEqual(writes[0], black);
  } finally { feeder.stop(); }
});

test('backpressure drops the oldest complete frames, keeps alignment', () => {
  const { feeder, writes } = mk();
  feeder.onCameraData(frame(1));
  feeder.onCameraData(frame(2));               // write blocks after frame 1? (write returns true here)
  // simulate backpressure: mark drained=false between writes
  feeder.drained = false;
  feeder.onCameraData(frame(3));
  feeder.onCameraData(frame(4));
  feeder.onCameraData(frame(5));
  // dropped down to the newest complete frame; no unbounded growth
  assert.ok(feeder.acc.length <= 2 * FB, `acc bounded: ${feeder.acc.length}`);
  feeder.onDrain(); // consumer drained
  assert.ok(writes.length >= 2);
  for (const w of writes) assert.equal(w.length, FB); // alignment never breaks
});

test('realignment after a mid-frame cut pads the tail and resumes byte-exact', () => {
  const { feeder, writes } = mk();
  feeder.onCameraData(frame(1));
  feeder.onCameraData(Buffer.from([5, 5, 5])); // mid-frame death: 3-byte tail
  feeder.onCameraGone();
  feeder.onCameraStart();                       // new camera starts
  // the partial tail must be PADDED to a full frame (else the encoder's
  // byte counting shifts forever): the emitted frame = [5,5,5] + 9 zeros
  const padded = Buffer.concat([Buffer.from([5, 5, 5]), Buffer.alloc(FB - 3)]);
  assert.deepEqual(writes.at(-1), padded);
  feeder.onCameraData(frame(9));
  feeder.onCameraData(frame(10));
  // the new stream is byte-aligned from zero: emitted frames match the new stream exactly
  assert.deepEqual(writes.at(-2), frame(9));
  assert.deepEqual(writes.at(-1), frame(10));
});

test('makeBlackFrame is proper YUV420 black', () => {
  const f = makeBlackFrame(4, 2);
  assert.equal(f.length, 12); // 4*2*1.5
  assert.equal(f[0], 16);     // Y = 16
  assert.equal(f[8], 128);    // U = 128
  assert.equal(f[11], 128);   // V = 128
});
