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
# PINNED version (override with MTX_VERSION=vX.Y.Z); unpinned 'latest' was a
# supply-chain + rate-limit risk (the API grep failed silently to empty).
MTX_VERSION="${MTX_VERSION:-v1.22.1}"
mkdir -p /opt/mediamtx
# Asset names carry the tag verbatim (mediamtx_v1.22.1_linux_arm64.tar.gz);
# older releases used an unprefixed version — try both spellings. Fail loudly.
curl -fsSL -o /tmp/mediamtx.tar.gz "https://github.com/bluenviron/mediamtx/releases/download/${MTX_VERSION}/mediamtx_${MTX_VERSION}_linux_${ARCH}.tar.gz" \
  || curl -fsSL -o /tmp/mediamtx.tar.gz "https://github.com/bluenviron/mediamtx/releases/download/${MTX_VERSION}/mediamtx_${MTX_VERSION#v}_linux_${ARCH}.tar.gz"
tar -xzf /tmp/mediamtx.tar.gz -C /opt/mediamtx || { echo "FATAL: MediaMTX download failed (${MTX_VERSION})"; exit 1; }
rm -f /tmp/mediamtx.tar.gz
chmod +x /opt/mediamtx/mediamtx

echo "==> User & directories"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin "$APP_USER"
# CSI camera access for rpicam-vid (video) and the ISP/dma-heap (render).
usermod -aG video,render "$APP_USER" 2>/dev/null || true
mkdir -p "$INSTALL_DIR" "$ETC_DIR" "$STATE_DIR" "$RUN_DIR" "$STATE_DIR/captures" "$STATE_DIR/chromium" /opt/aspasia/models
cp -a "$REPO_DIR/apps" "$INSTALL_DIR/"
# Only deploy/scripts is needed at runtime (watchdog, camera setup, dry-run);
# systemd units and the relay config are installed to /etc separately.
mkdir -p "$INSTALL_DIR/deploy"
cp -a "$REPO_DIR/deploy/scripts" "$INSTALL_DIR/deploy/"
cp -a "$REPO_DIR/overlay" "$REPO_DIR/web" "$INSTALL_DIR/"
# Only npm dependency of the whole project: `ws` (MIT) for the CDP connection
(cd "$INSTALL_DIR/apps/overlay-renderer" && npm install --omit=dev)

# zeromq: runtime camera-orientation command channel (score-service -> ffmpeg
# zmq filter, loopback only). Optional but expected — without it an
# orientation change applies at the next stream start instead of instantly.
if (cd "$INSTALL_DIR/apps/score-service" && npm install --omit=dev zeromq); then
  echo "zeromq installed"
else
  echo "WARN: zeromq install failed — orientation flips apply at next stream start" >&2
fi
# RNNoise model (optional; afftdn is the default denoiser and needs nothing).
# PINNED to a commit — the old URL was doubly wrong (wrong repo casing +
# std.rnnn doesn't exist) and silently 404'd since provisioning.
RNNOISE_SHA="3eee541a283fd3b8f81b85b1748e3b9ccbefa04d"
curl -fsSL -o /opt/aspasia/models/std.rnnn "https://raw.githubusercontent.com/GregorR/rnnoise-models/${RNNOISE_SHA}/somnolent-hogwash-2018-09-01/sh.rnnn" || \
  echo "WARN: RNNoise model download failed; keep using afftdn"

# Ownership: everything under INSTALL_DIR / STATE_DIR must belong to the
# appliance user — chromium builds its user-data dir under its $HOME
# ("Failed to create headless user data directory container" otherwise) and
# the supervisor writes captures. RUN_DIR lives on tmpfs, so a tmpfiles.d
# entry recreates it with the right owner at every boot. (Must run AFTER all
# copying above — cp -a preserves root ownership.)
chown -R "$APP_USER":"$APP_USER" "$INSTALL_DIR" "$STATE_DIR" "$RUN_DIR"
echo 'd /run/aspasia 0755 aspasia aspasia -' > /etc/tmpfiles.d/aspasia.conf
systemd-tmpfiles --create /etc/tmpfiles.d/aspasia.conf 2>/dev/null || true

echo "==> Config & secrets"
[ -f "$ETC_DIR/config.json" ] || cp "$REPO_DIR/config/config.example.json" "$ETC_DIR/config.json"
[ -f "$ETC_DIR/mediamtx.yml" ] || cp "$REPO_DIR/deploy/mediamtx.yml" "$ETC_DIR/mediamtx.yml"
# Secrets (stream keys + ASPASIA_UI_PASSWORD): root-owned, group-readable by
# the appliance user (the supervisor's own loader reads it as a fallback to
# systemd's EnvironmentFile). Never in config, never in logs. KEY=value lines;
# see docs/04-venue-runbook.md step 4.
touch "$ETC_DIR/secrets.env"
chown root:"$APP_USER" "$ETC_DIR/secrets.env"
chmod 640 "$ETC_DIR/secrets.env"

echo "==> systemd units"
cp "$REPO_DIR"/deploy/systemd/*.service /etc/systemd/system/
# Allow the score service (runs as aspasia) to start/stop the stream via the
# admin go-live toggle. Tight: only these two units, no other privileges.
cat > /etc/sudoers.d/aspasia-streamctl <<'SUDO'
aspasia ALL=(root) NOPASSWD: /usr/bin/systemctl start aspasia-stream.service, /usr/bin/systemctl stop aspasia-stream.service, /usr/bin/systemctl start mediamtx.service, /usr/bin/systemctl stop mediamtx.service, /usr/bin/systemctl restart aspasia-stream.service, /usr/bin/systemctl restart mediamtx.service, /usr/bin/systemctl is-active aspasia-stream.service, /usr/bin/systemctl is-active mediamtx.service
SUDO
chmod 440 /etc/sudoers.d/aspasia-streamctl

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
