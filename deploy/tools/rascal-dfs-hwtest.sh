#!/usr/bin/env bash
# =============================================================================
# rascal-dfs-hwtest.sh — guarded hardware test for AP + STA on a DFS channel (e.g. channel 100)
#
#   sudo ./rascal-dfs-hwtest.sh preflight [channel]      read-only capability report (default 100)
#   sudo ./rascal-dfs-hwtest.sh arm [minutes]             back up + start the dead-man recovery timer
#   sudo ./rascal-dfs-hwtest.sh switch [channel]          move the AP to the DFS channel (CAC wait)
#   sudo ./rascal-dfs-hwtest.sh status                    timer, AP, station, channels
#   sudo ./rascal-dfs-hwtest.sh disarm                    test passed: cancel the recovery timer
#   sudo ./rascal-dfs-hwtest.sh recover <stamp>           (run by the timer) restore everything
#
# Safety model
#   * `arm` backs up hostapd-ap0.conf and wpa-wlan0.conf and schedules an independent transient
#     systemd timer (systemd-run). If the operator does not `disarm` within the given minutes —
#     because SSH dropped, the AP disappeared or anything else went wrong — the timer restores the
#     previous AP channel, the Wi-Fi configuration and local access, without the panel or SSH.
#   * Nothing here disables DFS, radar detection or regulatory limits. The AP only goes on air after
#     hostapd's Channel Availability Check (AP-ENABLED). If the hardware refuses, the test stops.
#   * The panel's own network guard keeps running and remains an additional safety net.
# =============================================================================
set -euo pipefail
COMMON=/usr/local/lib/rascal-device-manager/rascal-common.sh
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
[[ -f "$COMMON" ]] || { echo "$COMMON not found — install Rascal Device Manager 1.1.2 first" >&2; exit 1; }
# shellcheck source=../system/rascal-common.sh
source "$COMMON"
RASCAL_TAG=rascal-dfs-hwtest
rascal_load_conf
rascal_ensure_dirs

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
TEST_DIR=/var/lib/rascal-helper/dfs-test
UNIT=rascal-dfs-test-recovery
cmd="${1:-}"; shift || true

say() { printf '%s\n' "$*"; rascal_log "$*" 2>/dev/null || true; }

preflight() {
  local ch="${1:-100}" hw=a
  echo "== Rascal DFS hardware preflight (channel $ch) =="
  echo "-- driver / firmware"
  ethtool -i "$WIFI_IF" 2>/dev/null | grep -E '^(driver|version|firmware-version):' || echo "ethtool not available"
  echo "-- hostapd: $(hostapd -v 2>&1 | head -n1 || echo unknown)"
  echo "-- regulatory: $(iw reg get 2>/dev/null | grep -m1 '^country' || echo unknown)"
  echo "-- phy: $(rascal_phy)   DFS_OFFLOAD: $(rascal_dfs_offload && echo yes || echo NO)"
  echo "-- interface combinations:"
  iw phy "$(rascal_phy)" info 2>/dev/null | sed -n '/valid interface combinations/,/^[[:space:]]*$/p' | sed 's/^/   /' | head -n 8
  if rascal_channel_info "$ch" "$hw"; then
    echo "-- channel $ch: disabled=$CI_DISABLED no_ir=$CI_NOIR radar=$CI_RADAR dfs_state=${CI_DFS_STATE:-n/a} cac=${CI_CAC_MS}ms"
  else
    echo "-- channel $ch: NOT offered by this hardware"
  fi
  echo "-- hostapd-ap0.conf: country_code=$(rascal_get_kv "$HOSTAPD_CONF" country_code) ieee80211d=$(rascal_get_kv "$HOSTAPD_CONF" ieee80211d) ieee80211h=$(rascal_get_kv "$HOSTAPD_CONF" ieee80211h) channel=$(rascal_get_kv "$HOSTAPD_CONF" channel)"
  echo "-- rascal-ap.service TimeoutStartSec: $(systemctl show -p TimeoutStartUSec --value "$AP_SERVICE" 2>/dev/null)"
  echo "-- current AP radio channel: $(rascal_iw_channel "$AP_IF")   station: $(rascal_sta_channel || echo 'not connected')"
  if rascal_ap_channel_allowed "$ch" "$hw"; then
    echo "VERDICT: the AP is ALLOWED on channel $ch (CAC wait ≈ $(rascal_cac_seconds "$ch" "$hw") s). This is a capability check, not proof that it works."
  else
    echo "VERDICT: the AP is NOT allowed on channel $ch: $AP_DENY_REASON"
    return 1
  fi
}

arm() {
  local minutes="${1:-15}"
  rascal_is_int "$minutes" && (( minutes >= 5 && minutes <= 120 )) || { echo "minutes must be 5..120" >&2; exit 1; }
  if systemctl is-active --quiet "$UNIT.timer"; then echo "already armed: $(systemctl list-timers "$UNIT.timer" --no-pager | sed -n 2p)"; exit 1; fi
  if rascal_txn_read; then echo "a panel transaction is open ($TXN_ID); wait for it to finish" >&2; exit 1; fi
  local stamp; stamp="$(date -u +%Y%m%dT%H%M%S)"
  install -d -m 0700 "$TEST_DIR/$stamp"
  cp -p "$HOSTAPD_CONF" "$TEST_DIR/$stamp/hostapd-ap0.conf"
  cp -p "$WPA_CONF" "$TEST_DIR/$stamp/wpa-wlan0.conf"
  rascal_write_kv_file "$TEST_DIR/$stamp/state" 0600 "AP_CHANNEL=$(rascal_iw_channel "$AP_IF")" "STA_SSID=$(rascal_wpa status 2>/dev/null | awk -F= '$1 == "ssid" { print $2; exit }')" "ARMED_MONO=$(rascal_uptime)"
  systemd-run --unit="$UNIT" --on-active="${minutes}min" --timer-property=AccuracySec=5s \
    --description="Rascal DFS test dead-man recovery" "$SELF" recover "$stamp" >/dev/null
  say "ARMED: automatic recovery in $minutes min unless '$0 disarm' is run. Backup: $TEST_DIR/$stamp"
  echo "Next: connect to the DFS network from the panel (e.g. TURKSAT-KABLONET-5G-hRQy), or run '$0 switch 100' to test the AP alone."
}

switch_ch() {
  local ch="${1:-100}"
  systemctl is-active --quiet "$UNIT.timer" || { echo "arm first: $0 arm 15" >&2; exit 1; }
  rascal_ap_channel_allowed "$ch" a || { echo "not allowed: $AP_DENY_REASON" >&2; exit 1; }
  say "switching AP to DFS channel $ch — local Wi-Fi disappears for the CAC (~$(rascal_cac_seconds "$ch" a) s)"
  rascal_wpa disconnect >/dev/null 2>&1 || true
  "$(dirname "$COMMON")/rascal-helper" ap-set-channel "$ch" a 1800
  rascal_ap_health && say "AP-ENABLED on channel ${H_CHANNEL:-?} — DFS AP works on this hardware" || say "AP not healthy: ${H_ISSUES% }"
}

status() {
  systemctl list-timers "$UNIT.timer" --no-pager 2>/dev/null | sed -n '1,2p' || true
  "$(dirname "$COMMON")/rascal-network-guard" status || true
  echo "hostapd: $(hostapd_cli -i "$AP_IF" status 2>/dev/null | grep -E '^(state|channel|freq)=' | tr '\n' ' ')"
  echo "AP radio channel: $(rascal_iw_channel "$AP_IF")   station: $(rascal_sta_channel || echo 'not connected')"
  journalctl -t hostapd --since "-15min" --no-pager 2>/dev/null | grep -E 'DFS-|AP-ENABLED|AP-DISABLED|RADAR' | tail -n 10 || true
}

disarm() {
  systemctl stop "$UNIT.timer" 2>/dev/null || true
  systemctl reset-failed "$UNIT.service" "$UNIT.timer" 2>/dev/null || true
  say "DISARMED: test result kept (no automatic recovery)."
}

recover() {
  local stamp="${1:-}"
  [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}$ && -d "$TEST_DIR/$stamp" ]] || { say "recover: unknown backup '$stamp'"; exit 1; }
  rascal_lock 300 || say "recover: network lock busy for 300 s — continuing anyway to restore local access"
  say "RECOVERY: restoring the configuration from before the DFS test ($stamp)"
  rascal_wpa disconnect >/dev/null 2>&1 || true
  cp -p "$TEST_DIR/$stamp/hostapd-ap0.conf" "$HOSTAPD_CONF"
  cp -p "$TEST_DIR/$stamp/wpa-wlan0.conf" "$WPA_CONF"
  local ch hw; ch="$(rascal_get_kv "$HOSTAPD_CONF" channel)"; hw="$(rascal_get_kv "$HOSTAPD_CONF" hw_mode)"
  rascal_override_write "${ch:-$DEFAULT_CHANNEL}" "${hw:-$DEFAULT_HW_MODE}" 900
  systemctl restart "$AP_SERVICE" || true
  rascal_ap_recover || true
  rascal_wpa reconfigure >/dev/null 2>&1 || true
  rascal_wpa reconnect >/dev/null 2>&1 || true
  # The restored channel may itself be a DFS channel: allow for its CAC.
  if rascal_wait_ap_healthy $(( $(rascal_ap_start_wait) + 30 )); then
    rascal_override_clear
    say "RECOVERY: local access restored on channel ${H_CHANNEL:-?}"
  else
    say "RECOVERY: AP still unhealthy (${H_ISSUES% }); the network guard keeps trying"
  fi
}

case "$cmd" in
  preflight) preflight "${1:-100}" ;;
  arm) arm "${1:-15}" ;;
  switch) switch_ch "${1:-100}" ;;
  status) status ;;
  disarm) disarm ;;
  recover) recover "${1:-}" ;;
  *) sed -n '2,12p' "$SELF"; exit 1 ;;
esac
