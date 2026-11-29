#!/usr/bin/env bash
# =============================================================================
# Rascal Device Manager — uninstaller
#
#   sudo ./scripts/uninstall.sh [--purge]
#
# Removes the service, application, helper and sudoers rule.
#   --purge  also deletes the panel's configuration (rascal.env, helper.conf), data
#            (/var/lib/rascal-device-manager, /var/lib/rascal-helper) and the "rascal" user.
#            Network files in /etc/rascal-device-manager (hostapd/dnsmasq/wpa) are KEPT.
#
# Never touches hostapd, dnsmasq, Netplan, wpa_supplicant, rascal-ap.service or
# rascal-dhcp.service, the AP start-up scripts or the network files they use.
# =============================================================================
set -euo pipefail

PURGE=0
[[ "${1:-}" == "--purge" ]] && PURGE=1
[[ $EUID -eq 0 ]] || { echo "Run as root: sudo $0 $*" >&2; exit 1; }

SERVICE=rascal-device-manager.service
info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }

if systemctl list-unit-files "$SERVICE" >/dev/null 2>&1; then
  info "Stopping and disabling $SERVICE"
  systemctl disable --now "$SERVICE" 2>/dev/null || true
fi
systemctl disable --now rascal-network-guard.timer 2>/dev/null || true
rm -f "/etc/systemd/system/$SERVICE" /etc/systemd/system/rascal-network-guard.service /etc/systemd/system/rascal-network-guard.timer
rm -f /etc/tmpfiles.d/rascal-helper.conf
systemctl daemon-reload

info "Removing application, helper and sudoers rule"
rm -rf /opt/rascal-device-manager /opt/rascal-device-manager.prev
rm -f /etc/sudoers.d/rascal-device-manager
LIB_DIR=/usr/local/lib/rascal-device-manager
KEEP_LIB=0
# The AP start-up scripts from 1.1 source rascal-common.sh: removing it would break AP start.
if grep -qs "rascal-common.sh" /usr/local/bin/rascal-ap-setup.sh /usr/local/bin/rascal-ap-ready.sh; then
  KEEP_LIB=1
  rm -f "$LIB_DIR/rascal-helper" "$LIB_DIR/rascal-network-guard"
  info "Kept $LIB_DIR/rascal-common.sh (used by the AP start-up scripts)"
else
  rm -rf "$LIB_DIR"
fi

if (( PURGE )); then
  # /etc/rascal-device-manager also holds the LIVE network files used by the AP and Wi-Fi
  # services (hostapd-ap0.conf, dnsmasq-ap0.conf, wpa-wlan0.conf). They are never deleted:
  # only the panel's own files are removed.
  info "Purging panel configuration, data and user (network configuration files are kept)"
  rm -f /etc/rascal-device-manager/rascal.env
  (( KEEP_LIB )) || rm -f /etc/rascal-device-manager/helper.conf   # also read by the AP start-up scripts
  rmdir /etc/rascal-device-manager 2>/dev/null || true
  rm -rf /var/lib/rascal-device-manager /var/lib/rascal-helper /run/rascal-helper
  id rascal >/dev/null 2>&1 && userdel rascal || true
else
  info "Kept /etc/rascal-device-manager and /var/lib/rascal-device-manager (use --purge to delete)"
fi
info "Done. Network configuration was not modified."
