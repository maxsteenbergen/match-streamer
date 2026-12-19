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
     - stdin end/error (camera gone) → switch to hold-mode: re-emit the
       last frame on a 30 fps timer until stdin returns (the supervisor
       reconnects the camera) — the timer MUST stop on process exit
   - Exit behavior: die with the supervisor (SIGTERM); never exit on its
     own except stdin AND a supervisor kill — the whole point is survival
2. **Supervisor wiring changes** (`startCamera` / `startEncoder`):
   - Spawn the feeder once per encoder generation (it must die with the
     encoder — it lives on the encoder's pipe)
   - stdio array: `camFd = feeder.stdout`, `feeder.stdin = camera.stdout`
   - On camera exit: DON'T stop the encoder (the feeder holds it) —
     restart ONLY the camera, reconnect its stdout to the feeder
     (`feeder.stdin = newCamera.stdout`), and the encoder resumes with no
     viewer-visible restart. This CHANGES the current restart cascade
     (`camera exit → stopEncoder`) — that cascade exists only because of
     the EOF problem the feeder removes.
   - Orientation changes keep working: the orientation restart currently
     stops camera+encoder; with the feeder it can restart the camera
     ONLY → the orientation switch becomes a brief freeze instead of a
     stream drop (the actual feature request)
3. **Failure modes to handle**
   - Camera never comes back: the feeder holds the last frame forever —
     the watchdog sees a stale stream-status (encoder "running" but
     stalled on read?) — decide: keep holding (the encoder is alive) and
     let the watchdog's camera check do the alerting; the encoder speed
     will read ~0 and the adaptive logic must NOT step down on a stalled
     INPUT (speed is output-paced… verify behavior and gate the
     adaptation on feeder state if needed)
   - Half-written last frame at a camera crash mid-frame: the feeder
     discards partial frames (only re-emits COMPLETE ones)
   - Frame-size change (config): the feeder is respawned with the
     encoder anyway
4. **Testing**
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
- The adaptation loop (`speed`, `dropped`) must ignore held-gap periods —
  gate on feeder state, else a camera outage could trigger a step-down
- The single-encode design is preserved (the feeder does NO encoding)

## Not in scope

- Runtime rotation without any freeze (needs ISP support for 90/270 or
  an ffmpeg-side dynamic rotate — the ISP rejects transposes)
- Recording (parked in docs/07)
