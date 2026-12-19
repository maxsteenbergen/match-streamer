# Plan: camera feeder — keep the stream alive across camera restarts

Status: **planned, not implemented**. Branch: `camera-feeder`.
Motivation: switching the camera orientation (or any camera blip: USB
reconnect, rpicam-vid crash) currently restarts the encoder, which ends
the RTMP publish — MediaMTX tears down the path and every viewer
connection drops (VLC/ffplay die; platforms reconnect after the blip).

## The idea in one sentence

Insert a tiny always-on **feeder** process between the camera co-process
and the encoder, so the encoder's input pipe never sees EOF: the RTMP
publish survives every camera restart, and viewers see a brief freeze
(last frame held) instead of a dead stream.

```
rpicam-vid ──stdout──▶ feeder ──stdout──▶ ffmpeg encoder
                       (owned by the supervisor, restarts are invisible
                        to ffmpeg)
```

## Why it works

- The encoder reads rawvideo from a pipe. Today, when the camera dies,
  the pipe EOFs → ffmpeg finalizes → the publish ends.
- With a feeder holding the pipe and **re-writing the last complete frame
  at ~30 fps** during the gap, the encoder keeps encoding duplicated
  frames (the same thing it does on slow scenes) — output continues, the
  publish stays up, the player freezes on the last frame and unfreezes
  when the camera returns.
- The feeder also re-syncs automatically: the restarted camera starts
  writing whole frames from its beginning, which are frame-aligned with
  the encoder's expectation (frame size is fixed by the config).

## Design

1. **Feeder process** — `apps/stream/bin/camera-feeder.js`
   - Spawns nothing itself; the supervisor wires stdio:
     `camera.stdout → feeder.stdin`, `feeder.stdout → encoder fd`
   - Frame size: `input.width × input.height × 1.5` bytes (YUV420)
     — read EXACTLY that many bytes per frame; keep a copy of the last
     complete frame
   - Behavior:
     - data → write through to stdout (keep last full frame)
     - stdin end/error (camera gone) → hold-mode: re-emit the last frame
       on a ~30 fps timer until the supervisor starts feeding again —
       the timer stops on process exit
   - **Backpressure (mandatory)**: honor `stdout.write()`'s `false` return;
     hold at most ONE pending frame and resume on `drain`. A slow encoder
     during hold-mode otherwise buffers 4.4 MB frames unbounded → OOM
   - **stdout errors are ignored**: if the encoder dies, the feeder's
     stdout gets EPIPE — the feeder must NOT self-exit; the supervisor
     kills and respawns it (its one job is surviving)
   - Exit policy (one rule): the feeder exits ONLY on SIGTERM/SIGKILL
     from the supervisor. Camera stdin loss → hold forever.
     Supervisor shutdown → systemd kills the whole cgroup anyway
2. **Supervisor wiring changes** (`startCamera` / `startEncoder`):
   - Spawn the feeder once per encoder generation (it must die with the
     encoder — it lives on the encoder's pipe)
   - **stdio wiring (corrected)**: Node pipes are fixed at spawn, so the
     supervisor must own BOTH hops:
     - camera spawned with `stdout: 'pipe'`; the supervisor reads that
       stream and pumps the bytes into `feeder.stdin` (feeder spawned
       with `stdin: 'pipe'`)
     - feeder spawned with `stdout: 'pipe'`; the supervisor wires
       `feeder.stdout` as the encoder's `stdio[camFd]` (ffmpeg reads the
       raw fd — that part is spawn-time and fine)
     - camera reconnection = read the NEW camera's stdout stream and keep
       writing into the SAME feeder.stdin. No fd re-attachment needed.
   - On camera exit: DON'T stop the encoder (the feeder holds it) —
     restart ONLY the camera, resume pumping its stdout into the feeder,
     and the encoder resumes with no viewer-visible restart. This CHANGES
     the current restart cascade (`camera exit → stopEncoder`) — that
     cascade exists only because of the EOF problem the feeder removes.
   - On ENCODER death: the supervisor kills the old feeder explicitly and
     spawns a fresh one wired to the new encoder (see lifecycle below).
   - Orientation changes keep working: the orientation restart currently
     stops camera+encoder; with the feeder it can restart the camera
     ONLY → the orientation switch becomes a brief freeze instead of a
     stream drop (the actual feature request)
3. **Failure modes to handle**
   - Camera never comes back: the feeder holds the last frame forever —
     the stream shows a frozen picture with a LIVE scoreboard (the
     overlay keeps rendering; for volleyball that is the better failure
     mode). The watchdog's camera check does the alerting
   - Encoder death (crash/OOM): the supervisor SIGKILLs the old feeder,
     spawns a fresh one wired to the new encoder. The feeder ignores its
     own stdout EPIPE and never self-exits
   - Half-written last frame at a camera crash mid-frame: the feeder
     discards partial frames (only re-emits COMPLETE ones)
   - Frame-size change (config): the feeder is respawned with the
     encoder anyway
   - Status page during holds: `dupFrames` climbs ~30/s and `speed`
     reads ~0 — document this on `/status` (and in the runbook) as
     "camera gone, stream held", so the operator does not restart a
     healthy pipeline
4. **Testing**
   - **Unit test for the feeder first** (export the core as a pure
     function): feed synthetic bytes (2.5 frames), cut stdin, assert
     hold-mode re-emits ONLY complete frames at the right cadence,
     resume a new stream and assert byte-exact realignment. A
     frame-alignment bug would show up as garbage on air — this cheap
     test is the main guard
   - Sim: start the stack, kill rpicam-vid mid-stream → the relay publish
     stays up (ffplay keeps running, frozen), camera restarts → picture
     resumes; zero player reconnects
   - Orientation switch from the admin UI → same, ~3–5 s freeze
   - Power-loss style: kill the camera twice rapidly → no state leak
   - Watch `dupFrames` during held gaps (~30/s during the freeze is
     expected and harmless)

## Risks / open questions

- Node throughput: writing ~135 MB/s (2304×1296 YUV) through the feeder —
  trivial memcpy, but verify with the real camera under load
- The encoder's rawvideo read blocks during the gap — confirm the muxer
  keeps the RTMP connection alive when no frames are encoded for a few
  seconds (MediaMTX publisher timeout must not fire; if it does, the
  hold-mode frame re-emit covers it)
- The adaptation loop (`speed`, `dropped`) AND the destination shed logic
  must ignore held-gap periods — gate both on feeder state, else a camera
  outage would step the bitrate down and shed destinations
- The single-encode design is preserved (the feeder does NO encoding)
- **Scope note**: the frame size comes from the config, so the feeder
  works for ANY camera mode (rpicam today, USB webcams later)
- **Positive failure mode**: during a camera outage the stream shows a
  frozen picture with a live, feed-driven scoreboard — for volleyball
  this is the best degraded state available without new hardware

## Not in scope

- Runtime rotation without any freeze (needs ISP support for 90/270 or
  an ffmpeg-side dynamic rotate — the ISP rejects transposes)
- Recording (parked in docs/07)
