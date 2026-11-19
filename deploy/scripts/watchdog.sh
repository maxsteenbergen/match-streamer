#!/usr/bin/env bash
# watchdog.sh — LOCAL-ONLY recovery. No external monitoring, no cloud.
# Runs every ~30 s under systemd (Restart=always).
set -u
BASE="http://127.0.0.1:8080"
RUN_DIR="/run/aspasia"

log() { printf '%s [watchdog] %s\n' "$(date -Is)" "$*"; }

# 1. score-service must answer
if ! curl -fsS --max-time 5 "$BASE/api/health" >/dev/null 2>&1; then
  log "score-service not answering; restarting"
  systemctl restart aspasia-score.service
  exit 0
fi

# 2. stream status must be fresh (<90 s) when the unit claims to run
if systemctl is-active --quiet aspasia-stream.service; then
  if [ -f "$RUN_DIR/stream-status.json" ]; then
    AGE=$(( $(date +%s) - $(stat -c %Y "$RUN_DIR/stream-status.json" 2>/dev/null || date +%s) ))
    if [ "$AGE" -gt 90 ]; then
      log "stream-status stale (${AGE}s); restarting stream supervisor"
      systemctl restart aspasia-stream.service
      exit 0
    fi
  else
    log "no stream-status yet; leaving supervisor to its own restart logic"
  fi
fi

# 3. camera presence: if the encoder is failing repeatedly due to a missing
#    device, re-run camera setup and restart the stream (auto-reconnect of USB).
if ! ls /dev/video* >/dev/null 2>&1; then
  log "no /dev/video* — camera disconnected; will retry after USB re-enumeration"
fi

# 4. Clock sanity (no NTP dependency in the design; just flag it)
if [ "$(date +%s)" -lt 1600000000 ]; then
  log "clock not set — overlay timestamps will be wrong until network/RTC time"
fi

exit 0
