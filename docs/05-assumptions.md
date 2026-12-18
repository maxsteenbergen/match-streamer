# Assumptions & open questions

## Assumptions (explicit — information I did not have)

1. **API payload = documented schema.** The SSE `data` payload is assumed to be the `CompetitieLivescore` resource
   exactly as documented in the official OpenAPI spec (`wedstrijdinstantie`, `stand`, `sets`, `updatedAt`). The spec's
   example is internally consistent (sets sum → stand). **Progress: verified against the live API on 2026-11-12 for a
   real match** (regio-west/…/GH/1/1): metadata, pouleindeling team names, sporthal and the pre-match `/live` 404 all
   behaved as designed. A mid-match capture of SSE events is still pending (capture tool ready).
2. **Topic parameter.** The docs snippet uses `?match=<uri>` (Mercure 1.0 uses `topic`); I implement `match` with a
   config override (`mercureTopicParam`) in case the hub expects `topic`.
3. **Team order semantics.** `sets`/`stand` array index 0/1 are assumed to match the order of the two teams in the
   metadata `teams` array (A/B). No home/away concept is assumed anywhere in the UI.
4. **Metadata update frequency.** Metadata (teams/venue/status) is fetched once at start + one refresh per hour max;
   live changes come only via the feed. If Nevobo publishes roster/timeout info mid-match via other topics, the mapping
   module can be extended.
5. **No logos in the API** (checked `Competitie.Team`, `Vereniging` schemas — names only). Club logos must be dropped
   into `/opt/aspasia/web/assets/` and keyed by club name; the overlay falls back to plain text.
6. **Streaming rights.** You have the organisation's and venue's permission to stream. The club should have this in
   writing (email suffices) — platforms may ask for it, and both YouTube/Twitch allow sports content only with rights to
   it.
7. **Venue upload speed unknown.** The adaptive system assumes nothing and measures from the stream itself. Initial
   profile defaults to `high` (4500); if the first dry run shows step-downs, set `startProfile` accordingly.
8. **CPU budget.** Pi 4-class 4 cores: libx264 veryfast at 720p30 ≈ 0.6–1.0 core, composite ≈ 0.2, Chromium renderer ≈
   0.05–0.3 (only when repainting), MediaMTX + pushers ≈ 0.1. Fits with headroom; Pi 5 has **no hardware H.264 encoder
   ** (verified limitation) → software x264 or VAAPI on x86. Numbers must be confirmed on the real device (test plan
   §3).
9. **Audio source.** Webcam mic is the default; venue PA feed (line-in) is better and supported — set `audio.device` to
   the ALSA device of a USB interface.
10. **Single venue, single device.** No fleet features; config is per-device; match URL is edited per match day (web UI
    shows a read-only view; editing = SSH or replace config + restart — kept simple on purpose).

## Open questions

1. **Real live-event sample.** Please run
   `node apps/score-service/bin/capture.js --match-url '<url>' --out capture.jsonl` during one real match and share the
   file — this closes assumption 1 and exercises the whole replay path.
2. **Mercure hub specifics**: does the hub require the topic URI exactly as the `/live` URL (docs snippet) or the
   metadata URL? Does it support `Last-Event-ID` resume (implemented, but unverifiable without access)? Any auth
   required for the hub?
3. **Nevobo rate limit values** are not published numerically. Current design: metadata 1×/h, teams+venue 3 requests
   once, /live probe on connect + once per set + on reconnect + **one catch-up probe per hub event (≥ 20 s apart,
   measured necessity: the hub lags the /live file by one revision)**, SSE otherwise. If Nevobo grants a higher limit
   for the registered User-Agent, we could refresh metadata more often — contact `webmaster@nevobo.nl` (documented
   contact).
4. **Platform choice final confirmation**: Twitch help portal could not be machine-fetched in this session; verify the
   max bitrate (≈6000 kbps) and VOD retention rules at `help.twitch.tv/s/article/broadcasting-guidelines` and the VOD
   article before locking the `max-quality` profile for dual streaming. YouTube numbers are verified (720p30 H.264: min
   3 / rec 8 Mbps; keyframe 2 s; AAC 128 kbps 44.1 kHz stereo).
5. **Gym music**: does the venue play licensed music during matches (Buma/Stemra)? This determines YouTube-VOD claim
   risk and whether the audio chain should include a music-mute strategy (e.g. duck PA input during breaks).
6. **GDPR practice**: confirm with the venue's privacy officer the signage wording ("deze wedstrijd wordt live
   uitgezonden en opgenomen") and VOD retention period (proposed: delete platform VODs after 30 days; nothing stored on
   the device beyond captures used for debugging).
7. **Delay budget**: what is the acceptable "watcher-to-stream" latency? Score delay (15 s default) should roughly match
   end-to-end video latency (~15–30 s on YouTube normal latency, less on Twitch). Tune `scoreDelaySec` per platform at
   the first real match.
8. **Does the club want a local recording** (MediaMTX record feature, one file per set, for highlights/dispute checks)?
   It is one YAML line (`record: yes` on the path) at the cost of SD/storage wear — off by default.
