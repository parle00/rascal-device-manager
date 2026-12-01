#!/usr/bin/env bash
# =============================================================================
# rascal-ap-ready.sh — ExecStartPost of rascal-ap.service (REFERENCE IMPLEMENTATION)
#
# Waits until hostapd reports state=ENABLED (AP-ENABLED), then assigns the AP address to ap0 so
# rascal-dhcp.service can start. The address comes from /etc/rascal-device-manager/ap-network.conf
# (1.1.4: single source shared with the panel and dnsmasq; default 192.168.50.1/24).
#
# 1.1.3 (findings on the Raspberry Pi 4):
#   * ONLY state=ENABLED counts. The 1.1.2 fallback "iw says type AP" is gone: hostapd sat in
#     COUNTRY_UPDATE for 92 s, never broadcast, yet the script assigned the address and succeeded.
#   * hostapd's phases are tracked separately with their own budgets:
#       COUNTRY_UPDATE ≤ COUNTRY_UPDATE_TIMEOUT → DFS (CAC) ≤ CAC + CAC_MARGIN_SECONDS → ENABLED
#   * On failure the script exits 1 WITHOUT assigning the address, records the failure (count,
#     quarantine of a DFS channel, diagnostic bundle) and publishes ap-start.status. systemd may
#     restart the unit; rascal-ap-setup.sh then refuses the failing channel and uses the last
#     verified safe channel — no restart loop on the same DFS channel.
#   * During DFS attempts (DFS_DEBUG=true) hostapd's log level is raised and `iw event` captured.
#
# rascal-ap.service needs a TimeoutStartSec longer than the wait (see
# deploy/system/rascal-ap.service.d-dfs-timeout.conf.example). Compare with your current
# /usr/local/bin/rascal-ap-ready.sh and merge (see deploy/MIGRATION-1.1.3.md).
# =============================================================================
set -uo pipefail
source /usr/local/lib/rascal-device-manager/rascal-common.sh
RASCAL_TAG=rascal-ap-ready
rascal_load_conf
rascal_ensure_dirs

ch="$(rascal_get_kv "$HOSTAPD_CONF" channel)"
hw="$(rascal_get_kv "$HOSTAPD_CONF" hw_mode)"
AS_CHANNEL="$ch"; AS_HW="$hw"; AS_RESULT=starting
AS_START_MONO="$(rascal_get_kv "$AP_START_STATUS" AT_MONO)"; [[ "$AS_START_MONO" =~ ^[0-9]+$ ]] || AS_START_MONO="$(rascal_uptime)"
AS_FALLBACK_FROM="$(rascal_get_kv "$AP_START_STATUS" FALLBACK_FROM)"
AS_FALLBACK_REASON="$(rascal_get_kv "$AP_START_STATUS" FALLBACK_REASON)"

budget="$(rascal_ap_start_wait_for "$ch" "$hw")"
dfs=0
rascal_is_dfs_channel "$ch" "$hw" && dfs=1
(( dfs )) && rascal_dfs_debug_begin "$(( budget + 5 ))"

if rascal_ap_wait_enabled "$ch" "$budget" 1; then
  rascal_dfs_debug_end
  rascal_ap_assign_address || true
  if rascal_uplink_conflict; then rascal_log "WARNING: $UPLINK_CONFLICT — local access and the uplink may not both work; change one of the networks"; fi
  if ! ip -4 -o addr show dev "$AP_IF" | grep -qw "inet $AP_ADDRESS"; then
    AS_RESULT=failed; AS_FAIL=address_failed; rascal_ap_start_status
    rascal_log "hostapd is ENABLED but $AP_ADDRESS could not be assigned to $AP_IF"
    exit 1
  fi
  radio="$(rascal_iw_channel "$AP_IF")"
  AS_RESULT=enabled; rascal_ap_start_status
  rascal_start_ok "${radio:-$ch}" "$(rascal_hw_for_channel "${radio:-$ch}")"
  rascal_log "$AP_IF ready (AP-ENABLED) with $AP_ADDRESS on channel ${radio:-?} (phases: ${AP_PHASES:-})"
  exit 0
fi

rascal_dfs_debug_end
AS_RESULT=failed; AS_FAIL="${AP_FAIL:-enable_timeout}"
rascal_ap_start_status
AS_DIAG="$(rascal_start_failed "$ch" "$hw" "$AS_FAIL")"
rascal_ap_start_status
rascal_log "AP did not reach AP-ENABLED on channel $ch: $AS_FAIL (phases: ${AP_PHASES:-none}; diagnostics: $AS_DIAG). No AP address assigned; exit 1. The next start will not retry this channel."
exit 1
