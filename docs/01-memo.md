# Recommendation memo — volleyball match streaming appliance

Project: **aspasia-match-stream** · Date: 2026-11-12 · Status: proposal v1

## 1. Summary of decisions

| Decision     | Choice                                                                                                                                                                                                                                             |
|--------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Pipeline     | **Hybrid (d-lite): single-pass FFmpeg encode + HTML/CSS overlay rendered off-screen by headless Chromium, frames piped into the overlay filter.** Pure-FFmpeg `drawtext` variant kept as an "ultra-low-CPU" fallback profile.                      |
| Distribution | **Option B — dual streaming with a single encode**, using an on-device **MediaMTX** local relay + per-destination `ffmpeg -c copy` pushers. **Not** datarhei Restreamer (see §4).                                                                  |
| Platforms    | **YouTube primary, Twitch secondary.** If the venue link cannot sustain both, the system **auto-sheds Twitch** (configurable shed order) and continues on YouTube. If upload is known to be < ~8 Mbps, configure Option A (YouTube only) up front. |
| Bitrate      | **4,500 kbps video CBR + 128 kbps AAC audio, 2 s keyframe interval** — fits Twitch (max ≈ 6,000) and YouTube (recommended 3–8 Mbps for 720p30 H.264).                                                                                              |
| Management   | Venue-LAN only (SSH + local web UI). Offline-first. Third-party tunnel VPNs are **not part of the system** (see §6).                                                                                                                               |

Everything runs on the Pi. The only external endpoints are `api.nevobo.nl`, the Mercure hub, and the Twitch/YouTube
ingests.

## 2. Pipeline comparison

CPU figures are relative, for 720p30 on a 4-core Pi 4-class CPU with software x264; hardware encoders (v4l2m2m/VAAPI)
reduce the encode share but not the compositor share.

| Criterion                                  | (a) OBS Studio                                                                                    | (b) FFmpeg alone (drawtext / PNG swap)                  | (c) GStreamer                                                                       | (d) Hybrid: headless Chromium → FFmpeg                                                                                                  |
|--------------------------------------------|---------------------------------------------------------------------------------------------------|---------------------------------------------------------|-------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------|
| CPU load                                   | **High**: full compositor + CEF browser source runs continuously; historically problematic on ARM | **Lowest**: one encode process; drawtext costs ~nothing | Low–medium                                                                          | **Low–medium**: encode (dominant) + a renderer that only repaints on change (Chromium screencast sends a frame only when pixels change) |
| Design flexibility                         | Excellent (browser source = HTML/CSS)                                                             | **Poor** (drawtext / fixed PNG)                         | Mediocre (cairo/rsvg/pango; no CSS)                                                 | **Excellent**: real HTML/CSS, iterate like a website                                                                                    |
| Stability, unattended                      | Medium: GUI stack, scene state, crashes take the video down                                       | High: one process, one job                              | Medium–high: correct pipeline is stable, but authoring errors are runtime surprises | **High**: two small, supervised processes. If the renderer dies, video continues with frozen overlay; watchdog restarts it              |
| Distribution fit (per-destination control) | Native multi-output, but whole app restarts on encoder change                                     | `tee` muxer in-process; no independent reconnect        | `tee`/inter-videos; same limitation                                                 | Same single encode; relay or `tee` both work                                                                                            |
| Added latency                              | ~2–4 s                                                                                            | Lowest (~<1 s)                                          | Low                                                                                 | +0.2–1 s (renderer pipe at 5 fps)                                                                                                       |
| Ops complexity                             | Low to set up, high to automate headlessly                                                        | Low                                                     | **High** (hand-written pipelines, poor docs for compositing)                        | Medium: one small renderer + an FFmpeg argument builder                                                                                 |

**Why (d):** the score overlay is a design artifact the club will keep tweaking — that argues for HTML/CSS. Chromium is
*already* in the dependency set of any browser-source approach; OBS simply wraps it in a much heavier application. The
hybrid keeps the encode in one plain FFmpeg process ("encode once" is a hard requirement) and isolates all fragile
logic (live feed, scoring, rendering) in processes whose failure can never interrupt the video. The screencast model
means the renderer does ~zero work while the scoreboard is static (the common case between points), which is why it
stays viable on a Pi.

**Fallback (b) profile `ultra-low-cpu`:** FFmpeg `drawtext` with `reload=1` re-reading a score text file the score
service rewrites on every state change. No Chromium at all; text-only scoreboard. Ships in
`apps/stream/lib/profiles.js`.

**GStreamer** and **OBS** remain possible escape hatches but are not recommended for this use case (see table).

## 3. Capture/compositing chain (chosen)

```
USB cam ─┐
USB mic ─┤        ┌─ overlay PNG frames (Chromium screencast, 5 fps, alpha)
         ▼        ▼
       ffmpeg ─ overlay filter ─ x264/aac encode ─ flv ─▶ MediaMTX (local, MIT)
                                                              │
                                            ┌─────────────────┴──────────────────┐
                                      ffmpeg -c copy                        ffmpeg -c copy
                                            ▼                                     ▼
                                     YouTube RTMPS                            Twitch RTMPS
```

Exactly one decode, one composite, one encode. The two pushers are pure remuxes (`-c copy`, < 1 % CPU each) and
reconnect **independently** — a Twitch hiccup never touches the YouTube output, and neither touches the encoder.

## 4. Distribution evaluation

### A. Single platform

Factors verified against current official documentation where possible:

| Factor                              | YouTube Live                                                                             | Twitch                                                                                                                                                       |
|-------------------------------------|------------------------------------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Ingest                              | RTMPS, `rtmps://a.rtmps.youtube.com/live2/<key>`                                         | RTMPS, `rtmps://ingest.global-contribute.live-video.net/app/<key>` (list at `ingest.twitch.tv/ingests/`, verified 2026-11-12)                                |
| Bitrate @720p30 H.264               | **min 3 / recommended 8 Mbps** (official help page, verified)                            | documented guideline max ≈ 6,000 kbps; ⚠ verify at `help.twitch.tv/s/article/broadcasting-guidelines` (help portal is JS-only, could not be machine-fetched) |
| Keyframe interval                   | 2 s recommended, ≤ 4 s (official)                                                        | 2 s (same caveat)                                                                                                                                            |
| Audio                               | AAC 128 kbps stereo, 44.1 kHz (official)                                                 | AAC ≤ 128–160 kbps stereo, 44.1/48 kHz                                                                                                                       |
| VOD / archive                       | Automatic, indefinite, DVR scrub during live, auto transcode ladder                      | **VODs only for Affiliates/Partners** (14–60 day retention); a club without Affiliate status gets **no archive at all** ⚠ verify current values              |
| Discoverability for a club audience | Search, channel, embed on club site, chapters                                            | Platform is gaming-centric; volleyball content is off-genre                                                                                                  |
| Sports content rules                | Allowed with rights to the content — you have the organisation's permission; document it | Allowed with rights; same                                                                                                                                    |
| Copyright exposure (gym music)      | Live Content-ID can **claim/mute segments, incl. the VOD**                               | DMCA strikes are clip/VOD-enforcement-driven; live audio enforcement is rare but real                                                                        |
| Latency                             | Normal ~15–30 s; low-latency optional                                                    | Low (~5–10 s)                                                                                                                                                |

**If A:** choose **YouTube**. Archive + discoverability + no affiliate requirement outweigh Twitch's chat culture for a
club sports product; the music-copyright exposure is manageable (see risk register: audio chain, VOD review).

### B. Dual from the Pi, single encode

Upload per stream (video CBR + 128 kbps audio + ~5 % TCP/TLS overhead):

| Profile            | Video      | Per stream on wire | Single (A) total | Dual (B) total | Venue upload needed (×1.35 headroom) |
|--------------------|------------|--------------------|------------------|----------------|--------------------------------------|
| emergency          | 1,500 kbps | ≈ 1.7 Mbps         | ≈ 1.7 Mbps       | ≈ 3.4 Mbps     | A 2.3 / B 4.6 Mbps                   |
| low                | 2,500 kbps | ≈ 2.7 Mbps         | ≈ 2.7 Mbps       | ≈ 5.5 Mbps     | A 3.7 / B 7.4 Mbps                   |
| **balanced**       | 3,500 kbps | ≈ 3.8 Mbps         | ≈ 3.8 Mbps       | ≈ 7.6 Mbps     | A 5.2 / B **10.3 Mbps**              |
| **high (default)** | 4,500 kbps | ≈ 4.9 Mbps         | ≈ 4.9 Mbps       | ≈ 9.8 Mbps     | A 6.6 / B **13.3 Mbps**              |
| max-quality        | 6,000 kbps | ≈ 6.4 Mbps         | ≈ 6.4 Mbps       | ≈ 12.8 Mbps    | A 8.7 / B 17.3 Mbps                  |

Decision rule implemented in the supervisor: start at the configured profile; **if measured link health says both
destinations cannot be sustained, shed Twitch and continue at a lower profile on YouTube**; step back up with
hysteresis (§ links: `apps/stream/bin/stream-supervisor.js`). If venue upload is known < 8 Mbps, configure
`output.mode: "single"`.

### Relay choice: MediaMTX vs Restreamer vs bare `tee`

|                                          | FFmpeg `tee` muxer                                                                                  | **MediaMTX** (chosen)                                                                      | datarhei Restreamer                                                                                     |
|------------------------------------------|-----------------------------------------------------------------------------------------------------|--------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------|
| Licence                                  | LGPL/GPL (part of FFmpeg)                                                                           | **MIT** (verified)                                                                         | Apache-2.0                                                                                              |
| Form                                     | In-process muxer                                                                                    | Single Go binary (~20 MB), zero deps, ARM64                                                | Docker image + web UI                                                                                   |
| Per-destination reconnect                | **No** — a failed slave is dropped (`onfail=ignore`), recovery requires restarting the whole encode | **Yes** — pushers are separate processes                                                   | Yes                                                                                                     |
| Isolates encoder from upstream flakiness | No — a slow ingest back-pressures the encoder                                                       | **Yes** — encoder pushes to localhost only                                                 | Yes                                                                                                     |
| RAM/CPU on Pi 4                          | 0 extra                                                                                             | ≈ 25–40 MB RAM, ≈ 1–3 % CPU                                                                | **300 MB+ RAM** (Docker + Node process), meaningful CPU; needs Docker daemon (memory + maintenance)     |
| Worth it?                                | OK for single-destination only                                                                      | **Yes for dual**: tiny, licence-clean, gives the failure isolation the requirements demand | **No** — violates the "lightweight" constraint on ARM; convenience does not justify Docker on a Pi here |

**Chosen: MediaMTX relay.** A `tee`-muxer variant was removed (2026-12-17): nothing configured it and the relay
architecture supersedes it.

## 5. Overlay architecture (summary)

Mercure subscriber / manual scoring / mock → **normalised MatchState** (one model, § data model in
`docs/02-architecture.md`) → HTTP+SSE on localhost → (a) Chromium overlay renderer → FFmpeg pipe, (b) browser preview
for the volunteer, (c) `drawtext` file for the ultra-low-CPU profile. Schema mapping is isolated in
`apps/score-service/lib/mapping/nevobo.js`; the live payload schema is **documented in the official OpenAPI spec** (
`CompetitieLivescore`: `wedstrijdinstantie`, `stand` [sets won], `sets` [per-set scores, last = in-progress],
`updatedAt`) — captured against that, still fully swappable.

## 6. Remote management stance

Default: **venue LAN only** — SSH + the local web UI on port 8080. Works with zero inbound internet. Anything like
Tailscale/Headscale/cloud tunnels is an **OPTIONAL extra that violates the "no other dependencies" rule**: the system
must be and is fully operable without it (documented in `docs/04-venue-runbook.md` § remote access). No such component
ships in the reference implementation.

## 7. Licence table

| Component                               | Role                        | Licence                                                                                                                         | Notes / implications                                                                                                                                                                     |
|-----------------------------------------|-----------------------------|---------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Raspberry Pi OS / Debian                | OS                          | Mixed (kernel GPL-2.0, userland BSD/MIT/GPL…)                                                                                   | Distro binaries, unmodified                                                                                                                                                              |
| FFmpeg (Debian package)                 | capture, composite, encode  | **LGPL-2.1-or-later core; Debian ships it with GPL components enabled (libx264 etc.) → distributed binary is GPL-2.0-or-later** | Running an unmodified distro binary imposes no obligations. Do **not** redistribute a custom FFmpeg build without complying with GPL for it                                              |
| x264 (inside Debian FFmpeg)             | video encoder               | **GPL-2.0-or-later**                                                                                                            | Same implication: fine to use, not fine to embed in a proprietary product. If a pure-LGPL pipeline were ever required, swap x264 foropenh264-enc or a hardware encoder — not needed here |
| h264_v4l2m2m / VAAPI encoders           | optional HW encode          | part of FFmpeg/kernel                                                                                                           | No extra licence burden                                                                                                                                                                  |
| Node.js                                 | score service, supervisor   | MIT                                                                                                                             |                                                                                                                                                                                          |
| Chromium (Debian package)               | off-screen overlay renderer | **BSD-3-Clause** (+ bundled third-party; codecs irrelevant — we only render HTML and take screencasts)                          |                                                                                                                                                                                          |
| MediaMTX                                | local RTMP relay            | **MIT** (verified from source `LICENSE`, 2026-11-12)                                                                            |                                                                                                                                                                                          |
| `ws` (npm)                              | CDP client in renderer      | MIT                                                                                                                             | Only npm dependency in the whole project                                                                                                                                                 |
| RNNoise (`arnndn` filter) + model files | audio denoise               | filter: part of FFmpeg (LGPL side); `gregorias/rnnoise-models`: MIT                                                             | Model download in provisioner; `afftdn` (LGPL, no model) is the default so nothing must be downloaded                                                                                    |
| datarhei Restreamer                     | evaluated, **not shipped**  | Apache-2.0                                                                                                                      | Rejected on ARM footprint                                                                                                                                                                |
| Nevobo API                              | external data               | N/A (usage policy documented by Nevobo)                                                                                         | HTTPS, UA string, rate-limit rules implemented                                                                                                                                           |
| This repository                         | MIT                         | —                                                                                                                               |                                                                                                                                                                                          |

## 8. Key risks carried forward

50 Hz light flicker (v4l2 `power_line_frequency=1`), long-lived SSE through venue proxies (stall detection + reconnect),
no-NTP operation (local clock only; nothing in the design depends on absolute time), SD-card wear (read-only root, logs
to journald-volatile), power loss (systemd + watchdog auto-recovery), gym music copyright (audio processing + no music
assumption + VOD review), GDPR (filming people in NL: post a notice, no facial-recognition, no face blurring of general
crowd required for ambience filming — verify with the venue's privacy officer; see assumptions doc).
