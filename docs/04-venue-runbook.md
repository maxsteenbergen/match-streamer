# Venue runbook — match day from unboxing to stream

## One-time setup (at home, before the season)

1. Flash Raspberry Pi OS Lite (64-bit), boot with display + keyboard once.
2. `sudo ./deploy/provision.sh` — installs ffmpeg, node, chromium, MediaMTX, systemd units.
3. Edit `/etc/aspasia/config.json`:
    - `app.contact` — YOUR contact address (this identifies your traffic to Nevobo). Set to `data@gvv-aspasia.nl`.
    - `match.metadataUrl` — the match URL (or set `components`); usually left null — the admin page selects matches.
    - `overlay.scoreDelaySec` — set ≈ measured viewer latency + 2 s (6 s in the 2026-12 home test; Twitch measured ~4
      s). Keep in sync with `overlayRenderer.url ?delay=`.
    - `output.mode` — `relay` (default: encoder → MediaMTX → pushers), or `single` when upload < 8 Mbps.
    - `encoder.type` — `libx264` (Pi 4/Pi 5, safe), `h264_v4l2m2m` (Pi 4 only), `h264_vaapi` (x86).

   Every knob is documented in `docs/06-configuration.md`.
4. Stream keys — never in the config, never in logs:
   ```
   sudo chmod 600 /etc/aspasia/secrets.env
   echo 'STREAM_KEY_YOUTUBE=xxxx-xxxx-xxxx'   | sudo tee -a /etc/aspasia/secrets.env
   echo 'STREAM_KEY_TWITCH=live_xxxxxxxx'     | sudo tee -a /etc/aspasia/secrets.env
   echo 'ASPASIA_UI_PASSWORD=choose-a-password' | sudo tee -a /etc/aspasia/secrets.env
   ```
   The `ASPASIA_UI_PASSWORD` protects the scoring/admin pages and write
   endpoints with HTTP Basic auth (user `aspasia`) — anyone on venue Wi-Fi can
   reach port 8080, but cannot change the score without it. Reads (status
   page, overlay preview, SSE) stay open. Leave it unset only for a home test.
5. Reboot → the appliance boots straight into streaming (test with `--source mock` config first, keys not yet needed).

## Match day (15 min)

1. **Mount** the camera on a tripod behind/beside the court, facing the net, whole court in frame.
2. **Network**: join the venue Wi-Fi (or plug wired — always prefer wired). Verify `ping api.nevobo.nl` works.
    - **DNS pin**: the Pi resolves `api.nevobo.nl` via a fixed entry in `/etc/hosts` (and the cloud-init template
      `/etc/cloud/templates/hosts.debian.tmpl`, which regenerates `/etc/hosts` on boot) because filtered networks (KPN
      Secure Internet, verified on the home network 2026-12) return a wrong address for it. If `:8080/status` shows
      `programme unavailable: fetch failed` while other internet works, get the real IP from any working machine (
      `dig +short api.nevobo.nl A`) and update BOTH files — or ask the operator.
3. **Camera & audio check** (`deploy/scripts/camera-setup.sh` ran at boot):
    - Display a white shirt/paper under the gym lights. If you see pulsing bands → run
      `v4l2-ctl -d /dev/video0 --set-ctrl=power_line_frequency=1` and re-check.
    - Exposure: with `auto_exposure=1` (manual), tune `exposure_time_absolute` (≈157 ≈ 1/50 s; raise to 200–300 in a
      dark gym — motion blur is fine, flicker is worse).
    - Speak near the mic: check level and that the denoiser is not eating the whistle (`:8080/status`).
4. **Dry run**: `./deploy/scripts/dry-run.sh local` and watch on a phone:
   `http://<pi>:8080/overlay?preview=1&delay=<configured>`. Confirm scoreboard, venue name, delay feel.
5. **Data**: `http://<pi>:8080/status` must show `feed ok`. If it says `manual` (404 → no livescore): a volunteer opens
   `http://<pi>:8080/manual` on a phone and scores manually (big +1 buttons; undo exists). Manual taps reach the stream
   in ~delay + platform latency (≈ 10 s with the 2026-12 settings). Keep last known score on the overlay meanwhile.
6. **Go live**: on YouTube create the live event (title = teams, date), copy the key if not saved; do the same on Twitch
   if dual. The appliance starts pushing automatically (go-live defaults ON at boot), or use the admin page's **Ga
   live / Stop stream** toggle — it pauses/resumes the platform pushes without touching the overlay.
   `sudo systemctl restart aspasia-stream.service` forces a fresh push.
7. **During**: watch `:8080/status` (encoder speed ≈ 1.0×, dropped frames ≈ 0, destinations `pushing`). If Twitch shows
   `shed`, the link is too slow — that's the adaptive system working; YouTube continues.
8. **After**: click **Stop stream** on the admin page (pauses the platform pushes; overlay/renderer stay warm) — or
   `sudo systemctl stop aspasia-stream.service` for a full stop. Review the YouTube VOD for Content-ID music claims;
   trim/mute if needed.

### Operator quick reference (match day)

| I want to…                                        | Where                                                                  |
|---------------------------------------------------|------------------------------------------------------------------------|
| Pick / change the streamed match                  | `:8080/admin` → **kies** on a match                                    |
| Stream without a match (no scoreboard, logo only) | `:8080/admin` → **Geen wedstrijd**                                     |
| Start / stop pushing to platforms                 | `:8080/admin` → **Ga live / Stop stream**                              |
| Score by hand                                     | `:8080/manual` (+1 buttons, undo, serve, timeouts, new set, reset)     |
| Take the score away from the feed / give it back  | `/manual`: any tap takes over; **↻ Live feed overnemen** hands it back |
| Watch what the stream shows                       | `:8080/status` · overlay preview `:8080/overlay?preview=1&delay=0`     |

All operator actions need the Basic-auth login (user `aspasia` + `ASPASIA_UI_PASSWORD`). Watching (`/status`, overlay
preview, `/api/state`) is open.

## Remote access (respects the "no other dependencies" rule)

- **Default/primary**: venue LAN. SSH (`ssh aspasia@<pi>.local`) and the web UI on port 8080. If the venue gives the Pi
  an isolated guest network, ask for port 22/8080 to be reachable from the club rep's device.
- **Desktop vs headless**: the Pi boots to the desktop (graphical.target) with VNC always available — chosen for "it
  just works". An idle desktop costs only ~2–5% CPU since the static-overlay change, so the stream doesn't care. If you
  ever want maximum headroom at the venue:
  ```bash
  sudo systemctl set-default multi-user.target   # headless from the next boot on
  sudo systemctl isolate graphical.target        # open the DE on demand (VNC-ready)
  sudo systemctl isolate multi-user.target       # close it again
  ```
  The web UI never needs a desktop.
- If someone on the club board insists on controlling the box from outside the venue, the ONLY compliant options are *
  *venue-side**: (a) venue forwards TCP 8080/22 with a strong password + key-only SSH, or (b) the club's own router runs
  WireGuard (both endpoints club-owned).
- **OPTIONAL extra, flagged: Tailscale/Headscale/any tunnel service.** These violate the "no other dependencies" rule (
  third-party or self-hosted coordination). The system is deliberately NOT set up with them and is fully operable
  without them.

## Offline-first guarantee

The device runs an entire match with **zero inbound connectivity**: it only needs outbound HTTPS to `api.nevobo.nl` (
optional — manual scoring covers feed loss), the Mercure hub (same), and the platform ingests. The web UI, manual
scoring, overlay, encoding and local recording all work on an isolated LAN segment. If even outbound internet dies, the
overlay shows the last score; the volunteer scores manually; the stream resumes when connectivity returns.

## SD-card wear / read-only root (recommended hardening)

- Logs go to journald (volatile by default with `Storage=volatile` in `journald.conf`) — no constant SD writes.
- Optional: enable `raspi-config` overlayfs (read-only root) after the setup is final; the only writable dirs are
  `/run/aspasia` (tmpfs) and `/var/lib/aspasia` (captures; review and purge weekly).
- Power loss is safe: no config is written during a match; systemd restarts everything on boot.

## Troubleshooting quick table

| Symptom                                          | Check / fix                                                                                                                                                                                                      |
|--------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Overlay shows "Team A/Team B"                    | metadata fetch failed → check `journalctl -u aspasia-score`; verify match URL; teams load once per hour                                                                                                          |
| Score frozen, badge "score delayed"              | feed stalled → wait for auto-reconnect (90 s); check venue proxy/firewall blocks long-lived SSE (see assumptions doc)                                                                                            |
| Flicker bands in video                           | `power_line_frequency=1`, lock exposure (§3)                                                                                                                                                                     |
| Encoder speed < 0.9 in status                    | CPU saturated → profile steps down automatically; consider `h264_v4l2m2m` (Pi 4) or lower capture resolution                                                                                                     |
| 429 in journal                                   | you're hammering: check no second instance of score-service is running; the client cools down by itself                                                                                                          |
| Twitch shed repeatedly                           | venue upload < dual requirement → set `output.mode: "single"` or `startProfile: "balanced"`                                                                                                                      |
| Pushers can't connect / MediaMTX rejects publish | relay URL must be exactly `rtmp://127.0.0.1:8000/aspasia` — the last URL segment IS the MediaMTX path name; `…/aspasia/live` is a different (unconfigured) path (verified 2026-12-10, see `deploy/mediamtx.yml`) |

## YouTube-specific notes (verified on the Mac rig, 2026-11-14)

These cost an evening to learn — do not relearn them at the venue:

1. **YouTube ingest requires an audio track.** A stream with video only is
   accepted at the RTMP level (`NetStream.Publish.Start`) but the Stream-now
   broadcast never activates: dashboard shows "no incoming data" while the
   encoder looks perfectly healthy. The encoder therefore always emits a
   **silent AAC track**. Two ways to generate it — only one is correct:
    - ✅ `anullsrc` as a **filter_complex source** (generated on demand, in pts
      sync with video) — this is what `profiles.js` does.
    - ❌ `anullsrc` as a separate `-re`-paced lavfi **input**: the paced input
      throttles the demux pipeline against the overlay PNG pipe and collapses
      the filtergraph to ~2 unique fps — ffmpeg CFR-pads the rest, so the
      video looks frozen/choppy everywhere (dup_frames ≈ 29/s). This was the
      cause of a long "choppy video" hunt.
2. **Transport: stunnel sidecar.** ffmpeg's RTMPS handshake fails on the
   brew build (`certificate verify failed`), and plain RTMP to Google's
   `:1935` is unreliable on some networks (measured ~30% TCP retransmits;
   data drains but the ingest silently discards). `mac-stream.sh` starts
   stunnel (`config/stunnel-youtube.conf`, local `:19351` → RTMPS `:443`)
   before the supervisor; the YouTube ingest in config is
   `rtmp://127.0.0.1:19351/live2`. Twitch pushes directly (no tunnel needed).
3. **Restart cooldown.** After a stream session ends (test or crash), YouTube
   Stream-now needs **≥5 minutes** before it accepts a new push; starting
   sooner leaves the dashboard stuck on "Preparing stream". Plan restarts.
4. **Keys are read once, at supervisor start.** Rotating a stream key in
   `.env`/secrets requires a supervisor restart. Worse: YouTube's ingest
   accepts the TCP connection and the data for a *stale* key and discards it
   silently — encoder stats look perfect, dashboard says "no data". If the
   dashboard says no data and the encoder looks healthy, first check whether
   the key changed since the last start.
5. **Diagnosing "choppy":** `stream-status.json` now exposes `dupFrames`.
   Healthy = near-frozen after startup (~100). Climbing ~29/s means the
   filtergraph is collapsing to a couple of unique fps — look for a pacing
   input (the `-re` audio input bug above) before anything else.

## Debian-arm64 dry run / ingest specifics (verified on a UTM VM, 2026-12-10)

Provisioning a Debian arm64 VM as a Pi stand-in (`provision.sh` targets
Debian directly) catches deployment bugs before hardware exists — it did,
five times. Verified there, applies to the Pi:

1. **RTMPS works natively** on Debian's ffmpeg (GnuTLS build): both Twitch
   and YouTube accepted direct `rtmps://` pushes from the appliance
   pipeline — no stunnel needed. The stunnel sidecar stays a Mac/brew-only
   workaround (brew ffmpeg's TLS verify is broken).
2. **"Live but without data" = a wedged pusher.** If a platform shows the
   session as live while no data flows, the pusher froze mid-write — check
   for a hung ffmpeg (progress-stall watchdog kills it after 30 s since
   2026-12-10; it then reconnects). Two historically overlapping causes,
   both fixed: a progress-pipe fd mismatch (nobody read the pipe → ffmpeg
   wedged writing its own status) and a missing output write timeout
   (blocked forever sending to a half-closed ingest socket).
3. **Twitch ingest throttle.** After an abnormal session end plus rapid
   reconnect attempts, Twitch rejects subsequent handshakes from the same
   key/source for a while (immediate TLS/RTMP close, on all ingest
   servers). Remedy: stop pushing entirely for 15–30 min. Do not hammer.
4. **Restart cooldown caveat:** `restartCooldownSec` spaces *retries*, but
   a fresh supervisor start fires each destination's first attempt as soon
   as the encoder produces output — it does not honor the cooldown. After
   an abnormal session: stop the stream unit fully, wait out the cooldown,
   then start. (Persistent last-session tracking is planned.)
5. **systemd watchdog units need heartbeats.** `WatchdogSec=30` makes
   systemd SIGABRT the service every 30 s unless it sends `WATCHDOG=1`.
   The score service does this via `systemd-notify` (score-service.js);
   do NOT add WatchdogSec to other units without implementing a heartbeat.
6. **Status page:** `/api/stream-status` (added 2026-12-10) feeds the
   Stream card — encoder state, fps, dupFrames and per-destination
   state. If it shows "niet beschikbaar", the supervisor isn't running.

## Raspberry Pi 5 + CSI camera notes (verified live 2026-12-17, Camera Module 3 NoIR Wide)

The Pi rig uses the CSI camera (Camera Module 3 Wide / Zero cam OV5647 —
either works; pick per config), not a USB webcam:

1. **Input mode `rpicam`.** CSI sensors are raw-Bayer devices; ffmpeg cannot
   read them directly. The supervisor runs `rpicam-vid` as a co-process that
   does the ISP conversion and pipes raw YUV420 frames into the encoder
   (config: `input.mode: "rpicam"`, `width/height/fps`, optional `bin` and
   `extraArgs`). Capturing at **2304×1296** gives the FULL wide-FOV AND
   visibly sharper 720p after the downscale — verified A/B 2026-12-17 at
   ~zero cost (+2% CPU; the ISP barely notices). NOTE: the 1536×864 mode
   is a CENTER CROP of the sensor (narrower FOV — see the crop geometry in
   `rpicam-hello --list-cameras`), not a binned full-FOV mode. Switching
   cameras = config edit only (compare with the SAME scene, same output
   settings).
   **`extraArgs` MUST include `"--codec", "yuv420"`** on current rpicam-vid:
   without it, `rpicam-vid -o -` defaults to an ENCODED stream, stalls with
   `cannot allocate output context` and delivers zero bytes (verified Pi 5 /
   Debian 13). Verified full config: `"extraArgs": ["--codec", "yuv420",
   "--flicker-period", "10000us"]`.
2. **Camera process lifecycle.** `rpicam-vid` runs with `--timeout 0` until
   killed; if it dies the encoder is restarted with it (same pattern as the
   overlay renderer). The `aspasia` user needs the `video` and `render`
   groups (`provision.sh` sets this up).
3. **50 Hz gym flicker** cannot use the UVC `power_line_frequency` control.
   For the Camera Module 3: `"--flicker-period", "10000us"` (verified
   2026-12-17); alternatively lock the exposure to a multiple of 10 ms via
   `extraArgs`, e.g. `"--shutter", "10000", "--awb", "auto"` — tune in the
   actual venue.
4. **NoIR color cast.** Both cameras are IR-filter-free → washed-out/pink
   colors under visible light. libcamera AWB compensates most of it; if a
   venue still fights you, clip an IR-cut filter in front of the lens or add
   white-balance correction in the encoder chain.
5. **Frame-size stability rule (found via "Non-monotonic DTS" churn):** every
   frame on the overlay pipe must have the SAME dimensions. The renderer's
   startup frame is therefore full-size transparent (not 1×1), and the
   encoder pins `-video_size` for the overlay input — a mid-stream size
   change re-initializes the filtergraph and restarts the silent-audio
   branch from pts 0. Keep this invariant if touching either side.
