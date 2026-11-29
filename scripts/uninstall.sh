#!/usr/bin/env bash
# =============================================================================
# Rascal Device Manager — uninstaller
#
#   sudo ./scripts/uninstall.sh [--purge]
#
# Removes the service, application, helper and sudoers rule.
#   --purge  also deletes configuration (/etc/rascal-device-manager), data
#            (/var/lib/rascal-device-manager, /var/lib/rascal-helper) and the "rascal" user.
#
# Never touches hostapd, dnsmasq, Netplan, wpa_supplicant, rascal-ap.service or
# rascal-dhcp.service. If you pointed rascal-ap.service at the managed hostapd copy,
# revert that manually BEFORE using --purge (see deploy/network-integration.md).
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
rm -f "/etc/systemd/system/$SERVICE"
systemctl daemon-reload

info "Removing application, helper and sudoers rule"
rm -rf /opt/rascal-device-manager /opt/rascal-device-manager.prev
rm -rf /usr/local/lib/rascal-device-manager
rm -f /etc/sudoers.d/rascal-device-manager

if (( PURGE )); then
  if grep -rqs "/etc/rascal-device-manager/hostapd-ap0.conf" /etc/systemd/system/rascal-ap.service /etc/systemd/system/rascal-ap.service.d 2>/dev/null; then
    echo "rascal-ap.service still references /etc/rascal-device-manager/hostapd-ap0.conf." >&2
    echo "Revert it first (deploy/network-integration.md), then run --purge again." >&2
    exit 1
  fi
  info "Purging configuration, data and user"
  rm -rf /etc/rascal-device-manager /var/lib/rascal-device-manager /var/lib/rascal-helper
  id rascal >/dev/null 2>&1 && userdel rascal || true
else
  info "Kept /etc/rascal-device-manager and /var/lib/rascal-device-manager (use --purge to delete)"
fi
info "Done. Network configuration was not modified."
