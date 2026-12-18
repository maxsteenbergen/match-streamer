# Recording plan (parked — implement when wanted)

Status: **not implemented**; decided factors and steps below so future-us
doesn't re-derive it. Performance feasibility was verified 2026-12-17
(see § Measured basis).

## Goal

Record the streamed program locally to a USB 3 SSD for later review
(highlights, incident review, proof-of-play). NOT a VOD service; the
platforms remain the distribution.

## Recommended approach: MediaMTX-native recording

MediaMTX (already running, already receives the stream) records the relay
path natively — zero new processes, zero code:

```yaml
# /etc/aspasia/mediamtx.yml
paths:
  aspasia:
    source: publisher
    record: yes
    recordPath: /media/ssd/aspasia/recordings/%path/%Y-%m-%d_%H-%M-%S
    recordFormat: fmp4        # fragmented MP4: playable after power loss
    recordPartDuration: 10s   # segments flush to disk continuously
    recordMaxPartSize: 50M
```

- **fmp4, not mp4**: a plain MP4 dies unplayable if the box loses power
  mid-match (no finalization). Fragmented MP4 stays playable. (MKV is the
  alternative; fmp4 plays everywhere and needs no remux.)
- **SSD mount**: `/media/ssd`, added to the unit's `ReadWritePaths` if
  systemd-run — mediamtx.service needs `ReadWritePaths=/media/ssd` added
  (it currently only has ProtectSystem=strict without it).
- Pre-requisite: SSD formatted (ext4), mounted via `/etc/fstab`
  (or a systemd mount unit), and owned by the `aspasia` user.

## Measured basis (why this is safe)

Simulated match, 124 min continuous, 2026-12-17, Pi 5 @ `high` (4500k):

- total load avg 2.24 of 4 cores (56%), peak 3.53
- SoC 45.5–58.2 °C, throttled `0x0` in every sample
- encoder speed avg 1.006 (min 0.97), zero dropped/dup frames steady-state
- recording is a REMUX (`-c copy`-class work): estimated +2–5% CPU,
  ~560 KB/s disk write — both noise against the headroom

Conclusion: recording fits comfortably. The binding constraint is
THERMAL (heat soak over hours), not CPU; monitor on first real use.

## Storage sizing

- 4.5 Mbps ≈ **2 GB/hour**; a match day (3–4 matches) ≈ 6–8 GB.
- Any 128 GB+ SSD holds weeks. Decide retention: e.g. keep 14 days
  (`find /media/ssd/aspasia/recordings -type f -mtime +14 -delete`
  from a daily systemd timer) — see GDPR note.

## GDPR / retention (the recording changes the privacy picture)

`docs/01-memo.md` currently says "no local VOD by default". Adding
recording makes these real:

- retention policy + automatic deletion timer (above), documented at the
  venue (signage already covers "live stream with registration")
- VOD claim procedure unchanged (platforms have their own)

## Verification plan (one rehearsal)

1. Start the stack (any source — mock is fine), confirm recording files
   appear and grow on the SSD.
2. Pull the power mid-recording; reboot; confirm the fmp4 file plays to
   the point of the cut.
3. Re-run the 20-min performance sampler with recording on: confirm
   load/temp/speed unchanged within noise (numbers above are the baseline).
4. Confirm the overlay/stream is unaffected (it is — recording is
   downstream of the encode).

## Alternatives considered (and why not)

- **Supervisor-side `ffmpeg -c copy` writer**: more control (per-match
  naming via the selected match code), but one more process to babysit
  and it re-implements what MediaMTX already does. Revisit only if
  per-match naming or start/stop-on-selection is actually wanted.
- **Recording at the encoder (second output)**: adds work to the ONE
  encode process — rejected; the single-encode design is sacred.
- **Cloud upload of recordings**: violates the project's no-cloud rule;
  out of scope.

## When implementing, also

- Add `recordPath` disk-usage guard: refuse recording when the SSD is
  > 90% full (a full disk must never take the STREAM down — it can't, but
  verify: MediaMTX write failure must not crash the relay; test it).
- Update `docs/06-configuration.md` (mediamtx.yml is currently documented
  as localhost-relay-only).
- Add a status line to `/status` (recording on/off, disk free) — the
  watcher at the venue should see it.
- Update the GDPR row in `docs/01-memo.md` and the SD-wear section in the
  runbook (recordings go to the SSD, not the SD card — the SD wear rule
  is untouched).
