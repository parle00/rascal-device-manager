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
# The local AP network lives in ONE file shared with the panel: AP_NETWORK_CONF (see
# rascal_load_ap_network). These are the defaults for new installations (1.1.4).
AP_NETWORK_CONF=/etc/rascal-device-manager/ap-network.conf
AP_ADDRESS=192.168.50.1/24
AP_DHCP_START=192.168.50.10
AP_DHCP_END=192.168.50.200
AP_NETWORK_SOURCE=default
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
# DFS (radar) channels for the AP. 1.1.3: EXPERIMENTAL and OFF by default. On the Raspberry Pi 4
# (BCM4345/6, brcmfmac 7.45.265, hostapd 2.11) DFS_OFFLOAD is advertised, yet hostapd stayed in
# COUNTRY_UPDATE and never completed a CAC. false = never; experimental = only with DFS_OFFLOAD, a
# consistent regulatory domain (global = country_code, DFS region set, not 98), not quarantined.
# The 1.1.2 value "auto" is treated as false.
ALLOW_DFS=false
# Channels whose Channel Availability Check is longer than this are refused (weather radar: 600 s).
DFS_MAX_CAC_SECONDS=120
# hostapd phase budgets (seconds): COUNTRY_UPDATE, reaching AP-ENABLED (non-DFS), CAC margin.
COUNTRY_UPDATE_TIMEOUT=20
AP_ENABLE_TIMEOUT=25
CAC_MARGIN_SECONDS=15
# A DFS channel whose AP start failed is quarantined: base duration, ×4 per repeat, max 24 h.
DFS_QUARANTINE_SECONDS=3600
# During DFS attempts: raise hostapd's log level and capture `iw event` for the diagnostic bundle.
DFS_DEBUG=true
# Longest wait for the network lock (helper commands wait less when their own deadline is short).
HELPER_LOCK_WAIT=60
# Upper bound for one independent rollback (guard).
ROLLBACK_MAX_SECONDS=300
# 1.1.4: a transaction whose rollback could not be verified is retried at most this many times
# (at least ROLLBACK_RETRY_INTERVAL seconds apart). Then it is closed as FAILED (terminal): the
# record is kept in /var/lib/rascal-helper/transaction.failed and the guard stops intervening.
ROLLBACK_MAX_ATTEMPTS=3
ROLLBACK_RETRY_INTERVAL=120
# Time sync (chrony): minimum gap between bursts and between chrony restarts (seconds since boot).
TIME_BURST_MIN_INTERVAL=60
TIME_RESTART_MIN_INTERVAL=1800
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
TXN_STATUS_FILE=$RUN_DIR/transaction.status
TIME_STATE_FILE=$RUN_DIR/time-sync.state
# 1.1.3
LOCK_OWNER_FILE=$RUN_DIR/network.lock.owner
AP_START_STATUS=$RUN_DIR/ap-start.status
START_FAIL_FILE=$RUN_DIR/ap-start-failures
DFS_STATUS_FILE=$RUN_DIR/dfs.status
ROLLBACK_STATUS_FILE=$RUN_DIR/rollback.status
IW_EVENTS_FILE=$RUN_DIR/iw-events.log
QUARANTINE_FILE=$STATE_DIR/dfs-quarantine
LAST_GOOD_FILE=$STATE_DIR/ap-last-good
DFS_VERIFIED_FILE=$STATE_DIR/dfs-verified
DIAG_DIR=$STATE_DIR/diag
# 1.1.4
TXN_FAILED_FILE=$STATE_DIR/transaction.failed
WIFI_MGR_STATUS_FILE=$RUN_DIR/wifi-manager.status
# AP network migration in progress: the old address is kept on ap0 until it is confirmed.
AP_NET_TRANSITION_FILE=$RUN_DIR/ap-network.transition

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

# Syntactic channel check only (valid 20 MHz channel numbers). Whether the AP may actually use a
# channel is decided from the hardware/regulatory data by rascal_ap_channel_allowed.
rascal_valid_channel() {
  local ch="$1" hw="$2"
  rascal_is_int "$ch" || return 1
  case "$hw" in
    g) (( ch >= 1 && ch <= 13 )) ;;
    a) (( (ch >= 36 && ch <= 64) || (ch >= 100 && ch <= 144) || (ch >= 149 && ch <= 165) )) && (( ch % 4 == (ch >= 149 ? 1 : 0) )) ;;
    *) return 1 ;;
  esac
}

# --- configuration ------------------------------------------------------------------
rascal_load_conf() {
  [[ -r "$RASCAL_CONF" ]] || { rascal_load_ap_network; return 0; }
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
      AP_ADDRESS) [[ "$value" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] && { AP_ADDRESS="$value"; AP_NETWORK_SOURCE=helper.conf; } ;;  # legacy (pre-1.1.4)
      AP_READY_SCRIPT) [[ "$value" =~ ^/usr/local/(s)?bin/[a-zA-Z0-9_.-]+$ ]] && AP_READY_SCRIPT="$value" ;;
      DEFAULT_CHANNEL|STA_WAIT_SECONDS|DRIFT_DEBOUNCE_SECONDS|RECOVERY_MIN_INTERVAL|RECOVERY_BACKOFF|RECOVERY_MAX_QUICK|DFS_MAX_CAC_SECONDS|TIME_BURST_MIN_INTERVAL|TIME_RESTART_MIN_INTERVAL|COUNTRY_UPDATE_TIMEOUT|AP_ENABLE_TIMEOUT|CAC_MARGIN_SECONDS|DFS_QUARANTINE_SECONDS|HELPER_LOCK_WAIT|ROLLBACK_MAX_SECONDS|ROLLBACK_MAX_ATTEMPTS|ROLLBACK_RETRY_INTERVAL) rascal_is_int "$value" && printf -v "$key" '%s' "$value" ;;
      ALLOW_DFS)
        case "$value" in
          experimental|false) ALLOW_DFS="$value" ;;
          auto) ALLOW_DFS=false; ALLOW_DFS_LEGACY_AUTO=1 ;;  # 1.1.2 value: no longer enables DFS
        esac ;;
      DFS_DEBUG) [[ "$value" == "true" || "$value" == "false" ]] && DFS_DEBUG="$value" ;;
      AP_CHANNEL_SWITCH) [[ "$value" == "restart" || "$value" == "csa" ]] && AP_CHANNEL_SWITCH="$value" ;;
      DEFAULT_HW_MODE) [[ "$value" =~ ^[ga]$ ]] && DEFAULT_HW_MODE="$value" ;;
      ALLOW_CHANGES) [[ "$value" == "true" || "$value" == "false" ]] && ALLOW_CHANGES="$value" ;;
    esac
  done < <(grep -E '^[A-Z_]+=' "$RASCAL_CONF" || true)
  rascal_load_ap_network
}

# --- AP network (single source: ap-network.conf) ----------------------------------------------
rascal_ip_to_int() { local IFS=.; local a b c d; read -r a b c d <<<"$1"; echo $(( (a << 24) | (b << 16) | (c << 8) | d )); }
rascal_valid_ipv4() {
  [[ "${1:-}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  local o; for o in "${BASH_REMATCH[@]:1}"; do (( o <= 255 )) || return 1; done
}
rascal_ap_ip() { echo "${AP_ADDRESS%/*}"; }
rascal_ap_prefix() { echo "${AP_ADDRESS#*/}"; }
rascal_net_of() { # ip prefix → network as integer
  local m=$(( (0xFFFFFFFF << (32 - $2)) & 0xFFFFFFFF ))
  echo $(( $(rascal_ip_to_int "$1") & m ))
}
rascal_in_ap_subnet() { # ip
  rascal_valid_ipv4 "$1" || return 1
  [[ "$(rascal_net_of "$1" "$(rascal_ap_prefix)")" == "$(rascal_net_of "$(rascal_ap_ip)" "$(rascal_ap_prefix)")" ]]
}
rascal_subnets_overlap() { # ip1 prefix1 ip2 prefix2
  local p=$(( $2 < $4 ? $2 : $4 ))
  [[ "$(rascal_net_of "$1" "$p")" == "$(rascal_net_of "$3" "$p")" ]]
}

# Effective AP network: ap-network.conf (root-owned, shared with the panel) wins. Without it (a
# pre-1.1.4 installation that has not run update.sh yet) the legacy values are kept: helper.conf
# AP_ADDRESS, else the network of the managed dnsmasq range — never a silent switch to the new
# default subnet.
rascal_load_ap_network() {
  local k v start="" end=""
  if rascal_trusted_file "$AP_NETWORK_CONF"; then
    while IFS='=' read -r k v; do
      v="${v%\"}"; v="${v#\"}"
      case "$k" in
        AP_ADDRESS) [[ "$v" =~ ^[0-9.]+/[0-9]{1,2}$ ]] && rascal_valid_ipv4 "${v%/*}" && { AP_ADDRESS="$v"; AP_NETWORK_SOURCE=ap-network.conf; } ;;
        AP_DHCP_START) rascal_valid_ipv4 "$v" && start="$v" ;;
        AP_DHCP_END) rascal_valid_ipv4 "$v" && end="$v" ;;
      esac
    done < <(grep -E '^AP_(ADDRESS|DHCP_START|DHCP_END)=' "$AP_NETWORK_CONF" || true)
    local base="${AP_ADDRESS%/*}"; base="${base%.*}"
    AP_DHCP_START="${start:-$base.10}"; AP_DHCP_END="${end:-$base.200}"
    return 0
  fi
  if [[ "$AP_NETWORK_SOURCE" == "default" && -f "$DNSMASQ_CONF" ]]; then
    local range start; range="$(grep -E '^dhcp-range=' "$DNSMASQ_CONF" | head -n1 | cut -d= -f2-)"
    start="$(tr ',' '\n' <<<"$range" | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n1 || true)"
    if rascal_valid_ipv4 "$start"; then AP_ADDRESS="${start%.*}.1/24"; AP_NETWORK_SOURCE=dnsmasq-legacy; fi
  fi
  # DHCP range follows the address (.10–.200 of a /24) unless set explicitly in ap-network.conf.
  if [[ "$AP_NETWORK_SOURCE" != "default" ]]; then
    local base="${AP_ADDRESS%/*}"; base="${base%.*}"
    AP_DHCP_START="$base.10"; AP_DHCP_END="$base.200"
  fi
}

# Assigns the AP address to ap0 and removes any other global IPv4 address from it (an old one would
# otherwise linger after an AP network change). During a migration (AP_NET_TRANSITION_FILE) the old
# address stays until the change is confirmed, so existing sessions are not cut.
rascal_ap_assign_address() {
  ip link set "$AP_IF" up 2>/dev/null || true
  ip addr replace "$AP_ADDRESS" dev "$AP_IF" || return 1
  local keep="" a
  [[ -f "$AP_NET_TRANSITION_FILE" ]] && keep="$(rascal_get_kv "$AP_NET_TRANSITION_FILE" OLD_ADDRESS)"
  while read -r a; do
    [[ -z "$a" || "$a" == "$AP_ADDRESS" || "$a" == "$keep" ]] && continue
    ip addr del "$a" dev "$AP_IF" 2>/dev/null && rascal_log "removed stale address $a from $AP_IF (AP network is $AP_ADDRESS)"
  done < <(ip -4 -o addr show dev "$AP_IF" scope global 2>/dev/null | awk '{ print $4 }')
  return 0
}

# Does a dnsmasq configuration belong to the current AP network? (all addresses of dhcp-range,
# listen-address and dhcp-option inside the AP subnet). Used before restoring backups, so an old
# rollback record can never bring a previous subnet (e.g. 192.168.1.0/24) back.
rascal_dnsmasq_matches_ap_network() { # file
  local ip
  while read -r ip; do
    rascal_in_ap_subnet "$ip" || return 1
  done < <(grep -E '^(dhcp-range|listen-address|dhcp-option)=' "$1" 2>/dev/null | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}' | grep -vE '^255\.|^0\.0\.0\.0$' || true)
  return 0
}

# Uplink (wlan0) network overlapping the AP network? Sets UPLINK_CONFLICT (text) and returns 0.
rascal_uplink_conflict() {
  UPLINK_CONFLICT=""
  local a
  while read -r a; do
    [[ -n "$a" ]] || continue
    if rascal_subnets_overlap "${a%/*}" "${a#*/}" "$(rascal_ap_ip)" "$(rascal_ap_prefix)"; then
      UPLINK_CONFLICT="$WIFI_IF has $a, which overlaps the access point network $AP_ADDRESS"
      return 0
    fi
  done < <(ip -4 -o addr show dev "$WIFI_IF" scope global 2>/dev/null | awk '{ print $4 }')
  return 1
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

# Exclusive network lock on fd 8. $1 = seconds to wait (0 = fail immediately if busy), $2 = what.
# On success the owner is recorded (diagnostics only — the kernel releases a flock when the last
# process holding fd 8 exits; it is never removed "by force"). On failure LOCK_HOLDER describes
# who holds it. Long-running children must close fd 8 (8>&-) so they cannot keep the lock.
rascal_lock() {
  rascal_ensure_dirs
  exec 8>"$NETWORK_LOCK"
  local ok=0
  if [[ "${1:-60}" == "0" ]]; then flock -n 8 && ok=1; else flock -w "${1:-60}" 8 && ok=1; fi
  if (( ok )); then
    rascal_write_kv_file "$LOCK_OWNER_FILE" 0644 "PID=$$" "WHAT=${2:-${RASCAL_TAG:-unknown}}" "SINCE_MONO=$(rascal_uptime)"
    return 0
  fi
  rascal_lock_holder
  return 1
}

rascal_lock_holder() {
  LOCK_HOLDER="unknown holder"
  [[ -f "$LOCK_OWNER_FILE" ]] || return 0
  local pid what since alive=dead pids
  pid="$(rascal_get_kv "$LOCK_OWNER_FILE" PID)"; what="$(rascal_get_kv "$LOCK_OWNER_FILE" WHAT)"; since="$(rascal_get_kv "$LOCK_OWNER_FILE" SINCE_MONO)"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && alive=running
  [[ "$since" =~ ^[0-9]+$ ]] || since="$(rascal_uptime)"
  pids="$(fuser "$NETWORK_LOCK" 2>/dev/null | tr -s ' ' | sed 's/^ //' || true)"
  LOCK_HOLDER="${what:-?} (pid ${pid:-?} ${alive}, $(( $(rascal_uptime) - since )) s${pids:+; open by pid $pids})"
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

# --- radio capabilities (iw phy / iw reg) ---------------------------------------------
rascal_phy() {
  { iw dev "$WIFI_IF" info 2>/dev/null || iw dev "$AP_IF" info 2>/dev/null || true; } | awk '$1 == "wiphy" { print "phy" $2; exit }'
}

rascal_dfs_offload() { local phy; phy="$(rascal_phy)"; [[ -n "$phy" ]] && iw phy "$phy" info 2>/dev/null | grep -q 'DFS_OFFLOAD'; }

# Per-channel data. Modern iw prints DFS state / CAC time only in `iw phy <phy> channels`
# (flags on their own lines: "No IR", "Radar detection"); `iw phy <phy> info` has the flags on the
# frequency line ("(no IR, radar detection)") and, on old iw, the DFS lines. Both are understood.
# 1.1.2 read only `info` → preflight showed dfs_state=n/a on the device.
rascal_phy_channels_text() {
  local phy out; phy="$(rascal_phy)"; [[ -n "$phy" ]] || return 1
  out="$(iw phy "$phy" channels 2>/dev/null || true)"
  grep -q 'MHz \[' <<<"$out" || out="$(iw phy "$phy" info 2>/dev/null || true)"
  printf '%s\n' "$out"
}

# Sets CI_FOUND CI_DISABLED CI_NOIR CI_RADAR CI_DFS_STATE CI_CAC_MS for a channel.
rascal_channel_info() { # channel hw
  CI_FOUND=0; CI_DISABLED=0; CI_NOIR=0; CI_RADAR=0; CI_DFS_STATE=""; CI_CAC_MS=0
  local freq out
  freq="$(rascal_freq_for "$1" "$2")"
  out="$(rascal_phy_channels_text 2>/dev/null | awk -v f="$freq" '
    /^[[:space:]]*\* [0-9.]+ MHz \[/ { mhz = $2; sub(/\..*/, "", mhz); inf = (mhz == f); if (inf) print "LINE " $0; next }
    inf && /^[[:space:]]+[A-Za-z]/ { print "ATTR " $0; next }
    { inf = 0 }')"
  [[ -n "$out" ]] || return 1
  CI_FOUND=1
  grep -q '^LINE.*(disabled)' <<<"$out" && CI_DISABLED=1
  grep -qiE '^LINE.*(no IR|passive scan)|^ATTR[[:space:]]+(No IR|Passive scan)[[:space:]]*$' <<<"$out" && CI_NOIR=1
  grep -qiE '^LINE.*radar detection|^ATTR[[:space:]]+Radar detection[[:space:]]*$' <<<"$out" && CI_RADAR=1
  CI_DFS_STATE="$(awk '$1 == "ATTR" && $2 == "DFS" && $3 == "state:" { print $4; exit }' <<<"$out")"
  CI_CAC_MS="$(awk '$1 == "ATTR" && $2 == "DFS" && $3 == "CAC" { print $5; exit }' <<<"$out")"; [[ "$CI_CAC_MS" =~ ^[0-9]+$ ]] || CI_CAC_MS=0
  (( CI_RADAR && CI_CAC_MS == 0 )) && CI_CAC_MS=60000
  return 0
}

# DFS band (ETSI/FCC 52–64, 100–144) or flagged radar by the kernel. Used for quarantine decisions:
# under a foreign domain (e.g. CN via country IE) a DFS channel may show up as merely "disabled".
rascal_is_dfs_channel() { # channel hw
  [[ "$2" == "a" ]] || return 1
  if (( ($1 >= 52 && $1 <= 64) || ($1 >= 100 && $1 <= 144) )); then return 0; fi
  rascal_channel_info "$1" "$2" && (( CI_RADAR ))
}

# --- regulatory domain (never changed here; no "iw reg set" anywhere) -------------------
# Sets REG_GLOBAL REG_GLOBAL_DFS REG_PHY REG_PHY_DFS from `iw reg get`. 00 = world,
# 98 = intersection (e.g. user setting × country IE of the upstream AP), 99 = driver-built.
rascal_reg_info() {
  REG_GLOBAL=""; REG_GLOBAL_DFS=""; REG_PHY=""; REG_PHY_DFS=""
  local kind cc dfs
  while IFS=' ' read -r kind cc dfs; do
    case "$kind" in
      G) REG_GLOBAL="$cc"; REG_GLOBAL_DFS="$dfs" ;;
      P) REG_PHY="$cc"; REG_PHY_DFS="$dfs" ;;
    esac
  done < <(iw reg get 2>/dev/null | awk '
    /^global[[:space:]]*$/ { sec = "G"; next }
    /^phy#[0-9]+/ { sec = "P"; next }
    /^country [A-Z0-9][A-Z0-9]:/ { cc = substr($2, 1, 2); d = ($3 ~ /^DFS-/) ? $3 : "-"; s = (sec == "") ? "G" : sec; if (!(s in seen)) { print s, cc, d; seen[s] = 1 } }')
}

rascal_reg_kind() {
  case "${1:-}" in
    00) echo world ;; 98) echo intersected ;; 99) echo driver ;;
    [A-Z][A-Z]) echo country ;;
    *) echo unknown ;;
  esac
}

# Is the regulatory state a consistent basis for a DFS AP? Sets DFS_REG_REASON when not.
rascal_dfs_reg_ok() {
  DFS_REG_REASON=""
  local cc; cc="$(rascal_get_kv "$HOSTAPD_CONF" country_code)"
  rascal_reg_info
  [[ -n "$cc" && "$cc" != "00" ]] || { DFS_REG_REASON="DFS requires country_code in $HOSTAPD_CONF"; return 1; }
  case "$(rascal_reg_kind "$REG_GLOBAL")" in
    country) ;;
    intersected) DFS_REG_REASON="regulatory domain is 98 (intersection — e.g. country_code $cc combined with the upstream router's country IE)"; return 1 ;;
    *) DFS_REG_REASON="regulatory domain '${REG_GLOBAL:-?}' is not a country"; return 1 ;;
  esac
  [[ "$REG_GLOBAL" == "$cc" ]] || { DFS_REG_REASON="regulatory domain is $REG_GLOBAL (likely the upstream router's country IE), country_code is $cc"; return 1; }
  [[ -n "$REG_GLOBAL_DFS" && "$REG_GLOBAL_DFS" != "-" && "$REG_GLOBAL_DFS" != "DFS-UNSET" ]] || { DFS_REG_REASON="regulatory domain $REG_GLOBAL has no DFS region"; return 1; }
  [[ "$(rascal_reg_kind "$REG_PHY")" != "intersected" ]] || { DFS_REG_REASON="radio uses an intersected regulatory domain (98)"; return 1; }
  return 0
}

# --- DFS quarantine (root state; published world-readable in dfs.status) -----------------
# Lines: CHANNEL|BOOT_ID|SINCE_MONO|DURATION|COUNT|REASON. After a reboot the countdown restarts.
rascal_quarantine_check() { # channel → 0 if quarantined; sets Q_REASON Q_REMAINING Q_COUNT
  Q_REASON=""; Q_REMAINING=0; Q_COUNT=0
  rascal_trusted_file "$QUARANTINE_FILE" || return 1
  local line ch boot since dur count reason now
  line="$(awk -F'|' -v c="$1" '$1 == c { print; exit }' "$QUARANTINE_FILE")"
  [[ -n "$line" ]] || return 1
  IFS='|' read -r ch boot since dur count reason <<<"$line"
  [[ "$since" =~ ^[0-9]+$ && "$dur" =~ ^[0-9]+$ && "$count" =~ ^[0-9]+$ ]] || return 1
  now="$(rascal_uptime)"; Q_COUNT="$count"; Q_REASON="$reason"
  if [[ "$boot" == "$(rascal_boot_id)" ]]; then Q_REMAINING=$(( since + dur - now )); else Q_REMAINING=$(( dur - now )); fi
  (( Q_REMAINING > 0 ))
}

rascal_quarantine_add() { # channel reason
  rascal_ensure_dirs
  local ch="$1" reason="${2//[^a-z0-9_-]/}" count=1 dur tmp prev
  [[ -n "$reason" ]] || reason=failed
  if rascal_trusted_file "$QUARANTINE_FILE"; then
    prev="$(awk -F'|' -v c="$ch" '$1 == c { print $5; exit }' "$QUARANTINE_FILE")"
    [[ "$prev" =~ ^[0-9]+$ ]] && count=$(( prev + 1 ))
  fi
  dur="$DFS_QUARANTINE_SECONDS"; local i; for (( i = 1; i < count && dur < 86400; i++ )); do dur=$(( dur * 4 )); done
  (( dur > 86400 )) && dur=86400
  tmp="$(mktemp "$QUARANTINE_FILE.XXXXXX")"
  { [[ -f "$QUARANTINE_FILE" ]] && awk -F'|' -v c="$ch" '$1 != c' "$QUARANTINE_FILE"; printf '%s|%s|%s|%s|%s|%s\n' "$ch" "$(rascal_boot_id)" "$(rascal_uptime)" "$dur" "$count" "$reason"; } > "$tmp"
  chmod 0600 "$tmp"; chown root:root "$tmp"; mv -f "$tmp" "$QUARANTINE_FILE"
  rascal_log "DFS channel $ch quarantined for $(( dur / 60 )) min ($reason, failure #$count)"
  rascal_dfs_publish
}

rascal_quarantine_clear() { # channel|all
  rascal_trusted_file "$QUARANTINE_FILE" || { rascal_dfs_publish; return 0; }
  if [[ "$1" == "all" ]]; then rm -f "$QUARANTINE_FILE"; rm -f "$START_FAIL_FILE"
  else
    local tmp; tmp="$(mktemp "$QUARANTINE_FILE.XXXXXX")"
    awk -F'|' -v c="$1" '$1 != c' "$QUARANTINE_FILE" > "$tmp"; chmod 0600 "$tmp"; mv -f "$tmp" "$QUARANTINE_FILE"
    rascal_start_failures_reset "$1"
  fi
  rascal_log "DFS quarantine cleared: $1"
  rascal_dfs_publish
}

# World-readable DFS policy state for the panel (no secrets).
rascal_dfs_publish() {
  rascal_ensure_dirs
  local entries="" ch
  if rascal_trusted_file "$QUARANTINE_FILE"; then
    for ch in $(cut -d'|' -f1 "$QUARANTINE_FILE"); do
      rascal_quarantine_check "$ch" && entries+="${entries:+ }$ch:$Q_REASON:$Q_REMAINING:$Q_COUNT"
    done
  fi
  local vch="" vat=""
  if rascal_trusted_file "$DFS_VERIFIED_FILE"; then vch="$(rascal_get_kv "$DFS_VERIFIED_FILE" CHANNEL)"; vat="$(rascal_get_kv "$DFS_VERIFIED_FILE" AT)"; fi
  rascal_write_kv_file "$DFS_STATUS_FILE" 0644 "ALLOW_DFS=$ALLOW_DFS" "LEGACY_AUTO=${ALLOW_DFS_LEGACY_AUTO:-0}" "PUBLISHED_MONO=$(rascal_uptime)" "QUARANTINE=$entries" "VERIFIED_CHANNEL=$vch" "VERIFIED_AT=$vat"
}

# --- AP start bookkeeping (failures this boot, last verified safe channel) ---------------
# START_FAIL_FILE lines: CHANNEL|COUNT|BOOT_ID|LAST_FAILURE
rascal_start_failures_get() { # channel → prints count (this boot); sets START_LAST_FAIL
  START_LAST_FAIL=""
  [[ -f "$START_FAIL_FILE" ]] || { echo 0; return; }
  local line c n boot f
  line="$(awk -F'|' -v c="$1" '$1 == c { print; exit }' "$START_FAIL_FILE")"
  IFS='|' read -r c n boot f <<<"$line"
  if [[ "$boot" == "$(rascal_boot_id)" && "$n" =~ ^[0-9]+$ ]]; then START_LAST_FAIL="$f"; echo "$n"; else echo 0; fi
}

rascal_start_failures_reset() { # channel
  [[ -f "$START_FAIL_FILE" ]] || return 0
  local tmp; tmp="$(mktemp "$START_FAIL_FILE.XXXXXX")"
  awk -F'|' -v c="$1" '$1 != c' "$START_FAIL_FILE" > "$tmp"; chmod 0644 "$tmp"; mv -f "$tmp" "$START_FAIL_FILE"
}

# Records a failed AP start: count, quarantine for DFS channels, diagnostic bundle. Prints the bundle name.
rascal_start_failed() { # channel hw failure
  rascal_ensure_dirs
  local n tmp; n="$(rascal_start_failures_get "$1")"; n=$(( n + 1 ))
  tmp="$(mktemp "$START_FAIL_FILE.XXXXXX")"
  { [[ -f "$START_FAIL_FILE" ]] && awk -F'|' -v c="$1" '$1 != c' "$START_FAIL_FILE"; printf '%s|%s|%s|%s\n' "$1" "$n" "$(rascal_boot_id)" "${3//[^a-z0-9_-]/}"; } > "$tmp"
  chmod 0644 "$tmp"; chown root:root "$tmp"; mv -f "$tmp" "$START_FAIL_FILE"
  if rascal_is_dfs_channel "$1" "$2"; then rascal_quarantine_add "$1" "$3"; fi
  rascal_diag_collect "ap-start-${3//_/-}"
}

rascal_start_ok() { # channel hw
  rascal_ensure_dirs
  rascal_start_failures_reset "$1"
  rascal_write_kv_file "$LAST_GOOD_FILE" 0600 "CHANNEL=$1" "HW_MODE=$2" "DFS=$(rascal_is_dfs_channel "$1" "$2" && echo 1 || echo 0)" "AT_MONO=$(rascal_uptime)"
  if rascal_is_dfs_channel "$1" "$2"; then
    rascal_write_kv_file "$DFS_VERIFIED_FILE" 0600 "CHANNEL=$1" "AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "BOOT_ID=$(rascal_boot_id)"
    rascal_log "DFS channel $1 reached AP-ENABLED on this device (recorded as verified)"
    rascal_dfs_publish
  else
    rascal_write_kv_file "$LAST_GOOD_FILE.nondfs" 0600 "CHANNEL=$1" "HW_MODE=$2" "AT_MONO=$(rascal_uptime)"
  fi
}

# Last verified safe (non-DFS) channel, else DEFAULT_CHANNEL. Sets SAFE_CH SAFE_HW.
rascal_safe_channel() {
  SAFE_CH="$DEFAULT_CHANNEL"; SAFE_HW="$DEFAULT_HW_MODE"
  if rascal_trusted_file "$LAST_GOOD_FILE.nondfs"; then
    local c h; c="$(rascal_get_kv "$LAST_GOOD_FILE.nondfs" CHANNEL)"; h="$(rascal_get_kv "$LAST_GOOD_FILE.nondfs" HW_MODE)"
    if rascal_valid_channel "$c" "$h" && rascal_ap_channel_allowed "$c" "$h" && (( $(rascal_start_failures_get "$c") < 2 )); then SAFE_CH="$c"; SAFE_HW="$h"; return 0; fi
  fi
  if ! rascal_ap_channel_allowed "$SAFE_CH" "$SAFE_HW" || (( $(rascal_start_failures_get "$SAFE_CH") >= 2 )); then SAFE_CH=6; SAFE_HW=g; fi
}

# Writes /run/rascal-helper/ap-start.status (world-readable). Uses AS_* variables.
rascal_ap_start_status() {
  rascal_ensure_dirs
  rascal_write_kv_file "$AP_START_STATUS" 0644 "CHANNEL=${AS_CHANNEL:-}" "HW_MODE=${AS_HW:-}" "RESULT=${AS_RESULT:-starting}" "PHASE=${AP_PHASE:-}" \
    "FAIL=${AS_FAIL:-}" "PHASES=${AP_PHASES:-}" "DIAG=${AS_DIAG:-}" "FALLBACK_FROM=${AS_FALLBACK_FROM:-}" "FALLBACK_REASON=${AS_FALLBACK_REASON:-}" \
    "AT_MONO=${AS_START_MONO:-$(rascal_uptime)}" "BOOT_ID=$(rascal_boot_id)"
}

# --- diagnostics (root-only directory; read through the helper; secrets removed) ---------
rascal_diag_collect() { # tag → prints the bundle name
  install -d -m 0700 -o root -g root "$DIAG_DIR"
  local tag="${1//[^a-z0-9_-]/}" name phy
  name="$(date -u +%Y%m%dT%H%M%S)-${tag:-manual}.txt"
  phy="$(rascal_phy)"
  {
    echo "# Rascal diagnostic bundle: ${tag:-manual}"
    echo "date=$(date -u +%Y-%m-%dT%H:%M:%SZ) uptime=$(rascal_uptime) boot=$(rascal_boot_id)"
    echo "## ap-start.status"; cat "$AP_START_STATUS" 2>/dev/null
    echo "## dfs.status"; cat "$DFS_STATUS_FILE" 2>/dev/null
    echo "## hostapd_cli status"; timeout 5 hostapd_cli -i "$AP_IF" status 2>&1
    echo "## iw reg get"; timeout 5 iw reg get 2>&1
    echo "## iw dev"; timeout 5 iw dev 2>&1
    echo "## iw phy $phy channels (5 GHz)"; timeout 5 iw phy "$phy" channels 2>&1 | sed -n '/Band 2/,$p' | head -n 250
    echo "## iw phy $phy info (DFS / combinations)"; timeout 5 iw phy "$phy" info 2>&1 | grep -E 'DFS|combinations|#channels|channel_switch' | head -n 30
    echo "## hostapd-ap0.conf (secrets removed)"; grep -vE '^(wpa_passphrase|sae_password|wpa_psk|wep_key)' "$HOSTAPD_CONF" 2>/dev/null
    echo "## journal $AP_SERVICE (hostapd output, last 15 min)"; timeout 10 journalctl -u "$AP_SERVICE" --since -15min --no-pager -n 400 2>&1 | grep -viE 'passphrase|psk'
    echo "## kernel: cfg80211 / brcmfmac / regulatory (last 15 min)"; timeout 10 journalctl -k --since -15min --no-pager 2>&1 | grep -iE 'brcmf|cfg80211|regulatory|dfs|radar|country' | tail -n 150
    echo "## iw event capture"; tail -n 300 "$IW_EVENTS_FILE" 2>/dev/null
    echo "## rascal scripts (last 15 min)"; timeout 10 journalctl -t rascal-helper -t rascal-network-guard -t rascal-ap-setup -t rascal-ap-ready --since -15min --no-pager -n 250 2>&1
  } > "$DIAG_DIR/$name" 2>&1 8>&-
  chmod 0600 "$DIAG_DIR/$name"
  ls -1t "$DIAG_DIR"/*.txt 2>/dev/null | tail -n +21 | while read -r old; do rm -f "$old"; done
  echo "$name"
}

# DFS attempts: hostapd DEBUG log level + `iw event` capture (both only for diagnostics).
rascal_dfs_debug_begin() { # seconds
  DEBUG_ACTIVE=0
  [[ "$DFS_DEBUG" == "true" ]] || return 0
  DEBUG_ACTIVE=1
  ( exec timeout "$1" iw event -t ) > "$IW_EVENTS_FILE" 2>&1 8>&- &
  IW_EVENT_PID=$!
}

rascal_dfs_debug_end() {
  (( ${DEBUG_ACTIVE:-0} )) || return 0
  [[ -n "${IW_EVENT_PID:-}" ]] && kill "$IW_EVENT_PID" 2>/dev/null || true
  hostapd_cli -i "$AP_IF" log_level INFO >/dev/null 2>&1 || true
  DEBUG_ACTIVE=0
}

# May the AP transmit on this channel? Sets AP_DENY_REASON when not. Never bypasses regulatory
# or radar protections. DFS additionally: experimental opt-in, DFS_OFFLOAD, consistent regulatory
# domain, not quarantined, not unavailable, CAC within the limit.
rascal_ap_channel_allowed() { # channel hw
  AP_DENY_REASON=""
  rascal_valid_channel "$1" "$2" || { AP_DENY_REASON="invalid channel"; return 1; }
  if [[ "$2" == "g" ]]; then
    if rascal_channel_info "$1" "$2" && (( CI_DISABLED )); then AP_DENY_REASON="channel $1 disabled by the regulatory domain"; return 1; fi
    return 0
  fi
  if ! rascal_channel_info "$1" "$2"; then AP_DENY_REASON="channel $1 not offered by the hardware"; return 1; fi
  (( CI_DISABLED )) && { rascal_reg_info; AP_DENY_REASON="channel $1 disabled by the regulatory domain ${REG_GLOBAL:-?}"; return 1; }
  if (( CI_RADAR )); then
    [[ "$ALLOW_DFS" == "experimental" ]] || { AP_DENY_REASON="DFS for the AP is experimental and disabled (ALLOW_DFS=${ALLOW_DFS}${ALLOW_DFS_LEGACY_AUTO:+; the 1.1.2 value auto is no longer honoured})"; return 1; }
    rascal_quarantine_check "$1" && { AP_DENY_REASON="DFS channel $1 quarantined for $(( Q_REMAINING / 60 )) min ($Q_REASON)"; return 1; }
    rascal_dfs_offload || { AP_DENY_REASON="driver has no DFS offload (no radar detection for the AP)"; return 1; }
    rascal_dfs_reg_ok || { AP_DENY_REASON="$DFS_REG_REASON"; return 1; }
    [[ "$CI_DFS_STATE" != "unavailable" ]] || { AP_DENY_REASON="radar detected recently on channel $1 (non-occupancy period)"; return 1; }
    if [[ "$CI_DFS_STATE" != "available" ]] && (( CI_CAC_MS > DFS_MAX_CAC_SECONDS * 1000 )); then
      AP_DENY_REASON="CAC of $(( CI_CAC_MS / 1000 )) s exceeds DFS_MAX_CAC_SECONDS"; return 1
    fi
    return 0
  fi
  (( CI_NOIR )) && { AP_DENY_REASON="channel $1 is No-IR"; return 1; }
  return 0
}

# Seconds hostapd needs before AP-ENABLED on this channel (CAC for DFS; 0 otherwise).
rascal_cac_seconds() { # channel hw
  [[ "$2" == "a" ]] || { echo 0; return; }
  rascal_channel_info "$1" "$2" || { echo 0; return; }
  if (( CI_RADAR )) && [[ "$CI_DFS_STATE" != "available" ]]; then echo $(( (CI_CAC_MS + 999) / 1000 )); else echo 0; fi
}

rascal_apply_channel() { # channel hw → managed hostapd config
  [[ -f "$HOSTAPD_CONF" && ! -L "$HOSTAPD_CONF" ]] || rascal_die "managed hostapd config $HOSTAPD_CONF not found"
  rascal_set_kv "$HOSTAPD_CONF" channel "$1"
  rascal_set_kv "$HOSTAPD_CONF" hw_mode "$2"
  # DFS channels: 802.11h (spectrum management) must be on; it needs 802.11d + country_code.
  if [[ "$2" == "a" ]] && rascal_channel_info "$1" "$2" && (( CI_RADAR )); then
    rascal_set_kv "$HOSTAPD_CONF" ieee80211d 1
    rascal_set_kv "$HOSTAPD_CONF" ieee80211h 1
  else
    rascal_set_kv "$HOSTAPD_CONF" ieee80211h "__DELETE__"
  fi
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
  H_HOSTAPD_STATE="$(printf '%s\n' "$hstatus" | awk -F= '$1 == "state" { print $2; exit }')"
  H_CAC=0; H_COUNTRY_UPDATE=0
  # Only AP-ENABLED counts as broadcasting. state=DFS = Channel Availability Check running,
  # COUNTRY_UPDATE = waiting for the kernel to confirm the regulatory domain. 1.1.3: no `iw`
  # "type AP" fallback — on the device it reported an AP that never reached AP-ENABLED.
  [[ "$H_HOSTAPD_STATE" == "ENABLED" ]] && H_BROADCAST=1
  [[ "$H_HOSTAPD_STATE" == "DFS" ]] && H_CAC=1
  [[ "$H_HOSTAPD_STATE" == "COUNTRY_UPDATE" ]] && H_COUNTRY_UPDATE=1
  ip -4 -o addr show dev "$AP_IF" 2>/dev/null | grep -qw "inet $AP_ADDRESS" && H_IP=1
  systemctl is-active --quiet "$DHCP_SERVICE" && H_DHCP=1
  H_CHANNEL="$(rascal_iw_channel "$AP_IF")"
  H_CONF_CHANNEL="$(rascal_get_kv "$HOSTAPD_CONF" channel)"
  if [[ -n "$H_CHANNEL" ]] && { [[ -n "$H_CONF_CHANNEL" && "$H_CONF_CHANNEL" != "$H_CHANNEL" ]] || [[ -n "$H_HOSTAPD_CHANNEL" && "$H_HOSTAPD_CHANNEL" != "$H_CHANNEL" ]]; }; then H_DRIFT=1; fi
  (( H_SERVICE )) || H_ISSUES+="service-inactive "
  (( H_CAC )) && H_ISSUES+="dfs-cac-in-progress "
  (( H_COUNTRY_UPDATE )) && H_ISSUES+="hostapd-country-update "
  (( H_BROADCAST || H_CAC || H_COUNTRY_UPDATE )) || H_ISSUES+="not-broadcasting(${H_HOSTAPD_STATE:-no-hostapd-state}) "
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

# Seconds to wait for AP-ENABLED after (re)starting hostapd on a channel: COUNTRY_UPDATE budget +
# enable budget + CAC (DFS) + margin. rascal-ap.service needs a longer TimeoutStartSec.
rascal_ap_start_wait_for() { # channel hw
  local cac; cac="$(rascal_cac_seconds "${1:-0}" "${2:-g}")"
  echo $(( COUNTRY_UPDATE_TIMEOUT + AP_ENABLE_TIMEOUT + cac + (cac > 0 ? CAC_MARGIN_SECONDS : 0) ))
}

rascal_ap_start_wait() {
  rascal_ap_start_wait_for "$(rascal_get_kv "$HOSTAPD_CONF" channel)" "$(rascal_get_kv "$HOSTAPD_CONF" hw_mode)"
}

rascal_hostapd_state() { timeout 5 hostapd_cli -i "$AP_IF" status 2>/dev/null | awk -F= '$1 == "state" { print $2; exit }' || true; }

# Follows hostapd's phases with separate budgets until AP-ENABLED:
#   COUNTRY_UPDATE ≤ COUNTRY_UPDATE_TIMEOUT → DFS (CAC) ≤ CAC + CAC_MARGIN_SECONDS → ENABLED
# Sets AP_PHASE (last state), AP_PHASES ("STATE@seconds,…") and AP_FAIL on failure:
#   country_update_timeout | cac_timeout | dfs_failed | no_ir | service_failed | enable_timeout
# $3=1: publish progress to ap-start.status (rascal-ap-ready.sh).
rascal_ap_wait_enabled() { # channel total_budget [record]
  AP_FAIL=""; AP_PHASE=""; AP_PHASES=""
  local ch="$1" budget="$2" record="${3:-0}" start now pstart st last="__none__" cac dbg=0
  cac="$(rascal_cac_seconds "$ch" "$(rascal_hw_for_channel "${ch:-1}")")"
  start="$(rascal_uptime)"; pstart="$start"
  while :; do
    now="$(rascal_uptime)"
    st="$(rascal_hostapd_state)"
    if [[ "$st" != "$last" ]]; then
      if [[ -n "$st" ]]; then
        AP_PHASES+="${AP_PHASES:+,}${st}@$(( now - start ))"
        rascal_log "hostapd state ${last/__none__/-} → $st after $(( now - start )) s (channel $ch)"
      fi
      last="$st"; pstart="$now"; AP_PHASE="$st"
      (( record )) && rascal_ap_start_status
    fi
    if (( ${DEBUG_ACTIVE:-0} && ! dbg )) && [[ -n "$st" ]]; then hostapd_cli -i "$AP_IF" log_level DEBUG >/dev/null 2>&1 && dbg=1; fi
    case "$st" in
      ENABLED) return 0 ;;
      COUNTRY_UPDATE) (( now - pstart >= COUNTRY_UPDATE_TIMEOUT )) && { AP_FAIL=country_update_timeout; return 1; } ;;
      DFS) (( now - pstart >= cac + CAC_MARGIN_SECONDS )) && { AP_FAIL=cac_timeout; return 1; } ;;
      NO_IR) (( now - pstart >= 10 )) && { AP_FAIL=no_ir; return 1; } ;;
      DISABLED|UNINITIALIZED)
        [[ "$AP_PHASES" == *DFS@* ]] && { AP_FAIL=dfs_failed; return 1; }
        (( now - pstart >= 15 )) && { AP_FAIL=enable_timeout; return 1; } ;;
      "") systemctl is-failed --quiet "$AP_SERVICE" && { AP_FAIL=service_failed; return 1; } ;;
    esac
    (( now - start >= budget )) && { AP_FAIL="enable_timeout"; return 1; }
    sleep 1
  done
}

# Restarts the AP without blocking on systemd (systemctl restart would wait for the whole
# ExecStartPost, i.e. up to TimeoutStartSec, and could outlive the caller's deadline) and tracks
# the NEW invocation's phases. Uses the verdict of rascal-ap-ready.sh when it reports one.
# Returns 0 only when the AP is ENABLED on the expected channel. Sets AP_FAIL/AP_PHASE/AP_PHASES,
# AP_FALLBACK_CH when the start-up scripts fell back to a safe channel.
rascal_ap_restart_tracked() { # expected_channel
  local exp="$1" inv0 inv t0 i budget hw
  AP_FALLBACK_CH=""
  hw="$(rascal_hw_for_channel "${exp:-1}")"
  inv0="$(systemctl show -p InvocationID --value "$AP_SERVICE" 2>/dev/null || true)"
  t0="$(rascal_uptime)"
  systemctl restart --no-block "$AP_SERVICE" || true
  for (( i = 0; i < 30; i++ )); do
    inv="$(systemctl show -p InvocationID --value "$AP_SERVICE" 2>/dev/null || true)"
    [[ -n "$inv" && "$inv" != "$inv0" ]] && break
    sleep 1
  done
  budget="$(rascal_ap_start_wait_for "$exp" "$hw")"
  if rascal_ap_wait_enabled "$exp" "$(( budget + 10 ))" 0; then
    rascal_ap_health || true
    [[ -z "$exp" || "${H_CHANNEL:-}" == "$exp" ]] && return 0
    # ENABLED, but not where we asked: the start-up scripts refused the channel or fell back.
    AP_FALLBACK_CH="${H_CHANNEL:-}"
    AP_FAIL="$(rascal_get_kv "$AP_START_STATUS" FALLBACK_REASON)"
    [[ -n "$AP_FAIL" ]] || AP_FAIL=wrong_channel
    return 1
  fi
  # The ready script may already have recorded the reason (and systemd restarted on a safe channel).
  local res at fail
  res="$(rascal_get_kv "$AP_START_STATUS" RESULT)"; at="$(rascal_get_kv "$AP_START_STATUS" AT_MONO)"; fail="$(rascal_get_kv "$AP_START_STATUS" FAIL)"
  if [[ "$res" == "failed" && "$at" =~ ^[0-9]+$ ]] && (( at >= t0 )) && [[ -n "$fail" ]]; then AP_FAIL="$fail"; fi
  return 1
}

# Moves the AP to the last verified safe channel after a failed start (never loops on a failing
# DFS channel). The station is disconnected first so it cannot drag the single radio back.
# Returns 1 when the AP already is on the safe channel.
rascal_ap_fallback_safe() { # reason
  local ch hw; ch="$(rascal_get_kv "$HOSTAPD_CONF" channel)"; hw="$(rascal_get_kv "$HOSTAPD_CONF" hw_mode)"
  if rascal_is_dfs_channel "$ch" "$hw" && ! rascal_quarantine_check "$ch"; then rascal_quarantine_add "$ch" "${1:-recovery}"; fi
  rascal_safe_channel
  [[ "$ch" == "$SAFE_CH" && "$hw" == "$SAFE_HW" ]] && return 1
  rascal_log "fallback: AP cannot run on channel $ch (${1:-unknown}); moving to the last verified safe channel $SAFE_CH"
  rascal_wpa disconnect >/dev/null 2>&1 || true
  rascal_override_write "$SAFE_CH" "$SAFE_HW" 600
  rascal_apply_channel "$SAFE_CH" "$SAFE_HW"
  rascal_write_kv_file "$RUN_DIR/dfs-fallback.state" 0644 "FROM_CHANNEL=$ch" "REASON=${1:-}" "TO_CHANNEL=$SAFE_CH" "AT_MONO=$(rascal_uptime)"
  return 0
}

# "Restore local access": restart AP (tracked), fall back to the safe channel if it does not come
# up, ensure the AP address and DHCP, verify.
rascal_ap_recover() {
  rascal_ap_health && return 0
  rascal_log "AP unhealthy (${H_ISSUES% }), recovering"
  # A running CAC is not a failure: wait for it instead of restarting (which would restart the CAC).
  if (( H_CAC )); then rascal_wait_ap_healthy "$(rascal_ap_start_wait)" && return 0; fi
  local ch; ch="$(rascal_get_kv "$HOSTAPD_CONF" channel)"
  if ! rascal_ap_restart_tracked "$ch"; then
    rascal_ap_health || true
    if ! (( H_BROADCAST )) && rascal_ap_fallback_safe "${AP_FAIL:-recovery}"; then
      rascal_ap_restart_tracked "$SAFE_CH" || true
    fi
  fi
  rascal_ap_health || true
  if (( H_BROADCAST )) && ! (( H_IP )); then
    if [[ -x "$AP_READY_SCRIPT" ]]; then timeout 30 "$AP_READY_SCRIPT" 8>&- || true; fi
    rascal_ap_health || true
    if ! (( H_IP )); then rascal_ap_assign_address || true; fi
  fi
  # dnsmasq binds to ap0: restart it after the AP came back (bounded, never blocks the caller long).
  timeout 30 systemctl restart "$DHCP_SERVICE" 8>&- || true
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
  TXN_LAST_ATTEMPT="$(rascal_get_kv "$TXN_FILE" LAST_ATTEMPT_MONO)"
  TXN_LAST_DETAIL="$(rascal_get_kv "$TXN_FILE" LAST_DETAIL)"
  [[ "$TXN_DEADLINE" =~ ^[0-9]+$ ]] || TXN_DEADLINE=0
  [[ "$TXN_ATTEMPTS" =~ ^[0-9]+$ ]] || TXN_ATTEMPTS=0
  TXN_FROM_PREVIOUS_BOOT=0
  [[ "$TXN_BOOT_ID" == "$(rascal_boot_id)" ]] || TXN_FROM_PREVIOUS_BOOT=1
  TXN_REMAINING=0
  (( TXN_FROM_PREVIOUS_BOOT )) || TXN_REMAINING=$(( TXN_DEADLINE - $(rascal_uptime) ))
  (( TXN_REMAINING > 0 )) || TXN_REMAINING=0
  # The time of the last attempt only counts within the same boot (monotonic clock).
  [[ "$TXN_LAST_ATTEMPT" =~ ^[0-9]+$ ]] && (( ! TXN_FROM_PREVIOUS_BOOT )) || TXN_LAST_ATTEMPT=""
  [[ -n "$TXN_KIND" && -n "$TXN_ID" ]]
}

rascal_txn_expired() { (( TXN_FROM_PREVIOUS_BOOT || TXN_REMAINING <= 0 )); }

rascal_txn_write() { # kind id deadline_mono wifi_backup ap_backup prev_channel prev_hw attempts [boot_id] [last_attempt_mono] [last_detail]
  rascal_ensure_dirs
  local detail="${11:-}"; detail="${detail//$'\n'/ }"
  rascal_write_kv_file "$TXN_FILE" 0600 "KIND=$1" "ID=$2" "BOOT_ID=${9:-$(rascal_boot_id)}" "DEADLINE_MONO=$3" "WIFI_BACKUP=$4" "AP_BACKUP=$5" "PREV_CHANNEL=$6" "PREV_HW_MODE=$7" "ATTEMPTS=$8" \
    "LAST_ATTEMPT_MONO=${10:-}" "LAST_DETAIL=${detail:0:300}"
  rascal_txn_publish
}

# Terminal state: the rollback could not be verified ROLLBACK_MAX_ATTEMPTS times (or the record is
# older than that limit, e.g. 16 attempts left over from another installation). The record is
# archived (kept, never silently dropped), the open transaction is closed and the guard returns
# to plain local-access supervision — no further rollbacks, no AP restarts because of it.
rascal_txn_give_up() { # reason
  rascal_ensure_dirs
  local now_wall; now_wall="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  rascal_write_kv_file "$TXN_FAILED_FILE" 0600 "KIND=$TXN_KIND" "ID=$TXN_ID" "BOOT_ID=$TXN_BOOT_ID" "FROM_PREVIOUS_BOOT=$TXN_FROM_PREVIOUS_BOOT" \
    "ATTEMPTS=$TXN_ATTEMPTS" "WIFI_BACKUP=${TXN_WIFI_BACKUP:--}" "AP_BACKUP=${TXN_AP_BACKUP:--}" "PREV_CHANNEL=${TXN_PREV_CHANNEL:--}" "PREV_HW_MODE=${TXN_PREV_HW_MODE:--}" \
    "FAILED_AT=$now_wall" "FAILED_BOOT_ID=$(rascal_boot_id)" "REASON=${1//$'\n'/ }" "LAST_DETAIL=${TXN_LAST_DETAIL:-}" "ACKED=0"
  [[ -f "$ROLLBACK_STATUS_FILE" ]] && cp -p "$ROLLBACK_STATUS_FILE" "$TXN_FAILED_FILE.rollback" 2>/dev/null || true
  rm -f "$TXN_FILE"
  rascal_override_clear
  rascal_log "transaction $TXN_KIND $TXN_ID closed as FAILED after $TXN_ATTEMPTS rollback attempt(s): $1 — record kept in $TXN_FAILED_FILE; no further automatic rollbacks"
  rascal_txn_publish
}

rascal_txn_clear() { rm -f "$TXN_FILE"; rascal_txn_publish; }

# World-readable status copy (no secrets: ids, channels, remaining time) so the panel can poll it
# without sudo. Written on every change and on `txn-status`.
rascal_txn_publish() {
  rascal_ensure_dirs
  if rascal_txn_read; then
    rascal_write_kv_file "$TXN_STATUS_FILE" 0644 "KIND=$TXN_KIND" "ID=$TXN_ID" "BOOT_ID=$TXN_BOOT_ID" "DEADLINE_MONO=$TXN_DEADLINE" \
      "REMAINING=$TXN_REMAINING" "FROM_PREVIOUS_BOOT=$TXN_FROM_PREVIOUS_BOOT" "WIFI_BACKUP=${TXN_WIFI_BACKUP:--}" "AP_BACKUP=${TXN_AP_BACKUP:--}" \
      "PREV_CHANNEL=${TXN_PREV_CHANNEL:--}" "PREV_HW_MODE=${TXN_PREV_HW_MODE:--}" "ATTEMPTS=$TXN_ATTEMPTS"
  else
    local lines=("none")
    # The last terminal failure (until acknowledged in the panel) — no secrets.
    if rascal_trusted_file "$TXN_FAILED_FILE" && [[ "$(rascal_get_kv "$TXN_FAILED_FILE" ACKED)" != "1" ]]; then
      lines+=("LAST_FAILED_ID=$(rascal_get_kv "$TXN_FAILED_FILE" ID)" "LAST_FAILED_KIND=$(rascal_get_kv "$TXN_FAILED_FILE" KIND)" \
        "LAST_FAILED_ATTEMPTS=$(rascal_get_kv "$TXN_FAILED_FILE" ATTEMPTS)" "LAST_FAILED_AT=$(rascal_get_kv "$TXN_FAILED_FILE" FAILED_AT)" \
        "LAST_FAILED_PREVIOUS_BOOT=$(rascal_get_kv "$TXN_FAILED_FILE" FROM_PREVIOUS_BOOT)" "LAST_FAILED_REASON=$(rascal_get_kv "$TXN_FAILED_FILE" REASON)")
    fi
    rascal_write_kv_file "$TXN_STATUS_FILE" 0644 "${lines[@]}"
  fi
}

# --- Wi-Fi manager detection ---------------------------------------------------------------
# Which mechanism really manages the station interface? Sets
#   WIFI_MGR       service | networkmanager | wpa-ctrl | none
#   WIFI_MGR_UNIT  the systemd unit that may be restarted (only for "service"; never NetworkManager
#                  or the shared wpa_supplicant.service)
#   WIFI_CTRL_OK   1 when wpa_cli reaches the supplicant of WIFI_IF through WPA_CTRL
#   WIFI_CONF_USED 1 when a running wpa_supplicant was started with WPA_CONF (-c)
# A configured WIFI_SERVICE that is not installed (e.g. netplan-wpa-wlan0.service after moving the
# system to another disk with NetworkManager) is never restarted.
rascal_unit_loaded() { [[ "$(systemctl show -p LoadState --value "$1" 2>/dev/null || true)" == "loaded" ]]; }

rascal_nm_manages_wifi() {
  systemctl is-active --quiet NetworkManager.service 2>/dev/null || return 1
  command -v nmcli >/dev/null 2>&1 || return 0   # NM active, cannot ask: assume it manages wlan0 (do less, not more)
  local st; st="$(timeout 5 nmcli -g GENERAL.STATE device show "$WIFI_IF" 2>/dev/null | head -n1 || true)"
  [[ -n "$st" && "$st" != *unmanaged* ]]
}

rascal_wifi_manager() {
  WIFI_MGR=none; WIFI_MGR_UNIT=""; WIFI_CTRL_OK=0; WIFI_CONF_USED=0
  local cand
  for cand in "$WIFI_SERVICE" "netplan-wpa-${WIFI_IF}.service" "wpa_supplicant@${WIFI_IF}.service"; do
    if rascal_unit_loaded "$cand" && systemctl is-active --quiet "$cand" 2>/dev/null; then WIFI_MGR=service; WIFI_MGR_UNIT="$cand"; break; fi
  done
  if [[ "$WIFI_MGR" == "none" ]] && rascal_nm_manages_wifi; then WIFI_MGR=networkmanager; fi
  timeout 5 wpa_cli -p "$WPA_CTRL" -i "$WIFI_IF" ping 2>/dev/null | grep -q PONG && WIFI_CTRL_OK=1
  [[ "$WIFI_MGR" == "none" ]] && (( WIFI_CTRL_OK )) && WIFI_MGR=wpa-ctrl
  pgrep -af wpa_supplicant 2>/dev/null | grep -qF -- "$WPA_CONF" && WIFI_CONF_USED=1
  rascal_ensure_dirs
  rascal_write_kv_file "$WIFI_MGR_STATUS_FILE" 0644 "MANAGER=$WIFI_MGR" "UNIT=${WIFI_MGR_UNIT:--}" "CONFIGURED_SERVICE=$WIFI_SERVICE" \
    "CONFIGURED_SERVICE_LOADED=$(rascal_unit_loaded "$WIFI_SERVICE" && echo 1 || echo 0)" "CTRL_OK=$WIFI_CTRL_OK" "CONF_USED=$WIFI_CONF_USED" "AT_MONO=$(rascal_uptime)" 2>/dev/null || true
  return 0
}

# --- time synchronisation (chrony, no RTC) ---------------------------------------------
# Safe and rate-limited: online → refresh (re-resolve source names) → burst. chrony is restarted
# only when it still has no sources, at most every TIME_RESTART_MIN_INTERVAL seconds. Its
# configuration (NTS sources) is never touched. Prints key=value lines (result=..., synchronized=...).
rascal_time_synced() { [[ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" == "yes" ]]; }

rascal_time_sync() { # reason
  if ! command -v chronyc >/dev/null 2>&1; then echo "result=not-installed"; echo "synchronized=no"; return 3; fi
  if rascal_time_synced; then echo "result=synced"; echo "synchronized=yes"; return 0; fi
  if ! ip -4 route show default dev "$WIFI_IF" 2>/dev/null | grep -q default; then echo "result=no-network"; echo "synchronized=no"; return 4; fi
  rascal_ensure_dirs
  local now last_burst last_restart sources i
  now="$(rascal_uptime)"
  last_burst="$(rascal_get_kv "$TIME_STATE_FILE" LAST_BURST)"; [[ "$last_burst" =~ ^[0-9]+$ ]] || last_burst=-100000
  last_restart="$(rascal_get_kv "$TIME_STATE_FILE" LAST_RESTART)"; [[ "$last_restart" =~ ^[0-9]+$ ]] || last_restart=-100000
  if (( now - last_burst < TIME_BURST_MIN_INTERVAL )); then echo "result=rate-limited"; echo "synchronized=no"; return 5; fi
  rascal_write_kv_file "$TIME_STATE_FILE" 0644 "LAST_BURST=$now" "LAST_RESTART=$last_restart"
  rascal_log "time sync ($1): chronyc online/refresh/burst"
  chronyc online >/dev/null 2>&1 || true
  chronyc refresh >/dev/null 2>&1 || true
  chronyc burst 4/4 >/dev/null 2>&1 || true
  for (( i = 0; i < 20; i++ )); do rascal_time_synced && { echo "result=burst"; echo "synchronized=yes"; return 0; }; sleep 1; done
  sources="$(chronyc -n -c sources 2>/dev/null | grep -c . || true)"
  if (( ${sources:-0} == 0 )) && (( now - last_restart >= TIME_RESTART_MIN_INTERVAL )); then
    rascal_log "time sync: chrony has no sources — restarting chrony.service (rate-limited)"
    rascal_write_kv_file "$TIME_STATE_FILE" 0644 "LAST_BURST=$now" "LAST_RESTART=$now"
    systemctl restart chrony.service || true
    sleep 3
    chronyc online >/dev/null 2>&1 || true
    chronyc burst 4/4 >/dev/null 2>&1 || true
    for (( i = 0; i < 20; i++ )); do rascal_time_synced && { echo "result=restarted"; echo "synchronized=yes"; return 0; }; sleep 1; done
    echo "result=restarted"; echo "synchronized=no"; return 0
  fi
  echo "result=pending"; echo "synchronized=no"
  echo "detail=sources=${sources:-0}"
  return 0
}

# --- rollback (independent: runs in the guard / its own systemd unit) -------------------------
# Bounded by ROLLBACK_MAX_SECONDS. Every step is reported with its real outcome in the
# world-readable rollback.status (STEP=id:status:seconds:detail), so the panel can show what
# actually happened. A previous channel that is no longer allowed (quarantine, regulatory) is
# replaced by the last verified safe channel.
RB_STEPS=()
RB_START=0

rascal_rollback_publish() { # state [detail]
  rascal_ensure_dirs
  local lines=("ID=${TXN_ID:-}" "STATE=$1" "DETAIL=${2:-}" "STARTED_MONO=$RB_START" "UPDATED_MONO=$(rascal_uptime)")
  local x; for x in ${RB_STEPS[@]+"${RB_STEPS[@]}"}; do lines+=("STEP=$x"); done
  rascal_write_kv_file "$ROLLBACK_STATUS_FILE" 0644 "${lines[@]}"
}

rb_step() { # id status seconds detail
  local d="${4:-}"; d="${d//$'\n'/ }"
  RB_STEPS+=("$1:$2:$3:${d:0:300}")
  rascal_rollback_publish running
}

rb_left() { echo $(( RB_START + ROLLBACK_MAX_SECONDS - $(rascal_uptime) )); }

rascal_rollback() {
  local reason="$1" t sta target_ch target_hw detail ok=1 retry=0 now
  rascal_txn_read || { rascal_log "rollback: no open transaction"; return 0; }
  RB_STEPS=(); RB_START="$(rascal_uptime)"
  now="$RB_START"
  (( TXN_ATTEMPTS > 0 )) && retry=1
  # Terminal: never more than ROLLBACK_MAX_ATTEMPTS (also stops records left with a higher count).
  if (( TXN_ATTEMPTS >= ROLLBACK_MAX_ATTEMPTS )); then
    rascal_txn_give_up "rollback not verified after $TXN_ATTEMPTS attempt(s)${TXN_LAST_DETAIL:+: $TXN_LAST_DETAIL}"
    rascal_rollback_publish failed "gave up after $TXN_ATTEMPTS attempt(s); record kept, local access is protected by the guard"
    return 3
  fi
  # Retries are spaced out (same boot only); the guard timer calls again later.
  if [[ -n "$TXN_LAST_ATTEMPT" ]] && (( now - TXN_LAST_ATTEMPT < ROLLBACK_RETRY_INTERVAL )) && [[ "$reason" != manual* ]]; then
    return 2
  fi
  rascal_rollback_publish running "started ($reason, attempt $(( TXN_ATTEMPTS + 1 ))/$ROLLBACK_MAX_ATTEMPTS)"
  rascal_log "rollback of $TXN_KIND $TXN_ID started ($reason, attempt $(( TXN_ATTEMPTS + 1 ))/$ROLLBACK_MAX_ATTEMPTS${TXN_FROM_PREVIOUS_BOOT:+, previous boot=$TXN_FROM_PREVIOUS_BOOT})"
  rascal_wifi_manager
  rascal_ap_health || true
  local ap_ok_now=0; (( H_SERVICE && H_BROADCAST && H_IP && H_DHCP )) && ap_ok_now=1

  if [[ "$TXN_KIND" == "wifi.connect" ]]; then
    # The interrupted connection only ever existed in memory (temporary network entry, never saved).
    # After a reboot it is gone: disconnecting the station now would only cut a working connection.
    t="$(rascal_uptime)"
    if (( TXN_FROM_PREVIOUS_BOOT )); then
      rb_step wifi_disconnect skipped 0 "transaction from an earlier boot: the interrupted connection no longer exists"
    elif [[ "$WIFI_MGR" == "networkmanager" ]]; then
      rb_step wifi_disconnect skipped 0 "NetworkManager manages $WIFI_IF; it is asked to reconnect below"
    elif (( WIFI_CTRL_OK )) && timeout 10 wpa_cli -p "$WPA_CTRL" -i "$WIFI_IF" disconnect >/dev/null 2>&1; then
      ip -4 addr flush dev "$WIFI_IF" scope global 2>/dev/null || true
      rb_step wifi_disconnect ok $(( $(rascal_uptime) - t )) ""
    else
      rb_step wifi_disconnect skipped 0 "no wpa_supplicant control interface for $WIFI_IF"
    fi

    t="$(rascal_uptime)"
    local restored=0 backup="$BACKUP_DIR/$TXN_WIFI_BACKUP.wpa.conf"
    if (( WIFI_CONF_USED )) && [[ "$TXN_WIFI_BACKUP" =~ ^[0-9]{8}T[0-9]{6}$ && -f "$backup" ]] && ! cmp -s "$backup" "$WPA_CONF"; then
      cp -p "$backup" "$WPA_CONF"; restored=1
    fi
    case "$WIFI_MGR" in
      service|wpa-ctrl)
        if (( ! WIFI_CONF_USED )); then
          rb_step wifi_restore skipped 0 "the running wpa_supplicant does not use $WPA_CONF; nothing to restore"
        elif (( ! restored )) && (( TXN_FROM_PREVIOUS_BOOT )); then
          rb_step wifi_restore skipped 0 "configuration already matches the backup"
        elif (( WIFI_CTRL_OK )) && timeout 15 wpa_cli -p "$WPA_CTRL" -i "$WIFI_IF" reconfigure 2>/dev/null | grep -q OK; then
          rb_step wifi_restore ok $(( $(rascal_uptime) - t )) "$( (( restored )) && echo "backup $TXN_WIFI_BACKUP restored" || echo "configuration reloaded")"
        elif [[ -n "$WIFI_MGR_UNIT" ]] && timeout 60 systemctl restart "$WIFI_MGR_UNIT" 8>&-; then
          rb_step wifi_restore ok $(( $(rascal_uptime) - t )) "restarted $WIFI_MGR_UNIT"
        else
          rb_step wifi_restore failed $(( $(rascal_uptime) - t )) "could not reload the Wi-Fi configuration (manager: $WIFI_MGR ${WIFI_MGR_UNIT:-})"; ok=0
        fi ;;
      networkmanager)
        if timeout 30 nmcli device connect "$WIFI_IF" >/dev/null 2>&1; then
          rb_step wifi_restore ok $(( $(rascal_uptime) - t )) "NetworkManager reconnected $WIFI_IF with its own profiles"
        else
          rb_step wifi_restore skipped $(( $(rascal_uptime) - t )) "NetworkManager manages $WIFI_IF (it reconnects on its own); no service restarted"
        fi ;;
      *)
        rb_step wifi_restore skipped 0 "no Wi-Fi manager found for $WIFI_IF (configured $WIFI_SERVICE is not installed/active); nothing restarted" ;;
    esac
  fi

  if [[ "$TXN_KIND" == "ap.config" && "$TXN_AP_BACKUP" =~ ^[0-9]{8}T[0-9]{6}$ && -f "$BACKUP_DIR/$TXN_AP_BACKUP.hostapd.conf" ]]; then
    local dns_note=""
    if [[ -f "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf" ]] && ! rascal_dnsmasq_matches_ap_network "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf"; then
      dns_note="; DHCP backup belongs to another subnet (not $AP_ADDRESS) — current DHCP configuration kept"
    elif [[ -f "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf" ]] && ! cmp -s "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf" "$DNSMASQ_CONF"; then
      cp -p "$BACKUP_DIR/$TXN_AP_BACKUP.dnsmasq.conf" "$DNSMASQ_CONF"; dns_note="; DHCP configuration restored"
    fi
    if cmp -s "$BACKUP_DIR/$TXN_AP_BACKUP.hostapd.conf" "$HOSTAPD_CONF"; then
      rb_step ap_restore skipped 0 "configuration already matches backup $TXN_AP_BACKUP$dns_note"
    else
      cp -p "$BACKUP_DIR/$TXN_AP_BACKUP.hostapd.conf" "$HOSTAPD_CONF"
      rb_step ap_restore ok 0 "backup $TXN_AP_BACKUP restored$dns_note"
      ap_ok_now=0   # the configuration changed: the AP must be restarted with it
    fi
  fi

  # A healthy access point is left alone after a reboot and on retries: interrupting working local
  # access again cannot make a failed rollback succeed.
  if (( ap_ok_now )) && (( TXN_FROM_PREVIOUS_BOOT || retry )); then
    rb_step ap_channel skipped 0 "access point healthy on channel ${H_CHANNEL:-?}; not interrupted"
  else
    # Target channel: the previous one if the AP may still use it, else the last verified safe one.
    target_ch="$(rascal_get_kv "$HOSTAPD_CONF" channel)"; target_hw="$(rascal_get_kv "$HOSTAPD_CONF" hw_mode)"
    if rascal_valid_channel "$TXN_PREV_CHANNEL" "$TXN_PREV_HW_MODE"; then target_ch="$TXN_PREV_CHANNEL"; target_hw="$TXN_PREV_HW_MODE"; fi
    if rascal_ap_channel_allowed "$target_ch" "$target_hw"; then
      detail="channel $target_ch"
    else
      detail="channel $target_ch not allowed ($AP_DENY_REASON)"
      rascal_safe_channel; target_ch="$SAFE_CH"; target_hw="$SAFE_HW"; detail+="; safe channel $target_ch"
    fi
    rascal_override_write "$target_ch" "$target_hw" 300
    rascal_apply_channel "$target_ch" "$target_hw"
    rb_step ap_channel ok 0 "$detail"

    t="$(rascal_uptime)"
    if rascal_ap_health && [[ "${H_CHANNEL:-}" == "$target_ch" ]]; then
      rb_step ap_start skipped 0 "already AP-ENABLED on channel $target_ch"
    elif (( $(rb_left) <= 0 )); then
      rb_step ap_start skipped 0 "rollback deadline reached"; ok=0
    elif rascal_ap_restart_tracked "$target_ch"; then
      rb_step ap_start ok $(( $(rascal_uptime) - t )) "AP-ENABLED on channel $target_ch (${AP_PHASES:-})"
    else
      detail="${AP_FAIL:-failed} (${AP_PHASES:-no hostapd state})"
      if [[ -n "${AP_FALLBACK_CH:-}" ]]; then
        rb_step ap_start ok $(( $(rascal_uptime) - t )) "channel $target_ch: $detail; AP-ENABLED on fallback channel $AP_FALLBACK_CH"
      elif rascal_ap_fallback_safe "${AP_FAIL:-rollback}" && rascal_ap_restart_tracked "$SAFE_CH"; then
        rb_step ap_start ok $(( $(rascal_uptime) - t )) "channel $target_ch: $detail; AP-ENABLED on safe channel $SAFE_CH"
      else
        rb_step ap_start failed $(( $(rascal_uptime) - t )) "$detail"; ok=0
      fi
    fi
  fi

  t="$(rascal_uptime)"
  if rascal_ap_recover; then rb_step local_access ok $(( $(rascal_uptime) - t )) "AP address and DHCP up on channel ${H_CHANNEL:-?}"
  else rb_step local_access failed $(( $(rascal_uptime) - t )) "${H_ISSUES% }"; ok=0; fi

  # Only now let wlan0 reconnect: the AP is back on the previous channel.
  if [[ "$TXN_KIND" == "wifi.connect" ]]; then
    t="$(rascal_uptime)"
    if (( TXN_FROM_PREVIOUS_BOOT )) || [[ "$WIFI_MGR" == "networkmanager" || "$WIFI_MGR" == "none" ]]; then
      rb_step wifi_reconnect skipped 0 "not needed (${WIFI_MGR}$( (( TXN_FROM_PREVIOUS_BOOT )) && echo ', earlier boot'))"
    else
      timeout 10 wpa_cli -p "$WPA_CTRL" -i "$WIFI_IF" reconnect >/dev/null 2>&1 || true
      local i; for (( i = 0; i < 30 && $(rb_left) > 0; i++ )); do rascal_sta_channel >/dev/null && break; sleep 1; done
      if sta="$(rascal_sta_channel)"; then rb_step wifi_reconnect ok $(( $(rascal_uptime) - t )) "station on channel $sta"
      else rb_step wifi_reconnect ok $(( $(rascal_uptime) - t )) "no station connection (valid result when none existed or the previous network is out of reach)"; fi
    fi
  fi

  t="$(rascal_uptime)"
  if (( ok )) && rascal_wait_ap_healthy 20; then
    rascal_ap_health || true
    (( H_DRIFT )) && rascal_sync_channel_config || true
    rascal_override_clear
    rb_step guard_verify ok $(( $(rascal_uptime) - t )) "local access verified on channel ${H_CHANNEL:-?}"
    rascal_txn_clear
    rascal_rollback_publish verified "rollback completed and verified (AP radio channel ${H_CHANNEL:-?})"
    rascal_log "rollback of $TXN_KIND $TXN_ID completed and verified (AP radio channel ${H_CHANNEL:-?}, station ${sta:-none}, Wi-Fi manager $WIFI_MGR)"
    return 0
  fi
  rascal_ap_health || true
  local why; why="$(printf '%s\n' ${RB_STEPS[@]+"${RB_STEPS[@]}"} | awk -F: '$2 == "failed" { d = $0; sub(/^[^:]*:[^:]*:[^:]*:/, "", d); printf "%s%s: %s", sep, $1, d; sep = "; " }')"
  [[ -n "$why" ]] || why="${H_ISSUES% }"
  rb_step guard_verify failed $(( $(rascal_uptime) - t )) "$why"
  TXN_ATTEMPTS=$(( TXN_ATTEMPTS + 1 )); TXN_LAST_DETAIL="$why"
  if (( TXN_ATTEMPTS >= ROLLBACK_MAX_ATTEMPTS )); then
    rascal_txn_give_up "rollback not verified after $TXN_ATTEMPTS attempt(s): $why"
    rascal_rollback_publish failed "not verified ($why); gave up after $TXN_ATTEMPTS attempt(s) — record kept, local access stays protected by the guard"
    return 3
  fi
  rascal_txn_write "$TXN_KIND" "$TXN_ID" "$TXN_DEADLINE" "${TXN_WIFI_BACKUP:--}" "${TXN_AP_BACKUP:--}" "${TXN_PREV_CHANNEL:--}" "${TXN_PREV_HW_MODE:--}" "$TXN_ATTEMPTS" "$TXN_BOOT_ID" "$(rascal_uptime)" "$why"
  rascal_rollback_publish failed "not verified: $why — retry $(( TXN_ATTEMPTS + 1 ))/$ROLLBACK_MAX_ATTEMPTS in ≥${ROLLBACK_RETRY_INTERVAL}s"
  rascal_log "rollback of $TXN_KIND $TXN_ID NOT verified (attempt $TXN_ATTEMPTS/$ROLLBACK_MAX_ATTEMPTS): $why"
  return 1
}
