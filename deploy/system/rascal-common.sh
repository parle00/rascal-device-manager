# shellcheck shell=bash
# =============================================================================
# rascal-common.sh — shared root-only functions
#
# Installed to /usr/local/lib/rascal-device-manager/rascal-common.sh (root:root 0644) and
# sourced by:
#   * rascal-helper           (privileged helper used by the panel through sudo)
#   * rascal-network-guard    (independent rollback / AP watchdog, systemd timer)
#   * rascal-ap-setup.sh      (ExecStartPre of rascal-ap.service: channel decision)
#   * rascal-ap-ready.sh      (ExecStartPost of rascal-ap.service: AP address)
#
# Never executes caller-provided text. Configuration comes from helper.conf (KEY=VALUE,
# validated, not sourced).
# =============================================================================

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C

RASCAL_CONF=/etc/rascal-device-manager/helper.conf

# ---- defaults (override in helper.conf) ---------------------------------------
WIFI_IF=wlan0
AP_IF=ap0
AP_SERVICE=rascal-ap.service
DHCP_SERVICE=rascal-dhcp.service
WIFI_SERVICE=netplan-wpa-wlan0.service
HOSTAPD_CONF=/etc/rascal-device-manager/hostapd-ap0.conf
DNSMASQ_CONF=/etc/rascal-device-manager/dnsmasq-ap0.conf
WPA_CONF=/etc/rascal-device-manager/wpa-wlan0.conf
WPA_CTRL=/run/wpa_supplicant
AP_ADDRESS=192.168.1.1/24
AP_READY_SCRIPT=/usr/local/bin/rascal-ap-ready.sh
DEFAULT_CHANNEL=6
DEFAULT_HW_MODE=g
# At boot only: how long the AP setup waits for wlan0 to associate before falling back.
STA_WAIT_SECONDS=10
# How the AP follows a new channel: "restart" (proven) or "csa" (hostapd CHAN_SWITCH, falls back
# to restart when it does not take effect). Band changes always restart.
AP_CHANNEL_SWITCH=restart
# Channel drift (hostapd config/state ≠ physical channel) must persist this long before the guard
# syncs the configuration. Drift never causes a restart.
DRIFT_DEBOUNCE_SECONDS=60
# Recovery restarts: minimum gap, and the gap after RECOVERY_MAX_QUICK consecutive failures.
RECOVERY_MIN_INTERVAL=120
RECOVERY_BACKOFF=600
RECOVERY_MAX_QUICK=3
ALLOW_CHANGES=false

# ---- root-owned state -----------------------------------------------------------
# /run is tmpfs: an override never survives a reboot, so a normal boot is never forced.
RUN_DIR=/run/rascal-helper
STATE_DIR=/var/lib/rascal-helper
BACKUP_DIR=$STATE_DIR/backups
OVERRIDE_FILE=$RUN_DIR/ap-channel.override
CHANNEL_STATE_FILE=$RUN_DIR/ap-channel.state
TXN_FILE=$STATE_DIR/transaction
DEFAULT_CHANNEL_FILE=$STATE_DIR/ap-default-channel
# One lock for every network change: helper mutations, guard actions, AP start-up script.
NETWORK_LOCK=$RUN_DIR/network.lock
GUARD_STATE_FILE=$RUN_DIR/guard.state
DRIFT_FILE=$RUN_DIR/channel-drift
RECOVERY_FILE=$RUN_DIR/guard.recovery

# --- time ---------------------------------------------------------------------------
# The device has no RTC: the wall clock jumps when NTP syncs. Every deadline/expiry here uses
# seconds since boot (/proc/uptime) together with the kernel boot id.
rascal_uptime() { cut -d. -f1 /proc/uptime; }
rascal_boot_id() { cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo unknown; }

rascal_log() {
  logger -t "${RASCAL_TAG:-rascal-network}" -- "$*" 2>/dev/null || true
  echo "$*" >&2
}

rascal_die() { rascal_log "error: $*"; exit 2; }

rascal_is_int() { [[ "${1:-}" =~ ^[0-9]{1,5}$ ]]; }

rascal_valid_channel() {
  local ch="$1" hw="$2"
  rascal_is_int "$ch" || return 1
  case "$hw" in
    g) (( ch >= 1 && ch <= 13 )) ;;
    a) [[ " 36 40 44 48 149 153 157 161 165 " == *" $ch "* ]] ;;
    *) return 1 ;;
  esac
}

# --- configuration ------------------------------------------------------------------
rascal_load_conf() {
  [[ -r "$RASCAL_CONF" ]] || return 0
  [[ "$(stat -c '%u' "$RASCAL_CONF")" == "0" ]] || rascal_die "$RASCAL_CONF must be owned by root"
  local key value
  while IFS='=' read -r key value; do
    [[ "$key" =~ ^[A-Z_]+$ ]] || continue
    value="${value%\"}"; value="${value#\"}"
    case "$key" in
      WIFI_IF|AP_IF) [[ "$value" =~ ^[a-zA-Z0-9_.-]{1,15}$ ]] && printf -v "$key" '%s' "$value" ;;
      AP_SERVICE|DHCP_SERVICE|WIFI_SERVICE) [[ "$value" =~ ^[a-zA-Z0-9@_.-]+\.service$ ]] && printf -v "$key" '%s' "$value" ;;
      HOSTAPD_CONF|DNSMASQ_CONF|WPA_CONF) [[ "$value" =~ ^/etc/rascal-device-manager/[a-zA-Z0-9_.-]+$ ]] && printf -v "$key" '%s' "$value" ;;
      WPA_CTRL) [[ "$value" =~ ^/run/[a-zA-Z0-9_./-]+$ ]] && WPA_CTRL="$value" ;;
      AP_ADDRESS) [[ "$value" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] && AP_ADDRESS="$value" ;;
      AP_READY_SCRIPT) [[ "$value" =~ ^/usr/local/(s)?bin/[a-zA-Z0-9_.-]+$ ]] && AP_READY_SCRIPT="$value" ;;
      DEFAULT_CHANNEL|STA_WAIT_SECONDS|DRIFT_DEBOUNCE_SECONDS|RECOVERY_MIN_INTERVAL|RECOVERY_BACKOFF|RECOVERY_MAX_QUICK) rascal_is_int "$value" && printf -v "$key" '%s' "$value" ;;
      AP_CHANNEL_SWITCH) [[ "$value" == "restart" || "$value" == "csa" ]] && AP_CHANNEL_SWITCH="$value" ;;
      DEFAULT_HW_MODE) [[ "$value" =~ ^[ga]$ ]] && DEFAULT_HW_MODE="$value" ;;
      ALLOW_CHANGES) [[ "$value" == "true" || "$value" == "false" ]] && ALLOW_CHANGES="$value" ;;
    esac
  done < <(grep -E '^[A-Z_]+=' "$RASCAL_CONF" || true)
}

rascal_need_changes() {
  [[ "$ALLOW_CHANGES" == "true" ]] || rascal_die "system changes are disabled (set ALLOW_CHANGES=true in $RASCAL_CONF)"
}

# --- files ------------------------------------------------------------------------------
# A file we trust: regular, not a symlink, owned by root, not group/world writable.
rascal_trusted_file() {
  local f="$1" mode
  [[ -f "$f" && ! -L "$f" ]] || return 1
  [[ "$(stat -c '%u' "$f")" == "0" ]] || return 1
  mode="$(stat -c '%a' "$f")"
  (( (8#$mode & 8#022) == 0 ))
}

rascal_ensure_dirs() {
  install -d -m 0755 -o root -g root "$RUN_DIR"
  install -d -m 0700 -o root -g root "$STATE_DIR" "$BACKUP_DIR"
}

# Exclusive network lock on fd 8. $1 = seconds to wait (0 = fail immediately if busy).
rascal_lock() {
  rascal_ensure_dirs
  exec 8>"$NETWORK_LOCK"
  if [[ "${1:-60}" == "0" ]]; then flock -n 8; else flock -w "${1:-60}" 8; fi
}

# Replace (or append) KEY=VALUE; "__DELETE__" removes the key. Values go through the
# environment, so awk never interprets escape sequences.
rascal_set_kv() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp "${file}.XXXXXX")"
  K="$key" V="$value" awk '
    BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"]; done = 0 }
    index($0, k "=") == 1 { if (!done && v != "__DELETE__") print k "=" v; done = 1; next }
    { print }
    END { if (!done && v != "__DELETE__") print k "=" v }
  ' "$file" > "$tmp"
  chmod --reference="$file" "$tmp"
  chown --reference="$file" "$tmp"
  mv -f "$tmp" "$file"
}

rascal_get_kv() { grep -E "^$2=" "$1" 2>/dev/null | head -n1 | cut -d= -f2- || true; }

# Writes KEY=VALUE pairs atomically (root 0644 in RUN_DIR / 0600 in STATE_DIR).
rascal_write_kv_file() {
  local file="$1" mode="$2" tmp; shift 2
  tmp="$(mktemp "${file}.XXXXXX")"
  printf '%s\n' "$@" > "$tmp"
  chmod "$mode" "$tmp"
  chown root:root "$tmp"
  mv -f "$tmp" "$file"
}

# --- wpa_supplicant -------------------------------------------------------------------------
rascal_wpa() { wpa_cli -p "$WPA_CTRL" -i "$WIFI_IF" "$@"; }

rascal_wpa_ok() {
  local out
  out="$(rascal_wpa "$@" | tail -n1)"
  [[ "$out" == "OK" ]] || rascal_die "wpa_cli $1 failed: $out"
}

# --- channels ----------------------------------------------------------------------------------
# Physical channel of an interface (iw), empty if none.
rascal_iw_channel() { { iw dev "$1" info 2>/dev/null || true; } | awk '$1 == "channel" { print $2; exit }'; }

# Channel of wlan0 if it is associated right now.
rascal_sta_channel() {
  rascal_wpa status 2>/dev/null | grep -q '^wpa_state=COMPLETED' || return 1
  local ch; ch="$(rascal_iw_channel "$WIFI_IF")"
  [[ -n "$ch" ]] || return 1
  echo "$ch"
}

rascal_hw_for_channel() { if (( $1 > 14 )); then echo a; else echo g; fi; }

rascal_override_write() { # channel hw ttl_seconds   (expiry on the monotonic clock)
  rascal_ensure_dirs
  rascal_write_kv_file "$OVERRIDE_FILE" 0644 "CHANNEL=$1" "HW_MODE=$2" "BOOT_ID=$(rascal_boot_id)" "EXPIRES_MONO=$(( $(rascal_uptime) + $3 ))"
}

# Sets OV_CHANNEL / OV_HW_MODE if a valid, unexpired, root-owned override of this boot exists.
rascal_override_read() {
  rascal_trusted_file "$OVERRIDE_FILE" || return 1
  local ch hw exp boot
  ch="$(rascal_get_kv "$OVERRIDE_FILE" CHANNEL)"; hw="$(rascal_get_kv "$OVERRIDE_FILE" HW_MODE)"
  exp="$(rascal_get_kv "$OVERRIDE_FILE" EXPIRES_MONO)"; boot="$(rascal_get_kv "$OVERRIDE_FILE" BOOT_ID)"
  [[ "$boot" == "$(rascal_boot_id)" ]] || return 1
  [[ "$exp" =~ ^[0-9]+$ ]] && (( exp > $(rascal_uptime) )) || return 1
  rascal_valid_channel "$ch" "$hw" || return 1
  OV_CHANNEL="$ch"; OV_HW_MODE="$hw"
}

rascal_override_clear() { rm -f "$OVERRIDE_FILE"; }

rascal_apply_channel() { # channel hw → managed hostapd config
  [[ -f "$HOSTAPD_CONF" && ! -L "$HOSTAPD_CONF" ]] || rascal_die "managed hostapd config $HOSTAPD_CONF not found"
  rascal_set_kv "$HOSTAPD_CONF" channel "$1"
  rascal_set_kv "$HOSTAPD_CONF" hw_mode "$2"
}

# --- AP health ------------------------------------------------------------------------------------
# Sets H_SERVICE H_BROADCAST H_IP H_DHCP H_CHANNEL (physical, iw) H_HOSTAPD_CHANNEL H_CONF_CHANNEL
# H_DRIFT H_ISSUES. Returns 0 when local access works. Channel drift is reported (H_DRIFT=1) but
# is NOT a failure: the radio is authoritative and the AP keeps broadcasting.
rascal_ap_health() {
  H_SERVICE=0; H_BROADCAST=0; H_IP=0; H_DHCP=0; H_DRIFT=0; H_ISSUES=""
  local hstatus
  systemctl is-active --quiet "$AP_SERVICE" && H_SERVICE=1
  hstatus="$(hostapd_cli -i "$AP_IF" status 2>/dev/null || true)"
  H_HOSTAPD_CHANNEL="$(printf '%s\n' "$hstatus" | awk -F= '$1 == "channel" { print $2; exit }')"
  if printf '%s\n' "$hstatus" | grep -q '^state=ENABLED'; then H_BROADCAST=1
  elif iw dev "$AP_IF" info 2>/dev/null | grep -q 'type AP' && [[ -n "$(rascal_iw_channel "$AP_IF")" ]]; then H_BROADCAST=1
  fi
  ip -4 -o addr show dev "$AP_IF" 2>/dev/null | grep -qw "inet $AP_ADDRESS" && H_IP=1
  systemctl is-active --quiet "$DHCP_SERVICE" && H_DHCP=1
  H_CHANNEL="$(rascal_iw_channel "$AP_IF")"
  H_CONF_CHANNEL="$(rascal_get_kv "$HOSTAPD_CONF" channel)"
  if [[ -n "$H_CHANNEL" ]] && { [[ -n "$H_CONF_CHANNEL" && "$H_CONF_CHANNEL" != "$H_CHANNEL" ]] || [[ -n "$H_HOSTAPD_CHANNEL" && "$H_HOSTAPD_CHANNEL" != "$H_CHANNEL" ]]; }; then H_DRIFT=1; fi
  (( H_SERVICE )) || H_ISSUES+="service-inactive "
  (( H_BROADCAST )) || H_ISSUES+="not-broadcasting "
  (( H_IP )) || H_ISSUES+="no-ap-address "
  (( H_DHCP )) || H_ISSUES+="dhcp-inactive "
  (( H_SERVICE && H_BROADCAST && H_IP && H_DHCP ))
}

rascal_wait_ap_healthy() { # timeout_seconds [expected_channel]
  local i
  for (( i = 0; i < $1; i++ )); do
    if rascal_ap_health && { [[ -z "${2:-}" ]] || [[ "$H_CHANNEL" == "$2" ]]; }; then return 0; fi
    sleep 1
  done
  return 1
}

rascal_guard_state() { # state detail
  rascal_ensure_dirs
  rascal_write_kv_file "$GUARD_STATE_FILE" 0644 "STATE=$1" "DETAIL=$2" "AT_MONO=$(rascal_uptime)" "CHANNEL=${H_CHANNEL:-}"
}

rascal_freq_for() { # channel hw
  if [[ "$2" == "a" ]]; then echo $(( 5000 + 5 * $1 )); elif (( $1 == 14 )); then echo 2484; else echo $(( 2407 + 5 * $1 )); fi
}

# Writes the PHYSICAL channel into hostapd-ap0.conf and the state file. No restart: the AP is
# already broadcasting on that channel; this only makes the next start and the reports consistent.
rascal_sync_channel_config() {
  [[ -n "${H_CHANNEL:-}" ]] || return 1
  local hw; hw="$(rascal_hw_for_channel "$H_CHANNEL")"
  rascal_valid_channel "$H_CHANNEL" "$hw" || return 1
  rascal_apply_channel "$H_CHANNEL" "$hw"
  rascal_write_kv_file "$CHANNEL_STATE_FILE" 0644 "CHANNEL=$H_CHANNEL" "HW_MODE=$hw" "SOURCE=sync" "AT_MONO=$(rascal_uptime)"
  rascal_log "channel drift synced: hostapd-ap0.conf channel ${H_CONF_CHANNEL:-?} → $H_CHANNEL (physical), hostapd reported ${H_HOSTAPD_CHANNEL:-?}; no restart"
}

# Tries hostapd CSA (same band only). Returns 0 only if iw confirms the new channel.
rascal_try_csa() { # channel hw
  [[ "$AP_CHANNEL_SWITCH" == "csa" ]] || return 1
  local cur; cur="$(rascal_iw_channel "$AP_IF")"
  [[ -n "$cur" && "$(rascal_hw_for_channel "$cur")" == "$2" ]] || return 1
  hostapd_cli -i "$AP_IF" chan_switch 5 "$(rascal_freq_for "$1" "$2")" >/dev/null 2>&1 || return 1
  local i
  for (( i = 0; i < 10; i++ )); do
    sleep 1
    [[ "$(rascal_iw_channel "$AP_IF")" == "$1" ]] && { rascal_log "CSA to channel $1 succeeded"; return 0; }
  done
  rascal_log "CSA to channel $1 did not take effect; falling back to restart"
  return 1
}

# "Restore local access": restart AP, ensure the AP address, restart DHCP, verify.
rascal_ap_recover() {
  rascal_ap_health && return 0
  rascal_log "AP unhealthy (${H_ISSUES% }), recovering"
  systemctl restart "$AP_SERVICE" || true
  local i
  for (( i = 0; i < 20; i++ )); do rascal_ap_health || true; (( H_BROADCAST )) && break; sleep 1; done
  if ! (( H_IP )); then
    if [[ -x "$AP_READY_SCRIPT" ]]; then timeout 30 "$AP_READY_SCRIPT" || true; fi
    rascal_ap_health || true
    if ! (( H_IP )); then
      ip link set "$AP_IF" up 2>/dev/null || true
      ip addr replace "$AP_ADDRESS" dev "$AP_IF" || true
    fi
  fi
  systemctl restart "$DHCP_SERVICE" || true
  rascal_wait_ap_healthy 15
}

# --- transactions (survive app crashes and reboots) -------------------------------------------
# A transaction records the boot id + a deadline in seconds since boot. A transaction of an
# earlier boot (power loss / reboot mid-change) is always rolled back.
rascal_txn_read() {
  rascal_trusted_file "$TXN_FILE" || return 1
  TXN_KIND="$(rascal_get_kv "$TXN_FILE" KIND)"
  TXN_ID="$(rascal_get_kv "$TXN_FILE" ID)"
  TXN_BOOT_ID="$(rascal_get_kv "$TXN_FILE" BOOT_ID)"
  TXN_DEADLINE="$(rascal_get_kv "$TXN_FILE" DEADLINE_MONO)"
  TXN_WIFI_BACKUP="$(rascal_get_kv "$TXN_FILE" WIFI_BACKUP)"
  TXN_AP_BACKUP="$(rascal_get_kv "$TXN_FILE" AP_BACKUP)"
  TXN_PREV_CHANNEL="$(rascal_get_kv "$TXN_FILE" PREV_CHANNEL)"
  TXN_PREV_HW_MODE="$(rascal_get_kv "$TXN_FILE" PREV_HW_MODE)"
  TXN_ATTEMPTS="$(rascal_get_kv "$TXN_FILE" ATTEMPTS)"
  [[ "$TXN_DEADLINE" =~ ^[0-9]+$ ]] || TXN_DEADLINE=0
  [[ "$TXN_ATTEMPTS" =~ ^[0-9]+$ ]] || TXN_ATTEMPTS=0
  TXN_FROM_PREVIOUS_BOOT=0
  [[ "$TXN_BOOT_ID" == "$(rascal_boot_id)" ]] || TXN_FROM_PREVIOUS_BOOT=1
  TXN_REMAINING=0
  (( TXN_FROM_PREVIOUS_BOOT )) || TXN_REMAINING=$(( TXN_DEADLINE - $(rascal_uptime) ))
  (( TXN_REMAINING > 0 )) || TXN_REMAINING=0
  [[ -n "$TXN_KIND" && -n "$TXN_ID" ]]
}

rascal_txn_expired() { (( TXN_FROM_PREVIOUS_BOOT || TXN_REMAINING <= 0 )); }

rascal_txn_write() { # kind id deadline_mono wifi_backup ap_backup prev_channel prev_hw attempts [boot_id]
  rascal_ensure_dirs
  rascal_write_kv_file "$TXN_FILE" 0600 "KIND=$1" "ID=$2" "BOOT_ID=${9:-$(rascal_boot_id)}" "DEADLINE_MONO=$3" "WIFI_BACKUP=$4" "AP_BACKUP=$5" "PREV_CHANNEL=$6" "PREV_HW_MODE=$7" "ATTEMPTS=$8"
}

rascal_txn_clear() { rm -f "$TXN_FILE"; }

# --- rollback (guard + helper txn-rollback share this) ------------------------------------------
rascal_rollback() {
  local reason="$1"
  rascal_txn_read || { rascal_log "rollback: no open transaction"; return 0; }
  rascal_log "rollback of $TXN_KIND $TXN_ID started ($reason, attempt $(( TXN_ATTEMPTS + 1 )))"

  if [[ "$TXN_KIND" == "wifi.connect" ]]; then
    rascal_wpa disconnect >/dev/null 2>&1 || true
    ip -4 addr flush dev "$WIFI_IF" scope global 2>/dev/null || true
    if [[ "$TXN_WIFI_BACKUP" =~ ^[0-9]{8}T[0-9]{6}$ && -f "$BACKUP_DIR/$TXN_WIFI_BACKUP.wpa.conf" ]]; then
      cp -p "$BACKUP_DIR/$TXN_WIFI_BACKUP.wpa.conf" "$WPA_CONF"
    fi
    rascal_wpa reconfigure >/dev/null 2>&1 || systemctl restart "$WIFI_SERVICE" || true
  fi

  if [[ "$TXN_KIND" == "ap.config" && "$TXN_AP_BACKUP" =~ ^[0-9]{8}T[0-9]{6}$ && -f "$BACKUP_DIR/$TXN_AP_BACKUP.hostapd.conf" ]]; then
    cp -p "$BACKUP_DIR/$TXN_AP_BACKUP.hostapd.conf" "$HOSTAPD_CONF"
    [[ -f "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf" ]] && cp -p "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf" "$DNSMASQ_CONF"
  fi

  if rascal_valid_channel "$TXN_PREV_CHANNEL" "$TXN_PREV_HW_MODE"; then
    rascal_override_write "$TXN_PREV_CHANNEL" "$TXN_PREV_HW_MODE" 300
    rascal_apply_channel "$TXN_PREV_CHANNEL" "$TXN_PREV_HW_MODE"
  fi
  systemctl restart "$AP_SERVICE" || true
  rascal_ap_recover || true

  # Only now let wlan0 reconnect: the AP is back on the previous channel.
  [[ "$TXN_KIND" == "wifi.connect" ]] && { rascal_wpa reconnect >/dev/null 2>&1 || true; }

  if rascal_wait_ap_healthy 20; then
    # The station may re-associate a little later; if it does, the radio follows it. Report and
    # sync the configuration so hostapd-ap0.conf / state match the physical channel.
    if [[ "$TXN_KIND" == "wifi.connect" ]]; then
      local i
      for (( i = 0; i < 30; i++ )); do rascal_sta_channel >/dev/null && break; sleep 1; done
      rascal_ap_health || true
    fi
    (( H_DRIFT )) && rascal_sync_channel_config || true
    rascal_override_clear
    rascal_txn_clear
    if sta="$(rascal_sta_channel)"; then
      rascal_log "rollback of $TXN_KIND $TXN_ID completed and verified (AP radio channel ${H_CHANNEL:-?}, station on channel $sta)"
    else
      rascal_log "rollback of $TXN_KIND $TXN_ID completed and verified (AP radio channel ${H_CHANNEL:-?}, no station connection)"
    fi
    return 0
  fi
  rascal_txn_write "$TXN_KIND" "$TXN_ID" "$TXN_DEADLINE" "${TXN_WIFI_BACKUP:--}" "${TXN_AP_BACKUP:--}" "${TXN_PREV_CHANNEL:--}" "${TXN_PREV_HW_MODE:--}" "$(( TXN_ATTEMPTS + 1 ))" "$TXN_BOOT_ID"
  rascal_log "rollback of $TXN_KIND $TXN_ID NOT verified: ${H_ISSUES% } — will retry"
  return 1
}
