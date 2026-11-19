#!/usr/bin/env bash
# camera-setup.sh — set webcam controls for a 50 Hz (European) gym.
# Usage: camera-setup.sh [/dev/video0]
#
# USB UVC webcams differ; this sets the safe defaults and lists what to tweak
# manually from the venue (runbook § camera check). Requires v4l-utils.
DEV="${1:-/dev/video0}"
command -v v4l2-ctl >/dev/null || { echo "v4l-utils missing"; exit 1; }

if [ ! -e "$DEV" ]; then
  echo "no camera at $DEV (ok during provisioning)"
  exit 0
fi

# Match mains frequency to kill flicker under LED/fluorescent gym lighting:
v4l2-ctl -d "$DEV" --set-ctrl=power_line_frequency=1        # 1 = 50 Hz

# Prefer exposure locks so the camera doesn't hunt mid-match:
v4l2-ctl -d "$DEV" --set-ctrl=auto_exposure=1 2>/dev/null || true   # 1 = manual mode on many cams
v4l2-ctl -d "$DEV" --set-ctrl=exposure_time_absolute=157 2>/dev/null || true  # ~1/50 s; raise in dark gyms
v4l2-ctl -d "$DEV" --set-ctrl=white_balance_temperature_auto=1 2>/dev/null || true
v4l2-ctl -d "$DEV" --set-ctrl=backlight_compensation=1 2>/dev/null || true

echo "--- current controls on $DEV ---"
v4l2-ctl -d "$DEV" --list-ctrls-menus | sed -n '1,40p'
