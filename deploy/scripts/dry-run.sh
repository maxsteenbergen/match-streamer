#!/usr/bin/env bash
# dry-run.sh — pre-match rehearsal WITHOUT any third-party service.
# Option 1 (fully local): record a local file + view via MediaMTX.
# Option 2 (real ingest): stream to the actual platform in "unlisted" mode.
#
# Usage: dry-run.sh local | ingest | file
# Assumes /etc/aspasia/config.json is set up and stream keys are in secrets.
set -euo pipefail
MODE="${1:-local}"
BASE="http://127.0.0.1:8080"
RUN_DIR="/run/aspasia"

case "$MODE" in
  local)
    echo "==> Start encoder to LOCAL sink only (MediaMTX, no platform push)"
    echo "    Watch it: ffplay rtmp://127.0.0.1:8000/aspasia/live  (from any LAN PC)"
    echo "    This validates capture, overlay, sync and sustainable bitrate."
    systemd-run --unit=aspasia-dryrun-local --collect \
      node /opt/aspasia/apps/stream/bin/stream-supervisor.js \
      --config /etc/aspasia/config.json --log-level info
    ;;
  ingest)
    echo "==> Dry run to REAL ingest: start platforms 15 min before the match,"
    echo "    verify health on http://<pi>:8080/ then start the actual unit."
    ;;
  file)
    echo "==> 30 s self-test recording (fake camera, mock score):"
    node /opt/aspasia/apps/score-service/bin/score-service.js \
      --source mock --delay 0 --run-dir "$RUN_DIR" &
    SCORE_PID=$!
    sleep 2
    ffmpeg -hide_banner -y -re -f lavfi -i "testsrc2=size=1280x720:rate=30" \
      -f lavfi -i "sine=frequency=440" \
      -t 30 \
      -c:v libx264 -preset veryfast -b:v 4500k -maxrate 4500k -bufsize 9000k -g 60 \
      -c:a aac -b:a 128k -ar 44100 \
      /var/lib/aspasia/captures/dryrun-test.mp4
    kill $SCORE_PID
    echo "    wrote /var/lib/aspasia/captures/dryrun-test.mp4"
    ;;
  *) echo "usage: dry-run.sh local|ingest|file"; exit 2;;
esac
