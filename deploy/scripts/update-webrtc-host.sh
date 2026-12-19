#!/bin/bash
# NetworkManager dispatcher hook: keeps MediaMTX's webrtcAdditionalHosts
# pinned to the current wlan0 IP across network changes (home/venue), so the
# browser preview always has a reachable ICE candidate. Requires root
# (dispatcher runs as root). Install: symlink into
# /etc/NetworkManager/dispatcher.d/90-webrtc-host
IFACE="$1"; ACTION="$2"
[ "$IFACE" = "wlan0" ] || exit 0
case "$ACTION" in dhcp4-change|up) ;; *) exit 0 ;; esac
IP=$(ip -4 addr show "$IFACE" 2>/dev/null | grep -oP "(?<=inet\s)\d+(\.\d+){3}")
[ -n "$IP" ] || exit 0
YML=/etc/aspasia/mediamtx.yml
grep -q "webrtcAdditionalHosts: \[$IP\]" "$YML" && exit 0
sed -i "s/webrtcAdditionalHosts: \[[^]]*\]/webrtcAdditionalHosts: [$IP]/" "$YML"
systemctl restart mediamtx
