#!/usr/bin/env bash
# provision.sh — install everything on a fresh Raspberry Pi OS / Debian (ARM64) or Ubuntu (x86_64).
# Run as root:  sudo ./provision.sh
#
# Everything runs on this device. Package repos are the only install source,
# plus the MediaMTX release binary from GitHub (single MIT-licensed binary).
set -euo pipefail

APP_USER="${APP_USER:-aspasia}"
INSTALL_DIR="/opt/aspasia"
ETC_DIR="/etc/aspasia"
RUN_DIR="/run/aspasia"
STATE_DIR="/var/lib/aspasia"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"

echo "==> APT packages"
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y \
  ffmpeg nodejs npm chromium fonts-dejavu-core fonts-liberation \
  v4l-utils alsa-utils curl ca-certificates

echo "==> Node version check (need >= 18 for global fetch)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Node >= 18 required. Install NodeSource 20.x and re-run." >&2
  exit 1
fi

echo "==> MediaMTX (single MIT-licensed binary, arm64/amd64)"
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in arm64|armhf|amd64) ;; *) echo "unsupported arch $ARCH"; exit 1;; esac
MTX_VERSION="$(curl -fsSL https://api.github.com/repos/bluenviron/mediamtx/releases/latest | grep -oP '"tag_name":\s*"\K[^"]+')"
# Asset names carry the tag verbatim (mediamtx_v1.22.1_linux_arm64.tar.gz);
# older releases used an unprefixed version — try both spellings.
mkdir -p /opt/mediamtx
curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/${MTX_VERSION}/mediamtx_${MTX_VERSION}_linux_${ARCH}.tar.gz" \
  | tar -xz -C /opt/mediamtx \
  || curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/${MTX_VERSION}/mediamtx_${MTX_VERSION#v}_linux_${ARCH}.tar.gz" \
       | tar -xz -C /opt/mediamtx
chmod +x /opt/mediamtx/mediamtx

echo "==> User & directories"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin "$APP_USER"
# CSI camera access for rpicam-vid (video) and the ISP/dma-heap (render).
usermod -aG video,render "$APP_USER" 2>/dev/null || true
mkdir -p "$INSTALL_DIR" "$ETC_DIR" "$STATE_DIR" "$RUN_DIR" "$STATE_DIR/captures" /opt/aspasia/models
cp -a "$REPO_DIR/apps" "$INSTALL_DIR/"
# Only deploy/scripts is needed at runtime (watchdog, camera setup, dry-run);
# systemd units and the relay config are installed to /etc separately.
mkdir -p "$INSTALL_DIR/deploy"
cp -a "$REPO_DIR/deploy/scripts" "$INSTALL_DIR/deploy/"
cp -a "$REPO_DIR/overlay" "$REPO_DIR/web" "$INSTALL_DIR/"
# Only npm dependency of the whole project: `ws` (MIT) for the CDP connection
(cd "$INSTALL_DIR/apps/overlay-renderer" && npm install --omit=dev)
# RNNoise model (optional; afftdn is the default denoiser and needs nothing)
curl -fsSL -o /opt/aspasia/models/std.rnnn https://raw.githubusercontent.com/gregorias/rnnoise-models/master/somnolent-hogwash-2018-09-01/std.rnnn || \
  echo "WARN: RNNoise model download failed; keep using afftdn"

echo "==> Config & secrets"
[ -f "$ETC_DIR/config.json" ] || cp "$REPO_DIR/config/config.example.json" "$ETC_DIR/config.json"
[ -f "$ETC_DIR/mediamtx.yml" ] || cp "$REPO_DIR/deploy/mediamtx.yml" "$ETC_DIR/mediamtx.yml"
# Secrets (stream keys + ASPASIA_UI_PASSWORD): one root-owned file, never in
# config or logs. KEY=value lines; see docs/04-venue-runbook.md step 4.
touch "$ETC_DIR/secrets.env"; chmod 600 "$ETC_DIR/secrets.env"

echo "==> systemd units"
cp "$REPO_DIR"/deploy/systemd/*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mediamtx.service aspasia-score.service aspasia-stream.service aspasia-watch.service

echo "==> Camera 50 Hz anti-flicker (apply now and at boot)"
"$REPO_DIR/deploy/scripts/camera-setup.sh" /dev/video0 || echo "WARN: no camera detected yet"
cat > /etc/systemd/system/aspasia-camera-setup.service <<EOF
[Unit]
Description=Aspasia camera controls (50Hz anti-flicker)
After=multi-user.target
[Service]
Type=oneshot
ExecStart=$INSTALL_DIR/deploy/scripts/camera-setup.sh /dev/video0
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
EOF
systemctl enable aspasia-camera-setup.service 2>/dev/null || true

echo "==> Read-only root / SD wear notes (manual, see docs/04-venue-runbook.md)"
echo "Done. Edit $ETC_DIR/config.json (match URL, overlay delay, profile) and put"
echo "stream keys + ASPASIA_UI_PASSWORD in $ETC_DIR/secrets.env, then reboot."
