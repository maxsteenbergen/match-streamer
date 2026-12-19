# Plan: camera feeder — keep the stream alive across camera restarts

Status: **attempted and reverted (2026-12-19)** — the feeder worked in unit
tests but the live pipeline hit three stacked stdio problems (Node does
not auto-pipe a passed stream into a child's fd >= 3; the encoder's
rawvideo input treats a held pipe's EOF as fatal; the feeder's sync
writes spun on a non-blocking socket). The orientation requirement is
met by the simpler path instead: the orientation applies at the NEXT
stream start (`/api/cam-orientation` + the admin control work; restart
the stream unit to apply — a ~5 s blip + platform reconnect cycle).
The pump/stdio lessons are in the git history of this branch if the
feeder is ever revisited (e.g. with the encoder reading from a NAMED
FIFO instead of a spawned pipe, which sidesteps the pump entirely).

## Requirement (owner, 2026-12-19)

Swap the camera orientation **mid-stream without dropping the platform
pushes**: the Twitch/YouTube connections must survive, viewers see a
brief freeze (~3–5 s) instead of a dead stream + reconnect cycle.

Frequency context: testing is heavy right now (3–4 boots/night, weekly
streams — 77 camera-restart events in 3 days of testing), but the
requirement is functional regardless: an orientation switch must not
take the platforms down.

## The idea in one sentence

Insert a tiny always-on **feeder** process between the camera co-process
and the encoder, so the encoder's input pipe never sees EOF: the RTMP
publish survives every camera restart, and viewers see a brief freeze
(last frame held) instead of a dead stream.

```
rpicam-vid ──stdout──▶ feeder ──stdout──▶ ffmpeg encoder
                       (the FEEDER owns the camera; encoder restarts are
                        invisible to ffmpeg)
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
   - **Ownership (oracle revision)**: the FEEDER owns the camera. It
     spawns, monitors and respawns rpicam-vid itself; camera loss is
     local knowledge inside the feeder. The supervisor's data path is
     ONE hop:
     - feeder spawned with `stdout: 'pipe'`; the supervisor wires
       `feeder.stdout` as the encoder's `stdio[camFd]` (ffmpeg reads the
       raw fd — spawn-time, stable)
     - control channel: the supervisor sends control messages to the
       feeder over IPC (a Node IPC channel or a small control file +
       signal): {cmd: 'restart-camera', orientation: {...}} — used for
       orientation changes
     - feeder death (crash) = respawn the feeder AND the encoder together
       (the feeder is critical infrastructure; a respawn is a ~5 s blip)
   - Frame size: `input.width × input.height × 1.5` bytes (YUV420)
     — read EXACTLY that many bytes per frame; keep a copy of the last
     complete frame
   - Behavior:
     - data → write through to stdout (keep last full frame)
     - **accumulator reset on every camera start**: a camera dying
       mid-frame leaves a partial-frame tail; without a reset every
       later frame is byte-shifted (silent diagonal garbage on air — the
       top correctness risk)
     - stdin end/error (camera gone) → hold-mode: re-emit the last frame
       paced by ABSOLUTE deadlines (a new frame every `1000/fps` ms of
       wallclock — the overlay pts is count-based, so late hold frames
       would show as slow motion on air) until the camera restarts
     - **no first frame at boot** → emit a BLACK frame until the camera's
       first real frame arrives (the encoder must never starve)
     - **backpressure = drop camera frames** (live video: dropping is
       correct, queuing grows latency); hold-mode frames are paced, not
       queued
   - **Backpressure (mandatory)**: honor `stdout.write()`'s `false` return;
     drop incoming frames while `drain` is pending — never queue 4.4 MB
     frames unbounded (OOM)
   - **stdout errors are ignored**: if the encoder dies, the feeder's
     stdout gets EPIPE — the feeder must NOT self-exit; the supervisor
     kills and respawns it (its one job is surviving)
   - Exit policy (one rule): the feeder exits ONLY on SIGTERM/SIGKILL
     from the supervisor. Camera stdin loss → hold forever.
     Supervisor shutdown → systemd kills the whole cgroup anyway
2. **Supervisor wiring changes** (`startEncoder`):
   - Spawn the feeder once per encoder generation (it must die with the
     encoder — it lives on the encoder's pipe)
   - **stdio wiring**: the feeder spawns the camera with
     `stdout: 'pipe'` and pumps it itself; the feeder's stdout is wired
     as the encoder's `stdio[camFd]` (ffmpeg reads the raw fd —
     spawn-time, stable)
   - Control channel: the supervisor sends {cmd: 'restart-camera',
     orientation} to the feeder over IPC for orientation changes
   - On ENCODER death: the supervisor kills the old feeder explicitly and
     spawns a fresh one wired to the new encoder (see lifecycle above)
   - The supervisor's `camProc`-based restart cascade
     (`camera exit → stopEncoder`) is REMOVED — that cascade exists only
     because of the EOF problem the feeder removes
   - The adaptation loop (`speed`, `dropped`) AND the destination shed
     logic must ignore held-gap periods — the supervisor knows camera
     state directly (its own restart-camera IPC), so gate on that; only
     build extra feeder-state plumbing if the sim shows it is needed
3. **Failure modes to handle**
   - Camera never comes back: the feeder holds the last frame forever —
     the stream shows a frozen picture with a LIVE scoreboard (the
     overlay keeps rendering; for volleyball that is the better failure
     mode). The watchdog's camera check does the alerting
   - Feeder crash: respawn feeder + encoder together (~5 s blip; the
     feeder is the one component whose death kills the stream)
   - Encoder death (crash/OOM): the supervisor SIGKILLs the old feeder,
     spawns a fresh one wired to the new encoder. The feeder ignores its
     own stdout EPIPE and never self-exits
   - Half-written last frame at a camera crash mid-frame: the feeder
     discards partial frames (only re-emits COMPLETE ones)
   - Frame-size change (config): the feeder is respawned with the
     encoder anyway
   - MediaMTX `readTimeout: 10s` (verified on the box): a publisher
     silent longer than 10 s is killed — hold-mode MUST keep frames
     flowing (the paced re-emission does; a bare pipe-hold would not)
   - Status page during holds: `dupFrames` should stay ~0 with correct
     pacing (the earlier expectation of a dup climb was an artifact of
     the pts-mix bug); climbing dups during a hold = a pacing bug, treat
     as a test failure. Document on `/status` and in the runbook that a
     held gap means "camera gone, stream held", so the operator does not
     restart a healthy pipeline
4. **Testing**
   - **Unit test for the feeder first** (export the core as a pure
     function): feed synthetic bytes and **cut stdin MID-FRAME**, assert
     the accumulator resets and hold-mode re-emits ONLY complete frames
     at absolute-deadline cadence; resume a new stream and assert
     byte-exact realignment. Cutting on a frame boundary would NOT catch
     the partial-tail bug — the cut must be mid-frame. This cheap test
     is the main guard
   - Sim: start the stack, kill rpicam-vid mid-stream → the relay publish
     stays up (ffplay keeps running, frozen), camera restarts → picture
     resumes; zero player reconnects
   - Orientation switch from the admin UI → same, ~3–5 s freeze
   - Power-loss style: kill the camera twice rapidly → no state leak
   - Watch `dupFrames` during held gaps: climbing dups during a hold = a
     pacing bug, treat as a test failure

## Risks / open questions

- Node throughput: writing ~135 MB/s (2304×1296 YUV) through the feeder —
  trivial memcpy, but verify with the real camera under load
- The encoder's rawvideo read blocks during the gap — confirm the muxer
  keeps the RTMP connection alive when no frames are encoded for a few
  seconds (MediaMTX `readTimeout: 10s`; the hold-mode frame re-emit
  covers it)
- The overlay-renderer's CDP-heartbeat restarts still restart the
  encoder and drop the pushes for ~5 s — the feeder does not cover that
  path (and with the static strip those should be rare)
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
