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

---

## Implementation findings (2026-12-19, attempted + reverted)

The plan was executed on this branch. The feeder core passed its unit tests
(frame alignment, hold cadence, mid-frame cut, realignment — 6/6) and the
wiring worked: the encoder started, the camera started under the feeder's
ownership, the first frames flowed. The live pipeline then failed in three
stacked ways, each only visible after the previous was fixed:

1. **Node does not auto-pipe a passed stream into a child's fd ≥ 3.**
   `stdio[camFd] = feederProc.stdout` created a socketpair whose parent
   side nobody pumped — the encoder starved at fps 0. Fix attempt: an
   explicit supervisor-side pump (`feederProc.stdout.on('data') →
   `encoderProc.stdio[camFd].write()`, pause/resume on backpressure).

2. **The encoder's rawvideo input treats a held pipe's EOF as fatal.**
   With the pump in place the encoder started, but every camera death
   (the normal orientation flow) still killed the encoder once its input
   pipe closed — the hold only delays the EOF, it does not prevent the
   pipe close when the supervisor respawns the feeder+encoder together.

3. **The feeder's writes through `process.stdout` / `fs.writeSync` on the
   Node-stdio socketpair spun at 100% CPU with zero bytes delivered.**
   writeSync on the non-blocking stdio socketpair returns/throws EAGAIN
   (the parent-side pump is not draining at that moment), and both a
   busy-wait retry and a paced retry left the feeder spinning while the
   pipeline stalled. Symptom chain observed: encoder fps 0 →
   "Error during demuxing: Immediate exit requested" → the systemd
   watchdog restart → repeat every ~2.5 min.

Compounding factors that made the first live run look healthy and then
degrade: the admin UI's runtime orientation control wrote the orientation
file (rotate=180 + hflip from the venue mount), so every restart cycle
restarted the camera under the feeder while the state file said the
opposite of what the first tests had verified.

### What worked (keep these regardless)

- The static match strip, the CPU thread caps, the orphan cleanup, the
  CDP heartbeat, the DNS pin, `--codec yuv420` — all verified live.
- The orientation control itself: `/api/cam-orientation` + the admin card
  + the persistent file. It applies at the next stream-unit restart
  (~5 s blip + a platform reconnect cycle). The simpler path (apply at
  the next stream start, not mid-stream) is what production uses now.

### Open questions for a smarter agent

The parent agent burned three fix rounds on the Node stdio path and
recommends against continuing on this architecture without new insight.
The requirement stands (orientation switch mid-stream without dropping
the platform pushes). Questions:

1. **Is there a fundamentally different data path** that keeps ONE ffmpeg
   encode alive across a camera co-process restart on Node 20/libuv?
   (Named FIFO instead of a spawned pipe? A Unix socket with a real
   protocol? ffmpeg's `-protocol_whitelist` + a file source with
   `readrate`? A double-encoder with an RTMP-level relay switchover?)
2. **Is WebRTC the wrong layer for the preview** and would an MJPEG or
   HLS snapshot endpoint on the score service be the better aiming tool
   (sub-second delay is not required for aiming)?
3. **Is mid-stream orientation switching actually required**, or is
   "apply at the next stream start" (between matches/sets) enough for
   the venue reality — the operator is normally not at the Pi's physical
   location mid-match either?
4. **Is the 100% CPU spin during writeSync-retry a Node bug** (writeSync
   on a non-blocking socketpair returning EAGAIN instead of blocking),
   and is there a flag/library (e.g. spawning the feeder's stdout as a
   FILE type, or `fcntl` O_NONBLOCK clearing via a tiny native addon)
   that makes the socketpair block properly?

Answer with: the recommended next move (implement differently / revert
permanently / a specific different architecture), the single biggest
assumption to re-examine, and what evidence would change your mind.

---

## Oracle review #2 (2026-12-19, after the revert)

The oracle endorsed stopping this architecture but NOT the requirement,
and NOT a permanent revert. It re-diagnosed two of the three failures
from the code and proposed a concrete replacement architecture.

### Re-diagnosed failures

1. **The EAGAIN spin is not a Node bug.** Once Node touches
   `process.stdout` on a pipe/socket, libuv sets fd 1 O_NONBLOCK —
   `fs.writeSync` then returns EAGAIN instead of blocking, and the old
   catch busy-waited 100 ms at 100% CPU. The feeder must never use fd 1
   through Node at all.
2. **"Node doesn't auto-pipe" was likely a misdiagnosis.** In the
   supervisor, `stdio[camFd] = feederProc.stdout` + the pump writing into
   `encoderProc.stdio[camFd]` meant the pump was writing back into the
   feeder's own stdout — the encoder never received the bytes. That
   matches the observed fps 0 exactly. Unverified; a 10-line check would
   confirm.
3. **The rawvideo ratchet (failure 2) is inherent to the respawn shape:**
   the kernel pipe retains unread partial bytes across encoder respawns,
   so every new encoder starts misaligned — alignment never self-heals.
   A ratchet, not a one-off.

### Revised architecture (recommended): named FIFO, per encoder generation

- Encoder input becomes a FILE path instead of `pipe:<fd>`:
  `-f rawvideo -i /run/aspasia/cam-<gen>.fifo` — no stdio pump, no IPC
  data path, no fd 1 through Node at all.
- The feeder `mkfifo`s a fresh path per encoder generation and opens it
  `fs.openSync(path, 'r+')` (O_RDWR on Linux: the feeder keeps a writer
  and a reader alive so ffmpeg never sees EOF). Writes via `writeSync`
  on that fd — no O_NONBLOCK problem.
- Feeder writes only complete frames. The camera's stdout stays a normal
  Node pipe (which the feeder reads itself, as it already does).
- On encoder restart the supervisor sends {cmd: 'new-gen', path}; the
  feeder closes the old fd and opens the new FIFO. The new encoder starts
  with an empty pipe, so no stale partial frame.
- Orientation: the feeder restarts rpicam-vid internally (unchanged).
  Hold/black-frame logic unchanged. Logging to stderr only.
- The supervisor's pump, `stdio[camFd]` wiring and the camera-exit
  cascade removal all become unnecessary — delete them.

This resolves open questions 1 (a different data path: named FIFO) and
4 (the spin is avoided by not using the stdio socket). Question 2
(WebRTC preview) is out of scope; question 3 is settled by the owner's
requirement (mid-stream switching stands).

### What would change the oracle's mind

- A 20-line Node spike on the Pi: the feeder writes synthetic frames
  (a 4-byte frame index in each frame's first bytes) into a FIFO at
  30 fps with absolute-deadline pacing, ffmpeg encodes from
  `-i <fifo>`, and ffmpeg is killed and respawned 10 times over 60 s.
  If frame indices stay contiguous after each respawn and the feeder's
  CPU stays idle → go ahead with the FIFO architecture.
- If ffmpeg's rawvideo FIFO reader shows the same "Immediate exit
  requested" cycle → the problem is ffmpeg input handling, not the
  pipe → revert permanently and keep the next-start orientation.
- If a stdio-pump check shows the encoder DID receive bytes → the
  pump diagnosis was wrong, but the O_NONBLOCK finding still stands
  for the feeder side.

### Approved next step (pending owner go-ahead)

A standalone spike under /tmp/fifo-spike/ (no production touch):
mkfifo + a Node writer (index-tagged synthetic frames, absolute-deadline
pacing) + ffmpeg killed/respawned 10× over 60 s + a contiguity check.
Production keeps the next-start orientation fallback until it passes.

---

## FIFO spike result (executed 2026-07-XX on the Pi) — **FAIL → permanent revert**

Spike ran under `/tmp/fifo-spike/`, no production touch. Real frame size
(2304×1296 YUV420, 4,478,976 B/frame), index-tagged frames (BE uint32 in the
first 4 bytes), absolute-deadline pacing, 10 ffmpeg generations killed with
SIGKILL every 5 s, then a mid-frame-cut phase (with and without padding).
Writer produced 1,561 frames over 75 s.

| gen | decodable frames | first indices |
|-----|------------------|---------------|
| 0   | 71               | 0, 1, 2, 3 …  |
| 1   | 89               | 129, 130, 132 … |
| 2   | 75 (then garbage)| 255, then reset to 1, 2, 3 |
| 3   | 92               | 132, 133, 134 … (backward jump) |
| 4–9 | **0**            | all zeros     |
| cut | **0**            | all zeros     |

**Every generation after the first three decoded 470+ frames with not one
recoverable frame index.** The stream byte-shifts at each encoder death and
never re-aligns. Mid-frame-cut padding was never even exercised — the stream
was already unrecoverable by then.

### Why the FIFO does not fix failure 2

The named FIFO solves EOF (O_RDWR keeps the pipe alive) and O_NONBLOCK
(blocking fd, no spin) — both confirmed working: ffmpeg never printed
"Immediate exit requested" and decoded continuously for the full 75 s.
**But it does not solve alignment.** When ffmpeg dies, the bytes it had
already pulled into its internal AVIO buffer vanish with the process: the
FIFO's read pointer has advanced past them, so the next ffmpeg instance
starts mid-frame at an offset the feeder cannot know. The rawvideo demuxer
has no resync mechanism, so every subsequent frame is garbage. The shift is
invisible to the feeder (bytes_consumed = written − FIONREAD, but consumed ≠
demuxed), so no feeder-side logic can recover it without reading ffmpeg's
mind. The only real fix is drain-and-realign after every encoder death — a
fourth round of fixes we pre-committed not to pursue.

### Decision (per the bar agreed before the spike)

- Spike failed → **camera-feeder branch is dead. Do not merge. Keep it for
  the record only.**
- Production orientation control stays as shipped on `main`:
  `/api/cam-orientation` applies at the next stream-unit restart
  (~5 s blip + platform reconnect). This is the permanent behaviour.
- No further feeder iterations.
