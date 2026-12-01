#!/usr/bin/env bash
# =============================================================================
# Rascal Device Manager — in-place update with consistent automatic rollback
#
#   sudo ./scripts/update.sh        (run from the extracted NEW release directory)
#
# Before anything is replaced, the current state of EVERY managed component is backed up to
# /var/lib/rascal-helper/update-backup/<timestamp>/:
#   application (/opt/rascal-device-manager), privileged helper, shared library, network guard,
#   systemd units (panel + guard service/timer), tmpfiles rule and sudoers rule.
# If any step fails — or the new version does not answer /api/health, or the helper does not
# work through sudo — all of them are restored together and the previous version is restarted.
#
# Never touched: /etc/rascal-device-manager/* (rascal.env, helper.conf, wpa-wlan0.conf,
# hostapd-ap0.conf, dnsmasq-ap0.conf), the SQLite database and user accounts
# (/var/lib/rascal-device-manager), systemd drop-in overrides (*.service.d/), the AP start-up
# scripts and any PM2 applications.
# =============================================================================
set -Eeuo pipefail   # -E: the ERR trap (rollback) also fires inside functions

APP_DIR=/opt/rascal-device-manager
PREV_DIR=/opt/rascal-device-manager.prev
LIB_DIR=/usr/local/lib/rascal-device-manager
SERVICE=rascal-device-manager.service
ENV_FILE=/etc/rascal-device-manager/rascal.env
TXN_FILE=/var/lib/rascal-helper/transaction
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%S)"
BACKUP="/var/lib/rascal-helper/update-backup/$STAMP"

# Root-side files managed by this package (destination paths).
MANAGED_FILES=(
  "$LIB_DIR/rascal-common.sh"
  "$LIB_DIR/rascal-helper"
  "$LIB_DIR/rascal-network-guard"
  /etc/systemd/system/$SERVICE
  /etc/systemd/system/rascal-network-guard.service
  /etc/systemd/system/rascal-network-guard.timer
  /etc/tmpfiles.d/rascal-helper.conf
  /etc/sudoers.d/rascal-device-manager
)

info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || fail "Run as root: sudo $0"
[[ -d "$APP_DIR" ]] || fail "$APP_DIR not found — run install.sh first."
[[ -f "$SRC_DIR/dist/server/index.js" ]] || fail "No build output in $SRC_DIR/dist. Use a release package or run npm run build."
[[ "$SRC_DIR" != "$APP_DIR" ]] || fail "Run update.sh from the new release directory, not from $APP_DIR."
if [[ -f "$TXN_FILE" ]]; then
  fail "A network change is in progress or awaiting recovery ($TXN_FILE). Wait for it to finish (rascal-network-guard status) and retry."
fi

# --- AP network (1.1.4): one central file. An existing installation keeps its CURRENT network —
# the update never moves the access point to another subnet. ap-network.conf is created from the
# values in use (helper.conf AP_ADDRESS, else the managed dnsmasq range, else 192.168.1.1/24).
# Moving to 192.168.50.1/24 is a separate, guarded step: scripts/migrate-ap-network.sh.
AP_NETWORK_CONF=/etc/rascal-device-manager/ap-network.conf
if [[ ! -f "$AP_NETWORK_CONF" ]]; then
  cur=$(grep -E '^AP_ADDRESS=' /etc/rascal-device-manager/helper.conf 2>/dev/null | cut -d= -f2 | tr -d '"' || true)
  if [[ ! "$cur" =~ ^[0-9]+(\.[0-9]+){3}/[0-9]+$ ]]; then
    first=$(grep -E '^dhcp-range=' /etc/rascal-device-manager/dnsmasq-ap0.conf 2>/dev/null | head -n1 | cut -d= -f2- | tr ',' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n1 || true)
    if [[ -n "$first" ]]; then cur="${first%.*}.1/24"; else cur=192.168.1.1/24; fi
  fi
  base="${cur%/*}"; base="${base%.*}"
  info "Recording the current AP network in $AP_NETWORK_CONF: $cur (unchanged)"
  umask 022
  cat > "$AP_NETWORK_CONF" <<NET
# Local access point network — single source for the panel, the AP scripts, dnsmasq and the guard.
# Change it only with scripts/migrate-ap-network.sh (it keeps local access during the switch).
AP_ADDRESS=$cur
AP_DHCP_START=$base.10
AP_DHCP_END=$base.200
NET
  chown root:root "$AP_NETWORK_CONF"; chmod 0644 "$AP_NETWORK_CONF"
fi
AP_IP=$(grep -E '^AP_ADDRESS=' "$AP_NETWORK_CONF" | cut -d= -f2 | cut -d/ -f1)

HOST=$(grep -E '^HOST=' "$ENV_FILE" 2>/dev/null | cut -d= -f2 || true)
[[ "$HOST" == "ap" ]] && HOST="$AP_IP"
PORT=$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | cut -d= -f2 || true)
HEALTH_URL="http://${HOST:-127.0.0.1}:${PORT:-80}/api/health"

info "Current version: $(node -p "require('$APP_DIR/package.json').version" 2>/dev/null || echo unknown)"
info "New version:     $(node -p "require('$SRC_DIR/package.json').version")"

# --- 1. Prepare the new application outside the live directory (no downtime yet) -----------
info "Preparing new application files"
STAGE="$(mktemp -d /opt/rascal-device-manager.new.XXXXXX)"
cp -a "$SRC_DIR/dist" "$STAGE/"
for f in package.json package-lock.json README.md .env.example; do [[ -f "$SRC_DIR/$f" ]] && cp -a "$SRC_DIR/$f" "$STAGE/"; done
for d in docs deploy scripts; do [[ -d "$SRC_DIR/$d" ]] && cp -a "$SRC_DIR/$d" "$STAGE/"; done
(cd "$STAGE" && npm ci --omit=dev --no-audit --no-fund) || { rm -rf "$STAGE"; fail "npm ci failed; current installation left untouched"; }
chown -R root:root "$STAGE"
SUDOERS_TMP="$(mktemp)"
cp "$STAGE/deploy/sudoers/rascal-device-manager" "$SUDOERS_TMP"
visudo -cf "$SUDOERS_TMP" >/dev/null || { rm -rf "$STAGE" "$SUDOERS_TMP"; fail "new sudoers rule failed validation; nothing changed"; }

# --- 2. Back up every managed component ------------------------------------------------
info "Backing up current components to $BACKUP"
install -d -m 0700 -o root -g root "$BACKUP"
: > "$BACKUP/absent"
for f in "${MANAGED_FILES[@]}"; do
  if [[ -e "$f" ]]; then
    install -d -m 0700 "$BACKUP/files$(dirname "$f")"
    cp -a "$f" "$BACKUP/files$f"
  else
    echo "$f" >> "$BACKUP/absent"
  fi
done
GUARD_TIMER_WAS_ACTIVE=0
systemctl is-active --quiet rascal-network-guard.timer && GUARD_TIMER_WAS_ACTIVE=1
rm -rf "$PREV_DIR"
cp -a "$APP_DIR" "$PREV_DIR"

ROLLED_BACK=0
rollback() {
  (( ROLLED_BACK )) && return
  ROLLED_BACK=1
  trap - ERR
  set +e
  echo "Update failed — restoring the previous version of all components" >&2
  systemctl stop "$SERVICE" 2>/dev/null
  rm -rf "$APP_DIR"
  mv "$PREV_DIR" "$APP_DIR"
  for f in "${MANAGED_FILES[@]}"; do
    if [[ -e "$BACKUP/files$f" ]]; then cp -a "$BACKUP/files$f" "$f"
    elif grep -qxF "$f" "$BACKUP/absent"; then rm -f "$f"; fi
  done
  systemd-tmpfiles --create /etc/tmpfiles.d/rascal-helper.conf 2>/dev/null
  systemctl daemon-reload
  if (( GUARD_TIMER_WAS_ACTIVE )); then systemctl start rascal-network-guard.timer; else systemctl stop rascal-network-guard.timer 2>/dev/null; fi
  systemctl restart "$SERVICE"
  echo "Previous version restored (backup kept in $BACKUP)." >&2
  exit 1
}
trap rollback ERR

# --- 3. Switch (guard paused so it never runs a half-copied library) --------------------------
systemctl stop rascal-network-guard.timer 2>/dev/null || true
systemctl stop "$SERVICE"
rm -rf "$APP_DIR"
mv "$STAGE" "$APP_DIR"
chmod 0755 "$APP_DIR"

# Library first: the helper and guard source it. Each file is written atomically.
put() { # src dest mode
  local tmp="$2.new.$$"
  install -m "$3" -o root -g root "$1" "$tmp"
  mv -f "$tmp" "$2"
}
install -d -m 0755 -o root -g root "$LIB_DIR"
put "$APP_DIR/deploy/system/rascal-common.sh" "$LIB_DIR/rascal-common.sh" 0644
put "$APP_DIR/deploy/helper/rascal-helper" "$LIB_DIR/rascal-helper" 0755
put "$APP_DIR/deploy/system/rascal-network-guard" "$LIB_DIR/rascal-network-guard" 0755
put "$APP_DIR/deploy/system/rascal-helper.tmpfiles" /etc/tmpfiles.d/rascal-helper.conf 0644
systemd-tmpfiles --create /etc/tmpfiles.d/rascal-helper.conf
put "$APP_DIR/deploy/system/rascal-network-guard.service" /etc/systemd/system/rascal-network-guard.service 0644
put "$APP_DIR/deploy/system/rascal-network-guard.timer" /etc/systemd/system/rascal-network-guard.timer 0644
put "$APP_DIR/deploy/rascal-device-manager.service" "/etc/systemd/system/$SERVICE" 0644
put "$SUDOERS_TMP" /etc/sudoers.d/rascal-device-manager 0440
rm -f "$SUDOERS_TMP"
systemctl daemon-reload

# --- 4. Verify, otherwise roll everything back -------------------------------------------------
info "Checking the privileged helper through sudo"
sudo -u rascal sudo -n "$LIB_DIR/rascal-helper" txn-status >/dev/null || { echo "helper check failed" >&2; rollback; }
"$LIB_DIR/rascal-network-guard" status >/dev/null || { echo "guard check failed" >&2; rollback; }

systemctl start "$SERVICE" || rollback
info "Waiting for $HEALTH_URL"
for _ in $(seq 1 45); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    trap - ERR
    systemctl enable --now rascal-network-guard.timer >/dev/null
    info "Update successful."
    info "Previous application: $PREV_DIR — component backup: $BACKUP"
    if [[ "$AP_IP" != "192.168.50.1" ]]; then
      info "The access point network is still $AP_IP. To move it to 192.168.50.1/24 (guarded, auto-revert):"
      info "  sudo $APP_DIR/scripts/migrate-ap-network.sh plan   →   apply   →   confirm"
    fi
    exit 0
  fi
  sleep 1
done
rollback
