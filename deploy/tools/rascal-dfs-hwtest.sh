#!/usr/bin/env bash
# =============================================================================
# rascal-dfs-hwtest.sh — guarded hardware test for an AP (+ STA) on a DFS channel (e.g. 100)
#
#   sudo ./rascal-dfs-hwtest.sh preflight [channel]   read-only report (default 100)
#   sudo ./rascal-dfs-hwtest.sh arm [minutes]          back up + start the dead-man recovery timer
#   sudo ./rascal-dfs-hwtest.sh enable-dfs             ALLOW_DFS=experimental (only while armed)
#   sudo ./rascal-dfs-hwtest.sh switch [channel]       move the AP to the DFS channel (phases tracked)
#   sudo ./rascal-dfs-hwtest.sh status                 timer, AP phases, regulatory, quarantine
#   sudo ./rascal-dfs-hwtest.sh collect                write a diagnostic bundle
#   sudo ./rascal-dfs-hwtest.sh disarm [--keep-dfs]    cancel the recovery timer (ALLOW_DFS restored)
#   sudo ./rascal-dfs-hwtest.sh recover <stamp>        (run by the timer) restore everything
#
# 1.1.3: DFS for the AP is EXPERIMENTAL and OFF by default. The 1.1.2 test on a Raspberry Pi 4
# (BCM4345/6, brcmfmac 7.45.265, hostapd 2.11) failed: the Kablonet modem announced CN in its
# country IE (global domain CN → channel 100 disabled), after `iw reg set TR` the domains were
# 98 (global) / 99 (phy), and hostapd stayed 92 s in COUNTRY_UPDATE without CAC / AP-ENABLED.
#
# Safety model
#   * `arm` backs up hostapd-ap0.conf, wpa-wlan0.conf and helper.conf and schedules an independent
#     transient systemd timer. Without `disarm` in time — SSH dropped, AP gone, anything — the timer
#     restores the previous channel, Wi-Fi, ALLOW_DFS and local access, without panel or SSH.
#   * Nothing here disables DFS, radar detection or regulatory limits, and nothing sets the country
#     (`iw reg set`) — the regulatory state is only reported. The AP counts as up only at AP-ENABLED.
#   * The panel's network guard keeps running as an additional safety net.
# =============================================================================
set -euo pipefail
COMMON=/usr/local/lib/rascal-device-manager/rascal-common.sh
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
[[ -f "$COMMON" ]] || { echo "$COMMON not found — install Rascal Device Manager 1.1.3 first" >&2; exit 1; }
# shellcheck source=../system/rascal-common.sh
source "$COMMON"
RASCAL_TAG=rascal-dfs-hwtest
rascal_load_conf
rascal_ensure_dirs

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
HELPER="$(dirname "$COMMON")/rascal-helper"
TEST_DIR=/var/lib/rascal-helper/dfs-test
UNIT=rascal-dfs-test-recovery
cmd="${1:-}"; shift || true

say() { printf '%s\n' "$*"; rascal_log "$*" 2>/dev/null || true; }
armed() { systemctl is-active --quiet "$UNIT.timer"; }
latest_stamp() { ls -1 "$TEST_DIR" 2>/dev/null | grep -E '^[0-9]{8}T[0-9]{6}$' | tail -n1; }

preflight() {
  local ch="${1:-100}" hw=a
  echo "== Rascal DFS hardware preflight (channel $ch) — read-only =="
  echo "-- driver / firmware"
  ethtool -i "$WIFI_IF" 2>/dev/null | grep -E '^(driver|version|firmware-version):' || echo "   ethtool not available"
  echo "-- kernel: $(uname -r)   hostapd: $(hostapd -v 2>&1 | head -n1 || echo unknown)"
  rascal_reg_info
  echo "-- regulatory: global=${REG_GLOBAL:-?} (${REG_GLOBAL_DFS:-?}, $(rascal_reg_kind "$REG_GLOBAL"))  phy=${REG_PHY:--} (${REG_PHY_DFS:--}, $(rascal_reg_kind "$REG_PHY"))"
  echo "   hostapd country_code=$(rascal_get_kv "$HOSTAPD_CONF" country_code)  wpa country=$(rascal_get_kv "$WPA_CONF" country)"
  echo "-- phy: $(rascal_phy)   DFS_OFFLOAD advertised: $(rascal_dfs_offload && echo yes || echo NO) (advertised ≠ verified)"
  echo "-- interface combinations:"
  iw phy "$(rascal_phy)" info 2>/dev/null | sed -n '/valid interface combinations/,/^[[:space:]]*$/p' | sed 's/^/   /' | head -n 8
  if rascal_channel_info "$ch" "$hw"; then
    echo "-- channel $ch: disabled=$CI_DISABLED no_ir=$CI_NOIR radar=$CI_RADAR dfs_state=${CI_DFS_STATE:-n/a} cac=${CI_CAC_MS}ms"
  else
    echo "-- channel $ch: NOT offered by this hardware"
  fi
  echo "-- iw phy channels (raw, channel $ch):"
  rascal_phy_channels_text | awk -v f="$(rascal_freq_for "$ch" "$hw")" '/^[[:space:]]*\* [0-9.]+ MHz \[/ { m=$2; sub(/\..*/,"",m); p=(m==f) } p' | sed 's/^/   /' | head -n 8
  echo "-- policy: ALLOW_DFS=$ALLOW_DFS${ALLOW_DFS_LEGACY_AUTO:+ (1.1.2 'auto' ignored)}  COUNTRY_UPDATE_TIMEOUT=${COUNTRY_UPDATE_TIMEOUT}s  DFS_DEBUG=$DFS_DEBUG"
  if rascal_quarantine_check "$ch"; then echo "-- quarantine: channel $ch for $(( Q_REMAINING / 60 )) min ($Q_REASON, #$Q_COUNT)"; else echo "-- quarantine: none for channel $ch"; fi
  [[ -f "$DFS_VERIFIED_FILE" ]] && echo "-- verified DFS channel: $(rascal_get_kv "$DFS_VERIFIED_FILE" CHANNEL) at $(rascal_get_kv "$DFS_VERIFIED_FILE" AT)" || echo "-- verified DFS channel: none"
  echo "-- last AP start: $(tr '\n' ' ' < "$AP_START_STATUS" 2>/dev/null || echo none)"
  echo "-- rascal-ap.service TimeoutStartSec: $(systemctl show -p TimeoutStartUSec --value "$AP_SERVICE" 2>/dev/null)   needed > $(rascal_ap_start_wait_for "$ch" "$hw") s"
  echo "-- current AP radio channel: $(rascal_iw_channel "$AP_IF")   station: $(rascal_sta_channel || echo 'not connected')"
  if rascal_dfs_reg_ok; then echo "-- regulatory basis for DFS: OK"; else echo "-- regulatory basis for DFS: NOT OK — $DFS_REG_REASON"; fi
  if rascal_ap_channel_allowed "$ch" "$hw"; then
    echo "VERDICT: the AP may try channel $ch (CAC ≈ $(rascal_cac_seconds "$ch" "$hw") s). This is a capability check, not proof that it works."
  else
    echo "VERDICT: the AP may NOT use channel $ch: $AP_DENY_REASON"
    return 1
  fi
}

arm() {
  local minutes="${1:-15}"
  rascal_is_int "$minutes" && (( minutes >= 5 && minutes <= 120 )) || { echo "minutes must be 5..120" >&2; exit 1; }
  if armed; then echo "already armed: $(systemctl list-timers "$UNIT.timer" --no-pager | sed -n 2p)"; exit 1; fi
  if rascal_txn_read; then echo "a panel transaction is open ($TXN_ID); wait for it to finish" >&2; exit 1; fi
  local stamp; stamp="$(date -u +%Y%m%dT%H%M%S)"
  install -d -m 0700 "$TEST_DIR/$stamp"
  cp -p "$HOSTAPD_CONF" "$TEST_DIR/$stamp/hostapd-ap0.conf"
  cp -p "$WPA_CONF" "$TEST_DIR/$stamp/wpa-wlan0.conf"
  cp -p "$RASCAL_CONF" "$TEST_DIR/$stamp/helper.conf"
  rascal_write_kv_file "$TEST_DIR/$stamp/state" 0600 "AP_CHANNEL=$(rascal_iw_channel "$AP_IF")" "STA_SSID=$(rascal_wpa status 2>/dev/null | awk -F= '$1 == "ssid" { print $2; exit }')" "ARMED_MONO=$(rascal_uptime)"
  systemd-run --unit="$UNIT" --on-active="${minutes}min" --timer-property=AccuracySec=5s \
    --description="Rascal DFS test dead-man recovery" "$SELF" recover "$stamp" >/dev/null
  say "ARMED: automatic recovery in $minutes min unless '$0 disarm' is run. Backup: $TEST_DIR/$stamp"
  echo "Next: '$0 enable-dfs', then connect to the DFS network from the panel, or '$0 switch 100' for the AP alone."
}

enable_dfs() {
  armed || { echo "arm first: $0 arm 15 (the timer restores ALLOW_DFS)" >&2; exit 1; }
  rascal_set_kv "$RASCAL_CONF" ALLOW_DFS experimental
  rascal_load_conf
  rascal_dfs_publish
  say "ALLOW_DFS=experimental for this test (restored by disarm/recover). The panel additionally needs WIFI_DFS_EXPERIMENTAL=true to offer DFS networks."
}

switch_ch() {
  local ch="${1:-100}"
  armed || { echo "arm first: $0 arm 15" >&2; exit 1; }
  rascal_ap_channel_allowed "$ch" a || { echo "not allowed: $AP_DENY_REASON" >&2; exit 1; }
  say "switching AP to DFS channel $ch — local Wi-Fi disappears for COUNTRY_UPDATE + CAC (~$(rascal_ap_start_wait_for "$ch" a) s max)"
  rascal_wpa disconnect >/dev/null 2>&1 || true
  if "$HELPER" --timeout "$(( $(rascal_ap_start_wait_for "$ch" a) + 90 ))" ap-set-channel "$ch" a 1800; then
    rascal_ap_health || true
    say "AP-ENABLED on channel ${H_CHANNEL:-?} — the DFS AP started on this hardware (phases: $(rascal_get_kv "$AP_START_STATUS" PHASES))"
  else
    say "DFS AP start FAILED: $(rascal_get_kv "$AP_START_STATUS" FAIL) (phases: $(rascal_get_kv "$AP_START_STATUS" PHASES)); AP is on channel $(rascal_iw_channel "$AP_IF"). Diagnostics: $DIAG_DIR"
  fi
}

status() {
  systemctl list-timers "$UNIT.timer" --no-pager 2>/dev/null | sed -n '1,2p' || true
  "$(dirname "$COMMON")/rascal-network-guard" status || true
  echo "hostapd: $(hostapd_cli -i "$AP_IF" status 2>/dev/null | grep -E '^(state|channel|freq)=' | tr '\n' ' ')"
  echo "last AP start: $(tr '\n' ' ' < "$AP_START_STATUS" 2>/dev/null || echo none)"
  echo "DFS policy: $(tr '\n' ' ' < "$DFS_STATUS_FILE" 2>/dev/null || echo none)"
  rascal_reg_info; echo "regulatory: global=${REG_GLOBAL:-?} ${REG_GLOBAL_DFS:-} phy=${REG_PHY:--} ${REG_PHY_DFS:-}"
  echo "AP radio channel: $(rascal_iw_channel "$AP_IF")   station: $(rascal_sta_channel || echo 'not connected')"
  journalctl -u "$AP_SERVICE" -t hostapd --since "-15min" --no-pager 2>/dev/null | grep -E 'DFS-|AP-ENABLED|AP-DISABLED|RADAR|COUNTRY|state' | tail -n 15 || true
}

restore_allow_dfs() { # stamp
  local b="$TEST_DIR/$1/helper.conf" v
  [[ -f "$b" ]] || return 0
  v="$(rascal_get_kv "$b" ALLOW_DFS)"
  rascal_set_kv "$RASCAL_CONF" ALLOW_DFS "${v:-__DELETE__}"
  ALLOW_DFS=false; ALLOW_DFS_LEGACY_AUTO=""   # defaults before re-reading the restored file
}

disarm() {
  local stamp; stamp="$(latest_stamp)"
  systemctl stop "$UNIT.timer" 2>/dev/null || true
  systemctl reset-failed "$UNIT.service" "$UNIT.timer" 2>/dev/null || true
  if [[ "${1:-}" != "--keep-dfs" && -n "$stamp" ]]; then restore_allow_dfs "$stamp"; rascal_load_conf; rascal_dfs_publish; fi
  say "DISARMED: test result kept (no automatic recovery); ALLOW_DFS=$(rascal_get_kv "$RASCAL_CONF" ALLOW_DFS)"
}

recover() {
  local stamp="${1:-}"
  [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}$ && -d "$TEST_DIR/$stamp" ]] || { say "recover: unknown backup '$stamp'"; exit 1; }
  rascal_lock 120 "dfs-hwtest recover" || say "recover: network lock busy ($LOCK_HOLDER) — continuing to restore local access"
  say "RECOVERY: restoring the configuration from before the DFS test ($stamp)"
  rascal_diag_collect "dfs-hwtest-recovery" >/dev/null || true
  rascal_wpa disconnect >/dev/null 2>&1 || true
  restore_allow_dfs "$stamp"; rascal_load_conf
  cp -p "$TEST_DIR/$stamp/hostapd-ap0.conf" "$HOSTAPD_CONF"
  cp -p "$TEST_DIR/$stamp/wpa-wlan0.conf" "$WPA_CONF"
  local ch hw; ch="$(rascal_get_kv "$HOSTAPD_CONF" channel)"; hw="$(rascal_get_kv "$HOSTAPD_CONF" hw_mode)"
  if ! rascal_ap_channel_allowed "${ch:-0}" "${hw:-g}"; then rascal_safe_channel; ch="$SAFE_CH"; hw="$SAFE_HW"; rascal_apply_channel "$ch" "$hw"; fi
  rascal_override_write "$ch" "$hw" 900
  rascal_ap_restart_tracked "$ch" || rascal_ap_recover || true
  rascal_wpa reconfigure >/dev/null 2>&1 || true
  rascal_wpa reconnect >/dev/null 2>&1 || true
  if rascal_wait_ap_healthy $(( $(rascal_ap_start_wait) + 30 )); then
    rascal_override_clear
    say "RECOVERY: local access restored on channel ${H_CHANNEL:-?}"
  else
    say "RECOVERY: AP still unhealthy (${H_ISSUES% }); the network guard keeps trying"
  fi
  rascal_dfs_publish
}

case "$cmd" in
  preflight) preflight "${1:-100}" ;;
  arm) arm "${1:-15}" ;;
  enable-dfs) enable_dfs ;;
  switch) switch_ch "${1:-100}" ;;
  status) status ;;
  collect) echo "diag=$(rascal_diag_collect dfs-hwtest-manual)" ;;
  disarm) disarm "${1:-}" ;;
  recover) recover "${1:-}" ;;
  *) sed -n '2,13p' "$SELF"; exit 1 ;;
esac
