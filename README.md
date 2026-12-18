# aspasia-match-stream

Self-contained, unattended live-streaming appliance for volleyball matches (Netherlands).
One Linux device (e.g. Raspberry Pi) + one USB webcam → streams to Twitch and/or YouTube
with a live scoreboard driven by the Nevobo API. **Everything runs on the device**: no
servers, no cloud, no relay machines. Open source throughout, zero recurring cost.

```
USB cam ──┐
USB mic ──┤   ffmpeg (ONE encode) ──flv──▶ MediaMTX (local) ──┬─▶ YouTube RTMPS
          │        ▲ overlay PNG frames                       └─▶ Twitch RTMPS
Chromium ─┘        (headless, HTML/CSS scoreboard)
                        ▲
        score-service ──┤── Nevobo Mercure feed / manual scoring / mock / replay
```

## Deliverables map

| Deliverable                                                                             | Where                        |
|-----------------------------------------------------------------------------------------|------------------------------|
| Recommendation memo (pipeline + distribution decision, comparison, bandwidth, licences) | `docs/01-memo.md`            |
| Architecture (diagram, data model, risks)                                               | `docs/02-architecture.md`    |
| Test plan                                                                               | `docs/03-test-plan.md`       |
| Configuration reference (every knob)                                                    | `docs/06-configuration.md`   |
| Local recording plan (parked)                                                           | `docs/07-recording-plan.md`  |
| Venue setup runbook                                                                     | `docs/04-venue-runbook.md`   |
| Assumptions & open questions                                                            | `docs/05-assumptions.md`     |
| Provisioning + systemd units + relay config + scripts                                   | `deploy/`                    |
| Score service (Nevobo client, capture, replay, manual scoring, state model)             | `apps/score-service/`        |
| Overlay (HTML/CSS, driven by local SSE)                                                 | `overlay/`                   |
| Web UI (manual scoring page, status page)                                               | `web/`                       |
| Stream supervisor (single encode, per-destination pushers, link-health adaptation)      | `apps/stream/`               |
| Overlay renderer (headless Chromium → FFmpeg frames)                                    | `apps/overlay-renderer/`     |
| Example config                                                                          | `config/config.example.json` |

## Quick start (dev machine, no internet, no camera)

```bash
node --test "tests/*.test.js"                                     # unit tests
node apps/score-service/bin/score-service.js --source mock --delay 2 &
open "http://127.0.0.1:8080/overlay?preview=1&delay=2"               # live scoreboard
open http://127.0.0.1:8080/manual                                 # score it yourself
open "http://127.0.0.1:8080/status"
```

## Home rehearsal on a Linux VM (recommended)

A Fedora VM runs the exact Pi pipeline (`v4l2` + ALSA + Chromium). Full recipe with
a ready-made config in **`docs/03-test-plan.md` § 3b**; config template: `config/config.home-test.json`.
Short version: RPM-Fusion ffmpeg + chromium + MediaMTX, three terminals (score-service →
MediaMTX → stream-supervisor), watch `ffplay rtmp://127.0.0.1:8000/aspasia`.

With a fake camera and a local encode (needs ffmpeg):

```bash
./deploy/scripts/dry-run.sh file    # 30 s test pattern + mock score → mp4
```

## Quick start (the Pi)

```bash
sudo ./deploy/provision.sh
# edit /etc/aspasia/config.json (match URL, delay, profile)
# put stream keys in /etc/aspasia/secrets.env (env) — never in config, never logged
sudo reboot   # boots straight into streaming
```

## Nevobo API compliance (hard rules, implemented in `lib/nevobo.js`)

- HTTPS-only URLs everywhere (http→https redirect counts double).
- 429 → stop; wait `Retry-After` (if present) or exponential backoff; single global gate, never burst-retry.
- `/live` 404 → manual scoring immediately; at most one re-probe per set start.
- Every request (metadata, probe, SSE) sends `User-Agent: <name>/<version> (<contact>)` — configurable in `config.app`.

## Source modes (all feed the same MatchState model)

| Mode                        | Command                                                                    |
|-----------------------------|----------------------------------------------------------------------------|
| Live (production)           | `--source nevobo --capture capture.jsonl`                                  |
| Manual                      | phone → `http://<pi>:8080/manual` (always available, offline-first)        |
| Mock                        | `--source mock`                                                            |
| Replay capture              | `--source replay:capture.jsonl --speed 2 --loop`                           |
| Capture only                | `node apps/score-service/bin/capture.js --match-url … --out capture.jsonl` |
| Replay into running service | `node apps/score-service/bin/replay.js --file capture.jsonl --speed 2`     |

## Licences (summary — full table in docs/01-memo.md)

FFmpeg+x264: GPL (Debian build, run-as-is — fine). Node: MIT. Chromium: BSD-3.
MediaMTX: MIT (verified). `ws` (only npm dep): MIT. This repo: MIT.
