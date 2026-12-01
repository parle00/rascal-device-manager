#!/usr/bin/env bash
# =============================================================================
# migrate-ap-network.sh — move the device's own access point network to another subnet
# (default: the pre-1.1.4 192.168.1.1/24 → 192.168.50.1/24, DHCP 192.168.50.10–192.168.50.200).
#
#   sudo ./migrate-ap-network.sh plan    [--to 192.168.50.1/24] [--dhcp START,END]   read-only
#   sudo ./migrate-ap-network.sh apply   [--to …] [--dhcp …] [--confirm-within MIN]
#   sudo ./migrate-ap-network.sh confirm                                            finish
#   sudo ./migrate-ap-network.sh revert  [<stamp>]                                  undo
#   sudo ./migrate-ap-network.sh status
#
# What changes (one place for the network: /etc/rascal-device-manager/ap-network.conf)
#   * ap-network.conf        AP_ADDRESS / AP_DHCP_START / AP_DHCP_END (read by the panel, the AP
#                            start-up scripts, the guard and this script)
#   * dnsmasq-ap0.conf       old AP address and DHCP range replaced (other options kept)
#   * rascal.env             HOST=<old address> → HOST=ap, ALLOWED_CLIENT_CIDRS <old net> → ap,
#                            AP_ADDRESS / AP_DHCP_* lines removed (the file above is the source)
#   * helper.conf            legacy AP_ADDRESS line removed
# Never touched: Wi-Fi networks (wpa-wlan0.conf), hostapd SSID/password/channel, the database,
# users, device identity, Netplan/NetworkManager files, firewall rules (reported, not changed).
#
# Safety
#   * Refuses while a network transaction or another migration is open, when another interface
#     already uses the target subnet (uplink conflict), or when files outside this project still
#     assign the old address (Netplan, systemd-networkd, NetworkManager, ifupdown, dhcpcd).
#   * `apply` keeps the OLD address on ap0 next to the new one, so existing sessions (SSH, the
#     panel) survive; DHCP hands out the new range; the panel listens on the new address.
#     A transient systemd timer reverts everything after --confirm-within minutes (default 15)
#     unless `confirm` is run — independent of SSH and of the panel.
#   * If the panel does not answer on the new address within 45 s, `apply` reverts at once.
#   * Old DHCP backups can never restore the previous subnet (rascal_dnsmasq_matches_ap_network);
#     they are archived on `confirm`.
# =============================================================================
set -euo pipefail
COMMON=/usr/local/lib/rascal-device-manager/rascal-common.sh
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
[[ -f "$COMMON" ]] || { echo "$COMMON not found — run scripts/update.sh (1.1.4) first" >&2; exit 1; }
# shellcheck source=../deploy/system/rascal-common.sh
source "$COMMON"
RASCAL_TAG=rascal-ap-network
rascal_load_conf
rascal_ensure_dirs

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
ENV_FILE=/etc/rascal-device-manager/rascal.env
APP_SERVICE=rascal-device-manager.service
MIG_DIR=$STATE_DIR/ap-network-migration
UNIT=rascal-ap-network-revert

cmd="${1:-}"; shift || true
TARGET=192.168.50.1/24; DHCP=""; CONFIRM_MIN=15
while (( $# )); do
  case "$1" in
    --to) TARGET="${2:-}"; shift 2 ;;
    --dhcp) DHCP="${2:-}"; shift 2 ;;
    --confirm-within) CONFIRM_MIN="${2:-}"; shift 2 ;;
    *) [[ "$cmd" == "revert" && "$1" =~ ^[0-9]{8}T[0-9]{6}$ ]] && { REVERT_STAMP="$1"; shift; continue; }
       echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; rascal_log "$*" 2>/dev/null || true; }
die() { say "ERROR: $*"; exit 1; }

OLD_ADDRESS="$AP_ADDRESS"; OLD_IP="${AP_ADDRESS%/*}"; OLD_PREFIX="${AP_ADDRESS#*/}"
OLD_START="$AP_DHCP_START"; OLD_END="$AP_DHCP_END"; OLD_SOURCE="$AP_NETWORK_SOURCE"

validate_target() {
  [[ "$TARGET" =~ ^[0-9.]+/[0-9]{1,2}$ ]] && rascal_valid_ipv4 "${TARGET%/*}" || die "invalid --to $TARGET (expected e.g. 192.168.50.1/24)"
  NEW_IP="${TARGET%/*}"; NEW_PREFIX="${TARGET#*/}"
  (( NEW_PREFIX >= 16 && NEW_PREFIX <= 30 )) || die "prefix /$NEW_PREFIX not supported (16..30)"
  if [[ -z "$DHCP" ]]; then
    (( NEW_PREFIX == 24 )) || die "--dhcp START,END is required for a /$NEW_PREFIX network"
    DHCP="${NEW_IP%.*}.10,${NEW_IP%.*}.200"
  fi
  NEW_START="${DHCP%,*}"; NEW_END="${DHCP#*,}"
  rascal_valid_ipv4 "$NEW_START" && rascal_valid_ipv4 "$NEW_END" || die "invalid --dhcp $DHCP"
  local net; net="$(rascal_net_of "$NEW_IP" "$NEW_PREFIX")"
  for x in "$NEW_START" "$NEW_END"; do [[ "$(rascal_net_of "$x" "$NEW_PREFIX")" == "$net" ]] || die "$x is not inside $TARGET"; done
  (( $(rascal_ip_to_int "$NEW_START") <= $(rascal_ip_to_int "$NEW_END") )) || die "DHCP start after end"
  local a; a="$(rascal_ip_to_int "$NEW_IP")"
  (( a < $(rascal_ip_to_int "$NEW_START") || a > $(rascal_ip_to_int "$NEW_END") )) || die "the AP address $NEW_IP must not be inside the DHCP range"
}

# Replace exact IPv4 tokens (never a prefix of a longer address).
replace_ip() { # file old new
  local o="${2//./\\.}"
  sed -E -i "s/(^|[^0-9.])${o}([^0-9]|$)/\\1${3}\\2/g; s/(^|[^0-9.])${o}([^0-9]|$)/\\1${3}\\2/g" "$1"
}

ERRORS=(); WARNINGS=()
checks() {
  ERRORS=(); WARNINGS=()
  [[ -f "$AP_NET_TRANSITION_FILE" ]] && ERRORS+=("an AP network migration is pending ($(rascal_get_kv "$AP_NET_TRANSITION_FILE" OLD_ADDRESS) → $(rascal_get_kv "$AP_NET_TRANSITION_FILE" NEW_ADDRESS)): run '$0 confirm' or '$0 revert' first")
  rascal_txn_read && ERRORS+=("a network transaction is open ($TXN_KIND $TXN_ID): wait for it (rascal-network-guard status)")
  # Another interface already in the target subnet → routing conflict (uplink, Ethernet, VPN …).
  local ifc addr
  while read -r ifc addr; do
    [[ "$ifc" == "$AP_IF" || "$ifc" == "lo" ]] && continue
    if rascal_subnets_overlap "${addr%/*}" "${addr#*/}" "$NEW_IP" "$NEW_PREFIX"; then
      ERRORS+=("$ifc has $addr, which overlaps the new AP network $TARGET (uplink subnet conflict) — choose another --to")
    fi
  done < <(ip -4 -o addr show scope global 2>/dev/null | awk '{ print $2, $4 }')
  # Files outside this project that assign the old address would bring it back.
  local f
  for f in /etc/netplan /etc/systemd/network /etc/NetworkManager/system-connections /etc/network/interfaces /etc/network/interfaces.d /etc/dhcpcd.conf; do
    [[ -e "$f" ]] || continue
    while read -r hit; do [[ -n "$hit" ]] && ERRORS+=("$hit still contains $OLD_IP — change it manually first (not modified by this script)"); done < <(grep -rlsw -F "$OLD_IP" "$f" 2>/dev/null || true)
  done
  # dnsmasq: after replacing the AP address and DHCP range nothing of the old subnet may remain.
  if [[ -f "$DNSMASQ_CONF" ]]; then
    local tmp; tmp="$(mktemp)"; cp "$DNSMASQ_CONF" "$tmp"
    replace_ip "$tmp" "$OLD_IP" "$NEW_IP"; replace_ip "$tmp" "$OLD_START" "$NEW_START"; replace_ip "$tmp" "$OLD_END" "$NEW_END"
    local leftover; leftover="$(grep -nE '^[^#]' "$tmp" | grep -E "(^|[^0-9.])${OLD_IP%.*}\.[0-9]{1,3}([^0-9]|$)" || true)"
    [[ -z "$leftover" ]] || ERRORS+=("$DNSMASQ_CONF has further addresses of the old subnet (e.g. static leases): $(tr '\n' ' ' <<<"$leftover") — adjust them manually")
    if command -v dnsmasq >/dev/null 2>&1 && ! dnsmasq --test -C "$tmp" >/dev/null 2>&1; then ERRORS+=("the converted dnsmasq configuration does not pass 'dnsmasq --test'"); fi
    rm -f "$tmp"
  else
    ERRORS+=("$DNSMASQ_CONF not found")
  fi
  # Reported only.
  local fw; fw="$( { iptables-save 2>/dev/null; nft list ruleset 2>/dev/null; } | grep -F "${OLD_IP%.*}." || true)"
  [[ -z "$fw" ]] || WARNINGS+=("firewall rules mention the old subnet (not changed): $(head -n3 <<<"$fw" | tr '\n' ' ')")
  grep -qwF "$OLD_IP" /etc/hosts 2>/dev/null && WARNINGS+=("/etc/hosts mentions $OLD_IP (not changed)")
  local host; host="$(grep -E '^HOST=' "$ENV_FILE" 2>/dev/null | cut -d= -f2 || true)"
  [[ -z "$host" || "$host" == "$OLD_IP" || "$host" == "ap" ]] || WARNINGS+=("rascal.env HOST=$host is neither the AP address nor 'ap' — left unchanged")
  return 0
}

print_checks() {
  local x
  for x in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "  warning: $x"; done
  for x in ${ERRORS[@]+"${ERRORS[@]}"}; do echo "  BLOCKED: $x"; done
  (( ${#ERRORS[@]} == 0 ))
}

plan() {
  validate_target
  echo "== AP network migration plan (read-only) =="
  echo "current: $OLD_ADDRESS  DHCP $OLD_START–$OLD_END  (source: $OLD_SOURCE)"
  echo "target:  $TARGET  DHCP $NEW_START–$NEW_END"
  [[ "$OLD_ADDRESS" == "$TARGET" ]] && { echo "nothing to do: already on $TARGET"; return 0; }
  echo "files:   $AP_NETWORK_CONF, $DNSMASQ_CONF, $ENV_FILE (HOST/ALLOWED_CLIENT_CIDRS → ap), $RASCAL_CONF (legacy AP_ADDRESS removed)"
  echo "panel:   http://$OLD_IP → http://$NEW_IP (old address stays on $AP_IF until 'confirm')"
  checks
  if print_checks; then echo "RESULT: ready — run '$0 apply'"; else echo "RESULT: blocked"; return 1; fi
}

env_port() { local p; p="$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | cut -d= -f2 || true)"; echo "${p:-80}"; }

restart_services() {
  timeout 30 systemctl restart "$DHCP_SERVICE" 8>&- || say "warning: $DHCP_SERVICE restart failed"
  timeout 60 systemctl restart "$APP_SERVICE" 8>&- || say "warning: $APP_SERVICE restart failed"
}

wait_health() { # ip
  local i
  for (( i = 0; i < 45; i++ )); do
    curl -fsS --max-time 2 "http://$1:$(env_port)/api/health" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

apply() {
  validate_target
  [[ "$OLD_ADDRESS" == "$TARGET" ]] && { say "already on $TARGET — nothing to do"; exit 0; }
  rascal_lock 60 "ap-network-migrate" || die "network is busy ($LOCK_HOLDER)"
  checks
  print_checks || die "migration blocked (see above); nothing was changed"
  rascal_is_int "$CONFIRM_MIN" && (( CONFIRM_MIN >= 3 && CONFIRM_MIN <= 120 )) || die "--confirm-within must be 3..120 minutes"

  local stamp dir; stamp="$(date -u +%Y%m%dT%H%M%S)"; dir="$MIG_DIR/$stamp"
  install -d -m 0700 "$dir"
  if [[ -f "$AP_NETWORK_CONF" ]]; then cp -p "$AP_NETWORK_CONF" "$dir/ap-network.conf"; else : > "$dir/ap-network.absent"; fi
  cp -p "$DNSMASQ_CONF" "$dir/dnsmasq-ap0.conf"
  [[ -f "$ENV_FILE" ]] && cp -p "$ENV_FILE" "$dir/rascal.env"
  [[ -f "$RASCAL_CONF" ]] && cp -p "$RASCAL_CONF" "$dir/helper.conf"
  rascal_write_kv_file "$dir/state" 0600 "OLD_ADDRESS=$OLD_ADDRESS" "OLD_DHCP=$OLD_START,$OLD_END" "NEW_ADDRESS=$TARGET" "NEW_DHCP=$NEW_START,$NEW_END" "AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  say "backup: $dir"

  # 1. Configuration (the central file first).
  rascal_write_kv_file "$AP_NETWORK_CONF" 0644 \
    "# Local access point network — single source for the panel, the AP scripts, dnsmasq and the guard." \
    "# Change it only with scripts/migrate-ap-network.sh (it keeps local access during the switch)." \
    "AP_ADDRESS=$TARGET" "AP_DHCP_START=$NEW_START" "AP_DHCP_END=$NEW_END"
  local tmp; tmp="$(mktemp "$DNSMASQ_CONF.XXXXXX")"; cp -p "$DNSMASQ_CONF" "$tmp"
  replace_ip "$tmp" "$OLD_IP" "$NEW_IP"; replace_ip "$tmp" "$OLD_START" "$NEW_START"; replace_ip "$tmp" "$OLD_END" "$NEW_END"
  chmod --reference="$DNSMASQ_CONF" "$tmp"; chown --reference="$DNSMASQ_CONF" "$tmp"; mv -f "$tmp" "$DNSMASQ_CONF"
  if [[ -f "$ENV_FILE" ]]; then
    [[ "$(rascal_get_kv "$ENV_FILE" HOST)" == "$OLD_IP" ]] && rascal_set_kv "$ENV_FILE" HOST ap
    local cidrs; cidrs="$(rascal_get_kv "$ENV_FILE" ALLOWED_CLIENT_CIDRS)"
    if [[ -n "$cidrs" ]]; then
      local old_net; old_net="$(cut -d. -f1-3 <<<"$OLD_IP").0/$OLD_PREFIX"
      rascal_set_kv "$ENV_FILE" ALLOWED_CLIENT_CIDRS "$(tr ',' '\n' <<<"$cidrs" | sed "s#^${old_net}\$#ap#" | paste -sd, -)"
    fi
    for k in AP_ADDRESS AP_DHCP_START AP_DHCP_END; do rascal_set_kv "$ENV_FILE" "$k" "__DELETE__"; done
  fi
  [[ -f "$RASCAL_CONF" ]] && rascal_set_kv "$RASCAL_CONF" AP_ADDRESS "__DELETE__"

  # 2. Live: new address NEXT TO the old one, DHCP with the new range, panel on the new address.
  rascal_write_kv_file "$AP_NET_TRANSITION_FILE" 0644 "OLD_ADDRESS=$OLD_ADDRESS" "NEW_ADDRESS=$TARGET" "STAMP=$stamp" "BOOT_ID=$(rascal_boot_id)"
  AP_ADDRESS="$TARGET"; AP_DHCP_START="$NEW_START"; AP_DHCP_END="$NEW_END"
  ip addr add "$TARGET" dev "$AP_IF" 2>/dev/null || true
  restart_services
  if ! wait_health "$NEW_IP"; then
    say "the panel did not answer on http://$NEW_IP within 45 s — reverting now"
    exec 8>&-   # release the lock for the revert
    revert_to "$stamp"
    exit 1
  fi
  systemd-run --unit="$UNIT" --on-active="${CONFIRM_MIN}min" --timer-property=AccuracySec=5s \
    --description="Rascal AP network migration dead-man revert ($stamp)" "$SELF" revert "$stamp" >/dev/null
  say "APPLIED: AP network $TARGET (old $OLD_ADDRESS kept on $AP_IF for now)."
  echo
  echo "Next, within $CONFIRM_MIN minutes:"
  echo "  1. Reconnect your phone/computer to the device Wi-Fi (or renew its DHCP lease): it gets an address in $TARGET."
  echo "  2. Open http://$NEW_IP and log in."
  echo "  3. Run: sudo $SELF confirm"
  echo "Without 'confirm' everything is reverted automatically to $OLD_ADDRESS (timer $UNIT)."
}

confirm() {
  [[ -f "$AP_NET_TRANSITION_FILE" ]] || die "no pending migration"
  rascal_lock 60 "ap-network-confirm" || die "network is busy ($LOCK_HOLDER)"
  local stamp old; stamp="$(rascal_get_kv "$AP_NET_TRANSITION_FILE" STAMP)"; old="$(rascal_get_kv "$AP_NET_TRANSITION_FILE" OLD_ADDRESS)"
  systemctl stop "$UNIT.timer" 2>/dev/null || true
  systemctl reset-failed "$UNIT.service" "$UNIT.timer" 2>/dev/null || true
  rm -f "$AP_NET_TRANSITION_FILE"
  rascal_ap_assign_address || true   # removes the old address from ap0
  # Old DHCP backups belong to the previous subnet: archive them (rollbacks refuse them anyway).
  local f n=0
  install -d -m 0700 "$MIG_DIR/$stamp/old-dhcp-backups"
  for f in "$BACKUP_DIR"/*.dnsmasq.conf; do
    [[ -f "$f" ]] || continue
    rascal_dnsmasq_matches_ap_network "$f" || { mv -f "$f" "$MIG_DIR/$stamp/old-dhcp-backups/"; n=$(( n + 1 )); }
  done
  : > "$MIG_DIR/$stamp/CONFIRMED"
  say "CONFIRMED: AP network $AP_ADDRESS; old address $old removed from $AP_IF; $n old DHCP backup(s) archived in $MIG_DIR/$stamp/old-dhcp-backups"
}

revert_to() { # stamp
  local stamp="$1" dir="$MIG_DIR/$1"
  [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}$ && -d "$dir" ]] || die "unknown migration '$stamp'"
  [[ -f "$dir/CONFIRMED" ]] && die "migration $stamp was confirmed — run a new migration (--to $(rascal_get_kv "$dir/state" OLD_ADDRESS)) instead"
  rascal_lock 120 "ap-network-revert" || say "warning: network lock busy ($LOCK_HOLDER) — reverting anyway to restore local access"
  local old new; old="$(rascal_get_kv "$dir/state" OLD_ADDRESS)"; new="$(rascal_get_kv "$dir/state" NEW_ADDRESS)"
  say "REVERT: AP network back to $old (from $new)"
  if [[ -f "$dir/ap-network.absent" ]]; then rm -f "$AP_NETWORK_CONF"; else cp -p "$dir/ap-network.conf" "$AP_NETWORK_CONF"; fi
  cp -p "$dir/dnsmasq-ap0.conf" "$DNSMASQ_CONF"
  [[ -f "$dir/rascal.env" ]] && cp -p "$dir/rascal.env" "$ENV_FILE"
  [[ -f "$dir/helper.conf" ]] && cp -p "$dir/helper.conf" "$RASCAL_CONF"
  # Re-read the restored configuration from scratch.
  AP_ADDRESS=192.168.50.1/24; AP_NETWORK_SOURCE=default; rascal_load_conf
  [[ "$AP_ADDRESS" == "$old" ]] || AP_ADDRESS="$old"
  rm -f "$AP_NET_TRANSITION_FILE"
  rascal_ap_assign_address || true   # old address back, new one removed
  restart_services
  systemctl stop "$UNIT.timer" 2>/dev/null || true
  : > "$dir/REVERTED"
  wait_health "${old%/*}" && say "REVERTED: panel answers on http://${old%/*}" || say "REVERTED: panel not answering yet on http://${old%/*}; the network guard keeps local access"
}

status() {
  echo "AP network: $AP_ADDRESS  DHCP $AP_DHCP_START–$AP_DHCP_END  (source: $AP_NETWORK_SOURCE)"
  echo "ap0 addresses: $(ip -4 -o addr show dev "$AP_IF" 2>/dev/null | awk '{ print $4 }' | tr '\n' ' ')"
  [[ -f "$AP_NET_TRANSITION_FILE" ]] && echo "pending migration: $(tr '\n' ' ' < "$AP_NET_TRANSITION_FILE")" || echo "pending migration: none"
  systemctl list-timers "$UNIT.timer" --no-pager 2>/dev/null | sed -n 2p || true
  rascal_uplink_conflict && echo "UPLINK CONFLICT: $UPLINK_CONFLICT" || echo "uplink conflict: none"
}

case "$cmd" in
  plan) plan ;;
  apply) apply ;;
  confirm) confirm ;;
  revert)
    s="${REVERT_STAMP:-}"; [[ -n "$s" ]] || s="$(rascal_get_kv "$AP_NET_TRANSITION_FILE" STAMP 2>/dev/null || true)"
    [[ -n "$s" ]] || die "no pending migration; pass the stamp (ls $MIG_DIR)"
    revert_to "$s" ;;
  status) status ;;
  *) sed -n '2,12p' "$SELF"; exit 1 ;;
esac
