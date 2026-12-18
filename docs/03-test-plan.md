# Test plan

Everything is testable **without a live match, without a camera and without internet**. Order below matters.

## 0. Unit tests (offline)

```
node --test "tests/*.test.js"       # 24 tests: state model, mapping, SSE parser, delayed timeline
```

## 1. Score pipeline with mock data (no internet)

```
node apps/score-service/bin/score-service.js --source mock --delay 2 --port 8080
```

| Check             | How                                                  | Pass when                                                                                        |
|-------------------|------------------------------------------------------|--------------------------------------------------------------------------------------------------|
| State model       | `curl :8080/api/state`                               | sets/setsWon/serving correct as mock match progresses                                            |
| Overlay renders   | browser `http://<pi>:8080/overlay?preview=1&delay=2` | scoreboard updates, serve dot moves, LIVE badge blinks, set ends roll over, match ends at 3 sets |
| Score delay       | two browsers: `?delay=0` and `?delay=8`              | delayed one shows the older score for ~8 s                                                       |
| Manual scoring    | phone on LAN → `:8080/manual`                        | +1 buttons, undo, serving, new set all reflect in state                                          |
| Manual switch     | tap +1 while mock feed runs                          | `mode` shows `manual` (manual overrides feed), no crash                                          |
| drawtext fallback | watch `/run/aspasia/score.txt`                       | file rewritten on each score change                                                              |

## 2. Replay of captured events (no internet)

Capture from a real match (or reuse `apps/score-service/lib/mapping/fixtures.json` samples):

```
node apps/score-service/bin/capture.js --match-url '<metadata-url>' --out capture.jsonl
node apps/score-service/bin/score-service.js --source replay:capture.jsonl --speed 2
# or drive a RUNNING service:
node apps/score-service/bin/replay.js --file capture.jsonl --speed 2 --target http://127.0.0.1:8080/api/inject
```

| Check                                    | Pass when                                                                                              |
|------------------------------------------|--------------------------------------------------------------------------------------------------------|
| Replay at speed 1 reproduces real timing | overlay updates spaced as in capture                                                                   |
| Unmapped event logged, never crashes     | inject garbage: `curl -X POST :8080/api/inject -d '{"raw":"garbage"}'` → `{ok:false}`, service healthy |
| Schema drop-in                           | replace fixtures + mapping module → same tests pass without touching any other file                    |

## 3. Video pipeline with a fake camera (no camera needed)

```
node apps/score-service/bin/score-service.js --source mock &
./deploy/scripts/dry-run.sh file    # 30 s lavfi testsrc encode → local mp4
./deploy/scripts/dry-run.sh local   # encoder → MediaMTX; view with ffplay rtmp://127.0.0.1:8000/aspasia
```

| Check         | Pass when                                                                                   |
|---------------|---------------------------------------------------------------------------------------------|
| Composite     | overlay scoreboard visible over test pattern                                                |
| A/V sync      | clap test / known offset ≤ 200 ms                                                           |
| Single encode | `ps` shows ONE encoding ffmpeg; pushers are `-c copy`                                       |
| CPU           | on the Pi: libx264 `veryfast` @4500k ≤ ~65 % of one core per profile target; v4l2m2m ≪ that |

## 3b. Home testing on a Fedora VM (recommended pre-Pi rehearsal)

A Linux VM exercises the exact same pipeline as the Pi (`v4l2` capture, ALSA audio, Chromium, systemd).

**Setup (once):**

```bash
# ffmpeg lives in RPM Fusion on Fedora, not in the base repo:
sudo dnf install -y https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-$(rpm -E %fedora).noarch.rpm
sudo dnf install -y ffmpeg nodejs chromium v4l-utils alsa-utils git

# MediaMTX (single MIT binary)
mkdir -p ~/mediamtx && curl -fsSL \
  https://github.com/bluenviron/mediamtx/releases/latest/download/mediamtx_latest_linux_amd64.tar.gz \
  | tar -xz -C ~/mediamtx

cd aspasia-match-stream
node --test "tests/*.test.js"        # 24 tests must pass
```

**Run a full rehearsal** (three terminals):

```bash
# 1. Score feed — mock now, or your real match URL:
node apps/score-service/bin/score-service.js \
  --config config/config.home-test.json --source mock --delay 0

# 2. Relay:
~/mediamtx/mediamtx deploy/mediamtx.yml

# 3. The whole video chain (spawns Chromium renderer + encoder itself):
node apps/stream/bin/stream-supervisor.js --config config/config.home-test.json
```

**Verify:**

| What                  | How                                                                                    | Pass when                                                         |
|-----------------------|----------------------------------------------------------------------------------------|-------------------------------------------------------------------|
| Overlay alone         | browser → `http://<vm-ip>:8080/overlay?preview=1&delay=0`                              | scoreboard follows the mock match                                 |
| Live picture          | `ffplay rtmp://127.0.0.1:8000/aspasia`                                                 | camera + scoreboard composited, 720p30                            |
| A/V sync              | clap in front of the camera                                                            | clap visible and audible within ~200 ms                           |
| Manual scoring        | phone → `http://<vm-ip>:8080/manual` (VM needs **bridged** networking to be reachable) | taps appear on the overlay after the configured delay             |
| CPU headroom          | `http://<vm-ip>:8080/status` → encoder `speed`                                         | speed ≈ 1.0×; raise `stream.startProfile` to `high` if CPU < 70 % |
| Renderer resilience   | `pkill chromium`                                                                       | supervisor restarts renderer + encoder automatically              |
| Destination isolation | enable a fake Twitch entry pointing at a dead host                                     | encoder/YouTube unaffected; Twitch shows `reconnect → shed`       |

**Camera notes for the VM:**

- Pass the webcam through in virt-manager: *Add Hardware → USB Host Device* (needs the camera as a USB device — built-in
  laptop cameras are internal USB, this works). Verify with `ls /dev/video*` and
  `v4l2-ctl --list-formats-ext -d /dev/video0`.
- Keep `format: "mjpeg"` in the config — raw YUYV over USB redirects is bandwidth-hungry.
- Audio device: `arecord -l` → put e.g. `hw:2,0` in `audio.device`. Fedora's PipeWire coexists with a direct `hw:`
  capture; if the device is busy, set `audio.enabled: false` first and add audio later.
- 50 Hz flicker applies at home too if your lights are dimmable LED:
  `v4l2-ctl -d /dev/video0 --set-ctrl=power_line_frequency=1`.
- No camera at all? Set `input: {"mode":"lavfi-test"}` in the config — everything else stays identical.

**Limitations vs the real venue:** VM CPU is not Pi CPU (expect better numbers), network is localhost/bridged (not venue
Wi-Fi), and there is no real ingest push. It validates capture, compositing, sync, adaptation logic and the manual
workflow — exactly what you want before match day.

## 4. Network-drop behaviour (real ingest, controlled)

Use a laptop hotspot as the venue link; kill hotspot for 30 s mid-stream.

| Scenario                                                            | Expected                                                                                                                                                   |
|---------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Wi-Fi drops 30 s, both destinations                                 | encoder keeps running; pushers retry with backoff; encoder restarts only if congestion triggers step-down; both destinations recover without manual action |
| One destination fails (block Twitch IPs in firewall, leave YouTube) | YouTube continues; Twitch goes `reconnect → shed` after ~6 attempts; status page shows it; auto re-add after cooldown                                      |
| Link too slow for dual streaming                                    | supervisor observes sustained `speed<0.9`/drops → steps down profile(s); if still congested, Twitch is shed and YouTube continues at the lower profile     |
| Recovering link                                                     | 5 min stable → profile steps up with hysteresis                                                                                                            |

## 5. Feed failure / 404 fallback

| Scenario                   | Expected                                                                                                                                 |
|----------------------------|------------------------------------------------------------------------------------------------------------------------------------------|
| `/live` 404 (no livescore) | service logs "manual scoring mode"; overlay keeps teams/venue; volunteer scores manually; ONE re-probe per set start (`liveRetryPerSet`) |
| Feed stalls (hold traffic) | stall timer (90 s) fires → reconnect → fresh probe re-fetches state                                                                      |
| 429 from Nevobo            | client cools down ≥ Retry-After; no burst; journal shows "429 received: cooling down"                                                    |
| Feed drop mid-match        | last score stays on screen + "score delayed" badge; video unaffected                                                                     |

## 6. Camera unplug / appliance resilience

| Scenario                    | Expected                                                                                                       |
|-----------------------------|----------------------------------------------------------------------------------------------------------------|
| Unplug USB cam              | encoder exits → auto-restart loop; watchdog flags missing `/dev/video*`; replug → stream resumes automatically |
| `kill -9` score-service     | systemd restarts in 3 s; overlay reconnects (EventSource); video unaffected                                    |
| `kill -9` stream supervisor | systemd restarts; encoder + pushers relaunched                                                                 |
| Pull power                  | reboot → all units auto-start; watchdog validates; streaming resumes                                           |

## 7. Pre-match dry run at the venue

`deploy/scripts/dry-run.sh local` (pure local) then optionally `ingest` 15 min before the match — see runbook.
