# Configuration reference — every knob

Three layers, most specific wins:

1. **Secrets** — `/etc/aspasia/secrets.env` (KEY=value, never in git/logs)
2. **Config** — `/etc/aspasia/config.json` (JSON; the repo's `config/config.example.json` mirrors it)
3. **CLI flags** — override config at start

## 1. secrets.env

| Key                   | Used by           | Effect                                                                                                                                                                                              |
|-----------------------|-------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `STREAM_KEY_YOUTUBE`  | stream supervisor | YouTube ingest key                                                                                                                                                                                  |
| `STREAM_KEY_TWITCH`   | stream supervisor | Twitch ingest key                                                                                                                                                                                   |
| `ASPASIA_UI_PASSWORD` | score-service     | HTTP Basic auth (user `aspasia`) protecting `/admin`, `/manual` and all write endpoints. **Unset = everything open** (dev/home-test only). Reads (`/status`, overlay, SSE, health) are always open. |

Keys are read once at supervisor start — rotating one needs a supervisor restart.

## 2. config.json

### App identity (Nevobo UA rule)

| Key                                        | Default                    | Effect                                                                                                                                                                   |
|--------------------------------------------|----------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `app.name` / `app.version` / `app.contact` | NevoboStreamer / 1.0.0 / — | User-Agent `name/version (contact)` on EVERY Nevobo request. Contact must be a mailbox you read — Nevobo support mails it before blocking. Set to `data@gvv-aspasia.nl`. |

### Match selection

| Key                                   | Default | Effect                                                                                                                                                                   |
|---------------------------------------|---------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `nevobo.club.iri` / `.code` / `.name` | —       | Club identity; required for the programme (RSS) and match selection                                                                                                      |
| `nevobo.requireSelection`             | `true`  | When true, no config-pinned match auto-starts the feed — the admin page selects                                                                                          |
| `match.metadataUrl`                   | null    | Pin a match directly (skip the admin page). `/live` is derived by appending `/live`                                                                                      |
| `match.components`                    | null    | Alternative: `{regio, competitie, poule, code, volgnummer, instantie}` to build the URL                                                                                  |
| `match.autoSelect`                    | `true`  | On boot with no selection: preselect the nearest upcoming HOME match (team priority HS1/DS1/HS2/…, then non-H/D teams; earliest start breaks ties). `false` = start idle |
| `nevobo.metadataRefreshMin`           | 60      | Periodic metadata refresh (minutes) — rate-limit friendly                                                                                                                |
| `nevobo.catchUpMinGapSec`             | 20      | Min gap between hub-triggered `/live` catch-up probes                                                                                                                    |
| `nevobo.stallTimeoutSec`              | 90      | No Mercure events for this long → reconnect                                                                                                                              |
| `nevobo.liveRetryPerSet`              | `true`  | One `/live` re-probe at each set start while livescore is 404                                                                                                            |
| `nevobo.requestTimeoutMs`             | 15000   | Per-request timeout                                                                                                                                                      |
| `nevobo.mercureTopicParam`            | `match` | Topic query parameter name (per Nevobo's Mercure docs)                                                                                                                   |

### Server / UI

| Key                           | Default            | Effect                                                                           |
|-------------------------------|--------------------|----------------------------------------------------------------------------------|
| `server.host` / `server.port` | `0.0.0.0` / `8080` | HTTP bind. Reachable on the whole LAN — protect with `ASPASIA_UI_PASSWORD`       |
| `server.password`             | unset              | Config-file alternative to the env password (**discouraged**)                    |
| `runDir`                      | `/run/aspasia`     | tmpfs: `score.txt`, `stream-status.json`, `selection.json`, `stream-live.json`   |
| `assetsDir`                   | null               | Extra static root for `/assets/…` (club logo lives at `web/logo.svg`/`logo.png`) |

### Overlay / delay

| Key                           | Default                        | Effect                                                                                                                                                                                                        |
|-------------------------------|--------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `overlay.scoreDelaySec`       | `15` (CLI `--delay` overrides) | Scoreboard lag behind live, so it never spoils the video. **Set ≈ measured viewer latency + 2 s** (Twitch measured ~4 s at home → 6 s in production config). Keep in sync with `overlayRenderer.url ?delay=…` |
| `overlayRenderer.mode`        | `chromium`                     | `chromium` (PNG frames → ffmpeg) or `none`                                                                                                                                                                    |
| `overlayRenderer.fps`         | `5`                            | Overlay frame rate: capture + composite pace. 5–10 safe; higher re-risks CPU starvation of chromium (the 2026-12-17 wedges)                                                                                   |
| `overlayRenderer.url`         | —                              | The overlay page the renderer loads — **must carry the same `?delay=`** as above, plus `&static=1`                                                                                                            |
| `overlayRenderer.chromiumBin` | `chromium`                     | Chromium binary path                                                                                                                                                                                          |
| `overlayRenderer.userDataDir` | —                              | Writable chromium profile dir; REQUIRED under the hardened systemd unit                                                                                                                                       |

### Capture / audio

| Key                                                    | Default      | Effect                                                                                                                                                                                                                    |
|--------------------------------------------------------|--------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `input.mode`                                           | `lavfi-test` | `v4l2` (USB cam) · `rpicam` (CSI camera via rpicam-vid co-process) · `avfoundation` (Mac) · `file` · `lavfi-test`                                                                                                         |
| `input.device` / `width` / `height` / `fps` / `format` | —            | Per-mode capture geometry                                                                                                                                                                                                 |
| `input.bin` / `input.extraArgs`                        | —            | rpicam only: binary name + extra rpicam-vid args. **Current rpicam-vid needs `["--codec","yuv420"]`** (it defaults to encoded output for `-` and stalls — verified Pi 5). Gym flicker: `--flicker-period 10000us` (50 Hz) |
| `audio.enabled`                                        | `true`       | `false` → silent AAC track still emitted (YouTube requires an audio track)                                                                                                                                                |
| `audio.device`                                         | —            | ALSA device (`hw:CARD=…`) / avfoundation index                                                                                                                                                                            |
| `audio.denoiser`                                       | `afftdn`     | `afftdn` · `arnndn` (needs `rnnoiseModel`) · `none`                                                                                                                                                                       |

### Encode / stream

| Key                                              | Default                         | Effect                                                                                                      |
|--------------------------------------------------|---------------------------------|-------------------------------------------------------------------------------------------------------------|
| `encoder.type`                                   | `libx264`                       | `h264_v4l2m2m` (Pi 4 ONLY — Pi 5 has no HW encoder) · `h264_vaapi` (x86)                                    |
| `encoder.preset`                                 | `veryfast`                      | x264 speed/quality                                                                                          |
| `encoder.tune`                                   | `film`                          | Set `null` for overlay streams (`-tune film` makes YouTube's transcoder stutter)                            |
| `stream.startProfile`                            | `high`                          | Starting bitrate profile: emergency/low/balanced/high/max-quality (1500/2500/3500/4500/6000 kbps)           |
| `stream.maxProfile`                              | `high`                          | Ceiling for adaptive step-up                                                                                |
| `relay.url`                                      | `rtmp://127.0.0.1:8000/aspasia` | Local MediaMTX path (the last URL segment IS the path name)                                                 |
| `output.mode`                                    | `relay`                         | `relay` = encoder → MediaMTX → pushers; `single` = encoder pushes DIRECTLY to the first enabled destination |
| `destinations.<name>.enabled`                    | —                               | `true`/`false` per platform                                                                                 |
| `destinations.<name>.ingest`                     | —                               | RTMPS ingest URL                                                                                            |
| `destinations.<name>.keyEnv` / `.keyFile`        | —                               | Where the stream key comes from                                                                             |
| `stream.autoStreamOnBoot`                        | `false`                         | Go-live state at boot when no session flag exists: `true` = platforms push automatically, `false` = boot dark, start via the admin toggle. The admin Ga live / Stop stream toggle is a SESSION override (tmpfs) — it wins until the next reboot                      |
| `destinations.<name>.restartCooldownSec`         | `0`                             | Min seconds between retries (YouTube Stream-now: ≥300)                                                      |
| `adapt.windowCount`                              | `2`                             | Consecutive congested 10 s windows before a step-down                                                       |
| `adapt.stepUpWindows`                            | `30`                            | Stable windows (≈5 min) before a step-up                                                                    |
| `adapt.shedAfterFails` / `adapt.shedCooldownSec` | `6` / `120`                     | Destination shed threshold + cooldown                                                                       |

## 3. CLI flags

**score-service** (`apps/score-service/bin/score-service.js`):

| Flag                 | Default   | Effect                                               |
|----------------------|-----------|------------------------------------------------------|
| `--config <file>`    | —         | Config file (see above)                              |
| `--source <mode>`    | `nevobo`  | `nevobo` · `mock` · `replay:<file>`                  |
| `--capture <file>`   | off       | Record raw events + probes to JSONL (20 MB rotation) |
| `--delay <sec>`      | `15`      | Overlay score delay (overrides config)               |
| `--port` / `--host`  | config    | Bind override                                        |
| `--run-dir`          | config    | runDir override                                      |
| `--match-url <url>`  | —         | Pin a match (overrides config)                       |
| `--speed` / `--loop` | `1` / off | Replay source pacing                                 |

**stream-supervisor** (`apps/stream/bin/stream-supervisor.js`): `--config <file>`, `--log-level`, `--dry-run`.

**capture / replay** (`bin/capture.js`, `bin/replay.js`): see `--help`; replay POSTs to `/api/inject`.

## 4. HTTP API (:8080)

| Endpoint                  | Auth      | What                                                                                                                  |
|---------------------------|-----------|-----------------------------------------------------------------------------------------------------------------------|
| `GET /api/state`          | open      | Full MatchState                                                                                                       |
| `GET /api/events?delay=N` | open      | SSE: state snapshots, delayed by N s (0 = instant)                                                                    |
| `GET /api/health`         | open      | Clients, feed age, mode                                                                                               |
| `GET /api/matches`        | open      | Club programme (now/soon/later/past), 60 s cache                                                                      |
| `GET /api/match-info`     | open      | Currently selected match                                                                                              |
| `GET /api/stream-status`  | open      | Supervisor status (encoder fps/speed, per-destination state)                                                          |
| `GET /api/stream-live`    | open      | Go-live flag + whether the stream unit runs                                                                           |
| `POST /api/stream-live`   | **Basic** | `{"enabled": true\|false}` — go-live toggle (see below)                                                               |
| `POST /api/select`        | **Basic** | `{"code": "H3E-DB"}` — select + start a match                                                                         |
| `POST /api/deselect`      | **Basic** | Back to open-stream mode (idle, no scoring)                                                                           |
| `POST /api/manual`        | **Basic** | Manual actions: `point`, `undo`, `serve`, `timeout`, `timeout-end`, `next-set`, `correct-set`, `reset`, `resume-feed` |
| `POST /api/inject`        | **Basic** | `{"raw": <captured event>}` — feed a captured event (replay.js target)                                                |
| `GET /api/live?code=X`    | open      | One gated `/live` probe for ANOTHER match (overlay ticker)                                                            |
| `GET /api/cam-orientation`  | **Basic** | Current camera orientation (`{rotate, hflip, vflip}`) |
| `POST /api/cam-orientation` | **Basic** | `{"rotate": 0\|180, "hflip": bool, "vflip": bool}` — applied on the **next frame**, no restart. 90/270 unsupported (would swap width/height). Needs `zeromq` installed for score-service (provision.sh does it); without it the change applies at next stream start. |


## 5. Overlay page URL params

`/overlay?delay=N&preview=1&static=1&scale=0.75&logoH=52&logo=/assets/x.png`

| Param            | Default                 | Effect                                                  |
|------------------|-------------------------|---------------------------------------------------------|
| `delay`          | 0                       | Delayed channel (set = `overlay.scoreDelaySec`)         |
| `preview`        | off                     | Checkerboard background for browser viewing             |
| `static`         | off                     | Never hide the scoreboard                               |
| `scale`          | 0.75                    | Scoreboard size (0.4–1.5)                               |
| `logoH` / `logo` | 52 / `/assets/logo.svg` | Logo height + source (falls back to `.png`, then hides) |

## 6. Behavioural defaults worth knowing

- **Go-live at boot = config preference** `stream.autoStreamOnBoot` (default OFF — fail closed). The admin Ga live / Stop stream
  toggle writes a tmpfs session flag AND starts/stops the systemd units; the toggle is a session override that wins
  until the next reboot.
- **Match selection survives a service restart but NOT a reboot** (`selection.json` lives on tmpfs). Auto-select fills
  the gap on reboot.
- **Manual override**: any scoring action takes the score away from the feed (`match.manualOverride`); feed events are
  ignored until "↻ Live feed overnemen" (`resume-feed`) — or until a match switch/reset.
- **Livescore 404 → manual mode** immediately; one automatic re-probe per set start + two bounded pre-match re-probes.
- **Self-healing stack**: overlay page reloads on dead SSE (20 s boot race / 15 s of connection errors); the renderer
  kills a hung chromium within 10 s (CDP heartbeat); the supervisor restarts encoder+renderer on exit; the systemd
  watchdog restarts the score service if `/api/health` stops answering.
- **Rate limiting**: ONE shared 429 cooldown across feed client, ticker probes and resolver — a 429 anywhere cools
  everything (≥ `Retry-After`, else exponential backoff with jitter, capped 5 min).
