#!/usr/bin/env bash
# =============================================================================
# rascal-ap-setup.sh — ExecStartPre of rascal-ap.service (REFERENCE IMPLEMENTATION)
#
# Prepares ap0 and decides the AP channel. Compare with your current
# /usr/local/bin/rascal-ap-setup.sh and merge (see deploy/MIGRATION-1.1.md).
#
# Channel precedence:
#   1. explicit override  — written by rascal-helper only for a panel-requested change
#                           (/run/rascal-helper/ap-channel.override, root-owned; expiry in seconds
#                           since boot + boot id, so NTP jumps don't matter; /run is tmpfs)
#   2. station channel    — wlan0 associated right now (real channel from iw);
#                           at boot, wait up to STA_WAIT_SECONDS for wlan0 to associate
#   3. saved default      — last channel explicitly chosen in the panel's AP settings
#   4. DEFAULT_CHANNEL    — 6 (2.4 GHz): standalone AP without external Wi-Fi
# =============================================================================
set -euo pipefail
source /usr/local/lib/rascal-device-manager/rascal-common.sh
RASCAL_TAG=rascal-ap-setup
rascal_load_conf
rascal_ensure_dirs

# 1. Make sure the virtual AP interface exists on the single radio.
if ! iw dev "$AP_IF" info >/dev/null 2>&1; then
  iw dev "$WIFI_IF" interface add "$AP_IF" type __ap
  rascal_log "created $AP_IF on top of $WIFI_IF"
fi

# 2. Decide the channel.
source_=default
channel="$DEFAULT_CHANNEL"
hw="$DEFAULT_HW_MODE"
uptime_s="$(rascal_uptime)"

if rascal_override_read; then
  channel="$OV_CHANNEL"; hw="$OV_HW_MODE"; source_=override
else
  sta=""
  if sta="$(rascal_sta_channel)"; then :
  elif (( uptime_s < 180 && STA_WAIT_SECONDS > 0 )); then
    # Normal boot: give wlan0 a moment to join a saved network so AP and STA agree.
    for (( i = 0; i < STA_WAIT_SECONDS; i++ )); do
      sleep 1
      if sta="$(rascal_sta_channel)"; then break; fi
    done
  fi
  if [[ -n "$sta" ]] && rascal_valid_channel "$sta" "$(rascal_hw_for_channel "$sta")"; then
    channel="$sta"; hw="$(rascal_hw_for_channel "$sta")"; source_=sta
  elif rascal_trusted_file "$DEFAULT_CHANNEL_FILE"; then
    c="$(rascal_get_kv "$DEFAULT_CHANNEL_FILE" CHANNEL)"; h="$(rascal_get_kv "$DEFAULT_CHANNEL_FILE" HW_MODE)"
    if rascal_valid_channel "$c" "$h"; then channel="$c"; hw="$h"; source_=saved-default; fi
  fi
fi

rascal_valid_channel "$channel" "$hw" || { channel=6; hw=g; source_=fallback; }
# Hardware/regulatory check (DFS: radar offload, DFS state, CAC limit, country code). Never force a
# channel the AP may not use — local access matters more than following the station.
if ! rascal_ap_channel_allowed "$channel" "$hw"; then
  rascal_log "channel $channel ($hw) not allowed for the AP: $AP_DENY_REASON — using channel $DEFAULT_CHANNEL"
  channel="$DEFAULT_CHANNEL"; hw="$DEFAULT_HW_MODE"; source_=fallback
fi
rascal_apply_channel "$channel" "$hw"
rascal_write_kv_file "$CHANNEL_STATE_FILE" 0644 "CHANNEL=$channel" "HW_MODE=$hw" "SOURCE=$source_" "AT_MONO=$uptime_s"
# A fresh start makes the configuration authoritative again: forget any pending drift.
rm -f "$DRIFT_FILE"
rascal_log "AP channel $channel (hw_mode=$hw) source=$source_"
