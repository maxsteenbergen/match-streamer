#!/usr/bin/env bash
# mac-stream.sh — start/stop the full Aspasia streaming stack on the Mac.
#
# Usage:
#   scripts/mac-stream.sh start   [--with-mock]   # real service + stream to YouTube (via stunnel)
#   scripts/mac-stream.sh stop
#   scripts/mac-stream.sh status
#   scripts/mac-stream.sh restart [--with-mock]
#
# Starts, in order (order matters: the overlay connects on first load):
#   1. score-service  :8080  — real Nevobo data (config/config.mac.json)
#   2. score-service  :8081  — mock data, ONLY with --with-mock
#   3. stream-supervisor      — camera + overlay → encoder → Twitch
#                               (config/mac-test.json; key from .env, never logged)
#
# Logs: /tmp/aspasia-*.log — Status: http://127.0.0.1:8080/status
set -u
cd "$(dirname "$0")/.."

REAL_LOG=/tmp/aspasia-score-real.log
MOCK_LOG=/tmp/aspasia-score-mock.log
STREAM_LOG=/tmp/aspasia-stream.log
STUNNEL_BIN=/opt/homebrew/opt/stunnel/bin/stunnel
STUNNEL_CONF=config/stunnel-youtube.conf

wait_health() { # url label timeout_sec
  local i
  for ((i = 0; i < $3; i++)); do
    curl -sf "$1" >/dev/null 2>&1 && { echo "✓ $2 up"; return 0; }
    sleep 1
  done
  echo "✗ $2 did not come up in ${3}s — check its log"; return 1
}

is_running() { pgrep -f "$1" >/dev/null 2>&1; }

start() {
  echo "==> Aspasia stream stack"

  if is_running "score-service.js --config config/config.mac.json"; then
    echo "• real score-service already running (skip)"
  else
    nohup node apps/score-service/bin/score-service.js \
      --config config/config.mac.json --delay 0 --run-dir /tmp/aspasia-run \
      >"$REAL_LOG" 2>&1 &
    echo "• starting real score-service :8080 (pid $!, log $REAL_LOG)"
  fi
  wait_health "http://127.0.0.1:8080/api/health" "real score-service" 15

  case "${1:-}" in
    --with-mock)
      if is_running "score-service.js --source mock"; then
        echo "• mock score-service already running (skip)"
      else
        nohup node apps/score-service/bin/score-service.js \
          --source mock --port 8081 --delay 0 --run-dir /tmp/aspasia-run-mock \
          >"$MOCK_LOG" 2>&1 &
        echo "• starting mock score-service :8081 (pid $!, log $MOCK_LOG)"
      fi
      wait_health "http://127.0.0.1:8081/api/health" "mock score-service" 15
      ;;
  esac

  # YouTube needs the TLS tunnel (see config/stunnel-youtube.conf header).
  if [ -f "$STUNNEL_CONF" ] && grep -q "youtube" "$STUNNEL_CONF" 2>/dev/null; then
    if pgrep -f "stunnel.*stunnel-youtube" >/dev/null 2>&1; then
      echo "• stunnel already running (skip)"
    elif [ -x "$STUNNEL_BIN" ]; then
      mkdir -p /tmp/aspasia-stunnel
      "$STUNNEL_BIN" "$STUNNEL_CONF"
      sleep 2
      nc -z 127.0.0.1 19351 && echo "✓ stunnel TLS tunnel up (:19351 → YouTube RTMPS)" \
        || echo "✗ stunnel not listening — check /tmp/aspasia-stunnel/stunnel.log"
    else
      echo "✗ stunnel not installed: brew install stunnel (YouTube push needs it)"
    fi
  fi

  if is_running "stream-supervisor.js"; then
    echo "• stream supervisor already running (skip)"
  else
    # mac-test.json pushes to the YouTube ingest (via stunnel); Twitch is disabled there.
    if ! grep -q "^STREAM_KEY_YOUTUBE=..*" .env 2>/dev/null; then
      echo "✗ no STREAM_KEY_YOUTUBE in .env — YouTube push will fail"; exit 1
    fi
    nohup node apps/stream/bin/stream-supervisor.js \
      --config config/mac-test.json --log-level info \
      >"$STREAM_LOG" 2>&1 &
    echo "• starting stream supervisor (pid $!, log $STREAM_LOG)"
  fi
  # Stream is healthy when stream-status.json reports the encoder running.
  local i ok=""
  for ((i = 0; i < 30; i++)); do
    [ -f /tmp/aspasia-run/stream-status.json ] && \
      python3 -c "import json,sys; s=json.load(open('/tmp/aspasia-run/stream-status.json')); sys.exit(0 if s.get('encoder',{}).get('ok') else 1)" \
      && { ok=1; break; }
    sleep 1
  done
  if [ -n "$ok" ]; then
    echo "✓ encoder running — LIVE (stream key ok, pushing to ingest)"
    echo "  manual scoring: http://127.0.0.1:8080/manual"
    echo "  select match:   http://127.0.0.1:8080/admin"
  else
    echo "✗ encoder not confirmed yet — check $STREAM_LOG"
  fi
}

stop() {
  echo "==> Stopping Aspasia stream stack"
  pkill -TERM -f "stream-supervisor.js" 2>/dev/null && echo "✓ stream supervisor stopped" || echo "• stream supervisor not running"
  sleep 1
  pkill -f "Chromium.*headless" 2>/dev/null && echo "✓ stray headless chromium cleaned" || true
  pkill -f "score-service.js" 2>/dev/null && echo "✓ score-service(s) stopped" || echo "• score-service not running"
  [ -f /tmp/aspasia-stunnel/stunnel.pid ] && kill "$(cat /tmp/aspasia-stunnel/stunnel.pid)" 2>/dev/null \
    && echo "✓ stunnel tunnel stopped" || true
}

status() {
  echo "── processes ──"
  ps aux | grep -E "score-service.js|stream-supervisor.js" | grep -v grep | awk '{print "  pid", $2, $11, $12, $13, $14, $15, $16}' || true
  echo "── score-service :8080 ──"
  curl -s http://127.0.0.1:8080/api/health || echo "  down"
  echo
  echo "── stream ──"
  if [ -f /tmp/aspasia-run/stream-status.json ]; then
    python3 -c "
import json
s = json.load(open('/tmp/aspasia-run/stream-status.json'))
e = s.get('encoder', {})
print(f\"  profile={s.get('profile')} speed={e.get('speed')} fps={e.get('fps')} dropped={e.get('dropped')}\")"
  else
    echo "  no stream-status.json — supervisor not running?"
  fi
}

case "$1" in
  start)   shift; start "$@" ;;
  stop)    stop ;;
  restart) shift; stop; sleep 2; start "$@" ;;
  status)  status ;;
  *) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
