// FrameFeeder core — frame-aligned passthrough with hold-mode.
// Pure logic; the bin wrapper wires real stdio/spawn/IPC.
// See docs/08-camera-feeder-plan.md.
//
// Contract:
// - onCameraData(chunk): raw camera bytes in (arbitrary chunking)
// - onCameraGone(): camera lost → hold-mode (re-emit the last complete
//   frame paced by ABSOLUTE deadlines; no count drift)
// - onCameraStart(): a camera (re)started → accumulator reset + hold exit
//   (a mid-frame camera death leaves a partial tail; without the reset
//   every later frame is byte-shifted = garbage on air)
// - onDrain(): the consumer drained — resume writing
// - write(buf) returns false on backpressure; the feeder then DROPS the
//   oldest complete frames (live video: dropping is correct, queuing
//   grows latency) and keeps only the newest complete frame + tail

export function makeBlackFrame(w, h) {
  // proper YUV420 black: Y=16, U=V=128
  const y = w * h, u = y >> 2;
  const f = Buffer.alloc(y + 2 * u);
  f.fill(16, 0, y);
  f.fill(128, y, y + 2 * u);
  return f;
}

export class FrameFeeder {
  constructor({ frameBytes, width, height, fps, write, onHoldChange }) {
    this.frameBytes = frameBytes;
    this.width = width;
    this.height = height;
    this.frameMs = Math.round(1000 / (fps || 30));
    this.write = write;
    this.onHoldChange = onHoldChange;
    this.reset();
    this.drained = true;
    this.holding = false;
    this.holdNextAt = 0;
    this.holdTimer = null;
  }

  reset() {
    this.acc = Buffer.alloc(0);
    this.lastFrame = null;
  }

  onCameraStart() {
    // A camera dying mid-frame leaves a partial tail in the accumulator.
    // The encoder counts bytes from ITS stream: discarding the tail would
    // shift every later frame (the corruption ratchet). PAD the tail to a
    // full frame and emit it as a normal frame — one glitchy row at the
    // switch, then the new camera's frames are byte-aligned.
    if (this.acc.length % this.frameBytes !== 0) {
      const pad = this.frameBytes - (this.acc.length % this.frameBytes);
      this.acc = Buffer.concat([this.acc, Buffer.alloc(pad)]);
      this.pump();
    }
    this.reset();
    if (this.holding) {
      this.holding = false;
      if (this.holdTimer) { clearTimeout(this.holdTimer); this.holdTimer = null; }
      this.onHoldChange?.(false);
    }
  }

  onCameraData(chunk) {
    this.acc = this.acc.length ? Buffer.concat([this.acc, chunk]) : chunk;
    this.pump();
  }

  pump() {
    while (this.acc.length >= this.frameBytes) {
      const frame = this.acc.subarray(0, this.frameBytes);
      if (!this.drained) {
        // backpressure: drop the OLDEST complete frames, keep the newest
        // complete frame + tail (keeps byte alignment; bounds memory)
        const complete = Math.floor(this.acc.length / this.frameBytes) * this.frameBytes;
        const keepFrom = complete - this.frameBytes;
        if (keepFrom > 0) this.acc = Buffer.from(this.acc.subarray(keepFrom));
        return;
      }
      this.acc = this.acc.length > this.frameBytes ? Buffer.from(this.acc.subarray(this.frameBytes)) : Buffer.alloc(0);
      this.lastFrame = Buffer.from(frame);
      // write() true = the buffer accepted the frame → we can write on
      this.drained = this.write(this.lastFrame);
      if (!this.drained) return;
    }
  }

  onDrain() {
    this.drained = true;
    this.pump();
  }

  onCameraGone() {
    if (this.holding) return;
    this.holding = true;
    this.holdNextAt = Date.now();
    this.onHoldChange?.(true);
    this.holdTick();
  }

  holdTick() {
    if (!this.holding) return;
    // absolute-deadline pacing: holdNextAt advances strictly by frameMs so
    // the encoder's count-based pts never falls behind wallclock (a late
    // tick fires again immediately to catch up)
    this.holdNextAt += this.frameMs;
    if (this.drained) {
      const frame = this.lastFrame ?? makeBlackFrame(this.width, this.height);
      this.drained = this.write(frame);
    }
    const wait = Math.max(0, this.holdNextAt - Date.now());
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => this.holdTick(), wait);
  }

  stop() {
    this.holding = false;
    if (this.holdTimer) { clearTimeout(this.holdTimer); this.holdTimer = null; }
  }
}
