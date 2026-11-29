#!/usr/bin/env bash
# =============================================================================
# rascal-ap-ready.sh — ExecStartPost of rascal-ap.service (REFERENCE IMPLEMENTATION)
#
# Waits until hostapd broadcasts, then assigns the AP address (192.168.1.1/24) to ap0 so
# rascal-dhcp.service (After=rascal-ap.service) can start. Compare with your current
# /usr/local/bin/rascal-ap-ready.sh and merge (see deploy/MIGRATION-1.1.md).
# =============================================================================
set -euo pipefail
source /usr/local/lib/rascal-device-manager/rascal-common.sh
RASCAL_TAG=rascal-ap-ready
rascal_load_conf

for (( i = 0; i < 30; i++ )); do
  if hostapd_cli -i "$AP_IF" status 2>/dev/null | grep -q '^state=ENABLED'; then break; fi
  if iw dev "$AP_IF" info 2>/dev/null | grep -q 'type AP' && [[ -n "$(rascal_iw_channel "$AP_IF")" ]]; then break; fi
  sleep 1
done

ip link set "$AP_IF" up
ip addr replace "$AP_ADDRESS" dev "$AP_IF"

if ip -4 -o addr show dev "$AP_IF" | grep -qw "inet $AP_ADDRESS"; then
  rascal_log "$AP_IF ready with $AP_ADDRESS on channel $(rascal_iw_channel "$AP_IF")"
else
  rascal_log "failed to assign $AP_ADDRESS to $AP_IF"
  exit 1
fi
