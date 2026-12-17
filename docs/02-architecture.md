# Architecture

## Diagram

```mermaid
flowchart LR
    subgraph device["Raspberry Pi / Debian appliance"]
        direction TB

        subgraph inputs["Capture"]
            CAM["USB webcam\n/dev/video0"]
            MIC["USB mic / cam audio\nALSA hw:X,0"]
        end

        subgraph score["score-service (Node, :8080)"]
            NEV["NevoboClient\n+ rate-limit gate\n+ SSE/Mercure"]
            MAP["mapping/nevobo.js\n(single schema isolation)"]
            ST["MatchState store\n+ delayed timeline"]
            MOCK["MockSource"]
            REPLAY["ReplaySource"]
            HTTP["HTTP: static pages,\nSSE /api/events, REST"]
        end

        subgraph video["Video chain"]
            OR["overlay-renderer\nheadless Chromium → PNG frames"]
            ENC["ffmpeg: composite + encode ONCE\nx264 4500k / v4l2m2m / VAAPI"]
        end

        subgraph out["Distribution"]
            RELAY["MediaMTX (local RTMP :8000)"]
            PYT["pusher ffmpeg -c copy\n→ YouTube RTMPS"]
            PTW["pusher ffmpeg -c copy\n→ Twitch RTMPS"]
        end

        SUP["stream-supervisor\nprofiles, link health,\nstep-down/up, shed logic"]
        WD["watchdog\n(systemd)"]
        MAN["manual scoring page\n(phone, LAN)"]
    end

    API["api.nevobo.nl\nmetadata GET + /live 404-probe"]
    HUB["Mercure hub\n(SSE, topic=match)"]
    YT["YouTube Live"]
    TW["Twitch"]

    CAM --> ENC
    MIC --> ENC
    OR -->|pipe fd3 PNG 5fps| ENC
    ENC -->|flv| RELAY
    RELAY --> PYT --> YT
    RELAY --> PTW --> TW
    SUP -->|spawn/monitor| ENC
    SUP -->|spawn/monitor| PYT
    SUP -->|spawn/monitor| PTW
    SUP -->|progress stats| SUP
    SUP -->|status json /run/aspasia| WD

    API --> NEV
    HUB <--> NEV
    NEV --> MAP --> ST
    MOCK --> ST
    REPLAY --> ST
    ST --> HTTP
    MAN -->|REST| HTTP
    HTTP -->|SSE state| OR
    HTTP -->|/overlay| OR
    ST -->|score.txt reload=1| ENC
    HTTP -->|preview| MAN
```

## Processes (systemd)

| Unit | What | Restart |
|---|---|---|
| `aspasia-score.service` | score-service: Nevobo feed / manual / mock, HTTP :8080, overlay pages, score.txt | `always`, watchdog 30 s |
| `mediamtx.service` | local RTMP relay :8000 | `always` |
| `aspasia-stream.service` | stream-supervisor: encoder + pushers + adaptation | `always` |
| `aspasia-watch.service` | 60 s watchdog script (see below) | `always` |

## Data model — MatchState

One canonical model; every producer (feed, manual, mock, replay) writes it; every consumer reads it.

```jsonc
{
  "match": {
    "id": "regio-west/…/FB/1/1",
    "status": "pre-match | live | finished | unknown",   // DERIVED unless feed states it
    "mode": "nevobo | manual | mock | replay",
    "scheduledAt": "2026-11-12T19:30:00+01:00",          // metadata (tijdstip)
    "startedAt": null,                                    // DERIVED: first score event
    "venue": "Sporthal De Koog",                          // metadata (sporthal.naam)
    "feedOk": true,
    "feedLastEventAt": "2026-11-12T20:01:22Z"
  },
  "teams": {
    "a": { "name": "Slide A-1", "short": "SLI", "logo": "/assets/logo-slide.png" },
    "b": { "name": "Recreo B-1", "short": "REC", "logo": null }
  },
  "sets": [ { "a": 25, "b": 23, "complete": true },
            { "a": 13, "b": 25, "complete": true },
            { "a": 3,  "b": 1,  "complete": false } ],  // last entry = current set
  "serving": "a",              // NOT in feed → manual toggle / heuristic default
  "timeouts": { "a": 0, "b": 0, "active": null },
  "updatedAt": "2026-11-12T20:01:22Z"
}
```

### Field provenance

| Field | Source |
|---|---|
| Team names/shorts | metadata endpoint (`Competitie.Team`: `naam`, `afkorting`) — the live feed carries **no names** |
| Venue, scheduled time, match status text | metadata (`sporthal`, `tijdstip`, `status`) |
| Sets won | feed `stand` (fallback: derived from completed sets) |
| Per-set points, current set | feed `sets` (last entry = in-progress; `complete` derived: `(p≥25 ∧ |p−q|≥2) ∨ (set5 ∧ p≥15 ∧ |p−q|≥2)`) |
| Feed timestamp | feed `updatedAt` |
| Serving team | **not provided** — manual toggle on the scoring page; heuristic: winner of previous point |
| Timeouts | **not provided** — manual |
| Logos | **not in API** (checked `Vereniging`/`Team` schemas) — local assets keyed by club name |
| Match started/finished | derived: first event → `live`; any side reaches 3 sets → `finished` |

### Schema isolation & tools

- `lib/mapping/nevobo.js` is the **only** module that touches raw Nevobo field names. Fixtures in `lib/mapping/fixtures/` currently mirror the **documented examples in the official OpenAPI spec**. Replacing the sample with a captured payload means editing the fixtures + this one file.
- `capture` mode (`score-service --capture out.jsonl` or `bin/capture.js`) records raw SSE events + timestamps + hub URL.
- `bin/replay.js` replays JSONL into a running service at configurable speed (`--speed 2`, `--loop`); the service also accepts `--source replay:file.jsonl` so everything is testable offline.
- `MockSource` generates a whole synthetic match against the documented schema for full end-to-end tests with zero internet.

## Score-delay design

State changes are appended to a timeline. `GET /api/events?delay=N` (SSE) serves snapshots from `now − N s`, so the overlay never spoils the action ahead of the video latency. Set N ≈ measured viewer latency + 2 s margin (6 s in the 2026-12 home test, Twitch measured ~4 s); the browser preview can use `?delay=0`. The scoreboard can never reach the viewer before the camera does — both ride the same encode.

## Open-stream mode & go-live toggle

- **Deselect** (`/api/deselect` or the admin page's **Geen wedstrijd**): drops the match, wipes state to idle (`mode: none`) and removes the persisted selection. The overlay hides the scoreboard AND the ticker (a fake 'Team A 0-0 Team B' on a live open stream is worse than none) and shows the club logo only. Its Nevobo probing stops.
- **Go-live toggle** (`/api/stream-live`, admin page **Ga live / Stop stream**): writes `/run/aspasia/stream-live.json` (tmpfs — **defaults to ON after a reboot**, preserving plug-in-and-go) which the supervisor polls every 5 s to pause/resume the platform pushers; POST also starts/stops the systemd units via a scoped sudoers rule. The encoder and overlay keep running while paused — only the platform pushes stop.

## Self-healing (three layers)

1. **Overlay page watchdog**: reloads on a 20 s boot race (no state after load) or >15 s of SSE connection errors. Quiet-match silence is normal and does NOT reload.
2. **Renderer CDP heartbeat**: a hung chromium freezes the page (DOM, timers, screencast) while the renderer node keeps re-sending the last frame — the renderer exits after 10 s of CDP silence; the supervisor restarts renderer + encoder (~10 s stream blip).
3. **Supervisor restart + shed**: encoder/pusher exits reconnect with backoff; persistently failing destinations are shed and retried after a cooldown; the systemd watchdog restarts the score service if `/api/health` stops answering.

Also verified: CDP screencast only samples on REAL main-thread paints — a fully static page produces zero frames and the encoder would composite the transparent startup frame forever. The overlay page therefore nudges a 1 px keepalive element once per resend tick (cheap main-thread paint) so captures always flow in every mode.

## Manual scoring (offline-first)

`/manual` on the Pi's web UI: +1 per side, undo, serve toggle, timeout, next set, mode switch. Works with **no inbound connectivity at all** (LAN/Wi-Fi AP to the Pi). If `/live` returns 404 → the service switches to manual mode immediately (rate-limit rule 3) and retries the live endpoint only once at the start of each new set (configurable). Manual actions can override the feed at any moment: a scoring action sets `match.manualOverride` and source events are then ignored until the operator presses "↻ Live feed overnemen" on the manual page (`resume-feed`).

## Link-health / adaptive bitrate

Signals, all measured **from the stream itself** (no speed-test servers):
- encoder `-progress`: `speed` (< 0.9 = falling behind), `dropped_frames` delta, `bitrate`, `dup_frames` (exposed as `dupFrames` in stream-status; healthy ≈ frozen after startup)
- pusher ffmpeg progress: stalls/reconnects/errors; a pusher silent for 30 s is **killed and reconnected** (progress-stall watchdog — a hung ffmpeg cannot recover itself)
- reconnect counts per destination; the local status page renders all of it live via `/api/stream-status`

Policy: sustained congestion 20 s → one profile step down (high→balanced→low→emergency); stable at step-up threshold for 10 min → step up. A destination that keeps failing is **shed** (dropped, status shown on the status page, retried after cooldown). Stepping the bitrate down/up restarts only the encoder (~2 s glitch) — pushers and overlay are untouched.

## Platform ingest specifics (YouTube)

- **Audio track mandatory**: YouTube's Stream-now ingest accepts a video-only
  publish but never activates the broadcast ("no incoming data"). The encoder
  always emits a silent AAC track, generated as a **filter_complex source**
  (`anullsrc` filter) — deliberately NOT a `-re`-paced lavfi input, which
  collides with the overlay PNG pipe and collapses the filtergraph to ~2
  unique fps (details in the venue runbook).
- **Transport: direct RTMPS on Linux.** Debian-arm64 ffmpeg (GnuTLS) pushes
  to Twitch and YouTube RTMPS natively — no tunnel needed (verified on the
  VM dry run, 2026-12-10). The stunnel sidecar (`:19351`) is a Mac/brew-only
  workaround for brew ffmpeg's broken TLS verify; `mac-stream.sh` starts it
  there. Twitch pushes direct everywhere.
- **Restart cooldown**: ≥5 min between YouTube session restarts.
- **Key handling**: keys load once at supervisor start; a rotated key needs a
  restart, and a stale key is silently discarded by the ingest ("no data"
  with a perfectly healthy encoder).
- **Pusher resilience** (per-destination ffmpeg remuxers, independent
  reconnect): `rw_timeout` on input AND output (a blocked write to a
  half-closed ingest socket otherwise hangs forever — zombie "pushing"), a
  30 s progress-stall watchdog in the supervisor kills hung pushers, and
  pusher exits log their captured stderr (redacted). Persisted-failure
  destinations are shed and retried after a cooldown.

## Risks & edge cases

| Risk | Mitigation |
|---|---|
| 50 Hz gym flicker | `v4l2-ctl --set-ctrl=power_line_frequency=1` at boot (`deploy/scripts/camera-setup.sh`); manual exposure guidance in runbook |
| Long-lived SSE through venue proxies | HTTP/1.1 + keepalive, 90 s stall detector → reconnect, exponential backoff with jitter, `Last-Event-ID` resume; last state kept on screen with "score delayed" badge |
| 429 rate limiting | single global gate; on 429 stop, wait `Retry-After` (≥ header value) or exponential backoff, never burst-retry; HTTPS-only URLs everywhere; UA `NevoboStreamer/1.0.0 (contact@…)` on every request incl. SSE |
| `/live` 404 | manual scoring immediately; one retry per set start |
| Hub→file lag | measured 2026-11-14 (live match): the Mercure hub delivers revision N while `/live` already holds N+1 (~30–60 s ≈ 1–2 rallies). Mitigation: one bounded catch-up probe per hub event (≥ 20 s apart, same gate, 429-aware); hub payload remains the fallback |
| No NTP | nothing uses absolute clock for logic; timestamps are monotonic-local; "clock unset" badge if RTC absent |
| A/V drift | single ffmpeg process for both inputs, `-use_wallclock_as_timestamps`, `aresample` + `async`, one mux |
| SD wear | read-only root + overlayfs documented; logs → journald volatile + tmpfs; writes only to `/var/lib/aspasia` (capture files) |
| Power loss | journald + systemd auto-start; encoder idempotent; no config writes during run |
| Gym music copyright | audio chain (denoise/limit) does not remove music; runbook: verify venue has music licence (Buma/Stemra via venue), prefer muting music segments; YouTube VOD claim review procedure |
| GDPR (filming people, NL) | generic crowd/ambience filming with venue permission + signage ("live stream with registration" notice); no recognisable-focus close-ups; retention limited (no local VOD by default; platform VODs deleted after X days via runbook procedure); document lawful basis with the venue |
