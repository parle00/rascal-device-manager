#!/usr/bin/env bash
# =============================================================================
# Rascal Device Manager — in-place update with automatic rollback
#
#   sudo ./scripts/update.sh        (run from the extracted NEW release directory)
#
# Keeps the previous version in /opt/rascal-device-manager.prev and restores it if
# the new version does not answer /api/health within 30 seconds.
# Configuration (/etc/rascal-device-manager) and data (/var/lib/...) are untouched.
# =============================================================================
set -euo pipefail

APP_DIR=/opt/rascal-device-manager
PREV_DIR=/opt/rascal-device-manager.prev
SERVICE=rascal-device-manager.service
ENV_FILE=/etc/rascal-device-manager/rascal.env
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || fail "Run as root: sudo $0"
[[ -d "$APP_DIR" ]] || fail "$APP_DIR not found — run install.sh first."
[[ -f "$SRC_DIR/dist/server/index.js" ]] || fail "No build output in $SRC_DIR/dist. Use a release package or run npm run build."
[[ "$SRC_DIR" != "$APP_DIR" ]] || fail "Run update.sh from the new release directory, not from $APP_DIR."

HOST=$(grep -E '^HOST=' "$ENV_FILE" 2>/dev/null | cut -d= -f2 || true)
PORT=$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | cut -d= -f2 || true)
HEALTH_URL="http://${HOST:-127.0.0.1}:${PORT:-80}/api/health"

info "Current version: $(node -p "require('$APP_DIR/package.json').version" 2>/dev/null || echo unknown)"
info "New version:     $(node -p "require('$SRC_DIR/package.json').version")"

info "Backing up current installation to $PREV_DIR"
rm -rf "$PREV_DIR"
cp -a "$APP_DIR" "$PREV_DIR"

rollback() {
  echo "Update failed — restoring previous version" >&2
  rm -rf "$APP_DIR"
  mv "$PREV_DIR" "$APP_DIR"
  systemctl restart "$SERVICE" || true
  exit 1
}

info "Installing new files"
STAGE="$(mktemp -d /opt/rascal-device-manager.new.XXXXXX)"
cp -a "$SRC_DIR/dist" "$STAGE/"
for f in package.json package-lock.json README.md .env.example; do [[ -f "$SRC_DIR/$f" ]] && cp -a "$SRC_DIR/$f" "$STAGE/"; done
for d in docs deploy scripts; do [[ -d "$SRC_DIR/$d" ]] && cp -a "$SRC_DIR/$d" "$STAGE/"; done
(cd "$STAGE" && npm ci --omit=dev --no-audit --no-fund) || { rm -rf "$STAGE"; fail "npm ci failed; current installation left untouched"; }
chown -R root:root "$STAGE"

systemctl stop "$SERVICE"
rm -rf "$APP_DIR"
mv "$STAGE" "$APP_DIR"
chmod 0755 "$APP_DIR"

# Root-side components are versioned with the app. Library first: the helper sources it.
HELPER_DIR=/usr/local/lib/rascal-device-manager
install -m 0644 -o root -g root "$APP_DIR/deploy/system/rascal-common.sh" "$HELPER_DIR/rascal-common.sh"
install -m 0755 -o root -g root "$APP_DIR/deploy/helper/rascal-helper" "$HELPER_DIR/rascal-helper"
install -m 0755 -o root -g root "$APP_DIR/deploy/system/rascal-network-guard" "$HELPER_DIR/rascal-network-guard"
install -m 0644 -o root -g root "$APP_DIR/deploy/system/rascal-helper.tmpfiles" /etc/tmpfiles.d/rascal-helper.conf
systemd-tmpfiles --create /etc/tmpfiles.d/rascal-helper.conf
install -m 0644 -o root -g root "$APP_DIR/deploy/system/rascal-network-guard.service" /etc/systemd/system/rascal-network-guard.service
install -m 0644 -o root -g root "$APP_DIR/deploy/system/rascal-network-guard.timer" /etc/systemd/system/rascal-network-guard.timer
install -m 0644 -o root -g root "$APP_DIR/deploy/rascal-device-manager.service" "/etc/systemd/system/$SERVICE"
SUDOERS_TMP="$(mktemp)"
cp "$APP_DIR/deploy/sudoers/rascal-device-manager" "$SUDOERS_TMP"
if visudo -cf "$SUDOERS_TMP" >/dev/null; then
  install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/rascal-device-manager
else
  echo "WARNING: new sudoers rule failed validation; keeping the existing one" >&2
fi
rm -f "$SUDOERS_TMP"
systemctl daemon-reload
systemctl enable --now rascal-network-guard.timer >/dev/null
systemctl start "$SERVICE" || rollback

info "Waiting for $HEALTH_URL"
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    info "Update successful. Previous version kept in $PREV_DIR"
    exit 0
  fi
  sleep 1
done
rollback
