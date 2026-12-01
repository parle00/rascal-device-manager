#!/usr/bin/env bash
# =============================================================================
# Rascal Device Manager — installer for Raspberry Pi (Ubuntu Server, ARM64)
#
#   sudo ./scripts/install.sh [--mock] [--no-start] [--build]
#
# Run from an extracted release (npm run package) or a checkout of the repository.
#
# What it does
#   * creates the unprivileged system user "rascal"
#   * installs the app to /opt/rascal-device-manager and production dependencies
#   * creates /etc/rascal-device-manager/rascal.env (only if missing)
#   * installs the privileged helper, helper.conf (ALLOW_CHANGES=false) and sudoers rule
#   * installs and enables the systemd unit
#
# What it does NOT do
#   * it never modifies hostapd, dnsmasq, Netplan, wpa_supplicant or existing services
#   * it does not enable system changes — that is a manual step after validation
# =============================================================================
set -euo pipefail

APP_DIR=/opt/rascal-device-manager
ETC_DIR=/etc/rascal-device-manager
HELPER_DIR=/usr/local/lib/rascal-device-manager
HELPER_STATE=/var/lib/rascal-helper
SERVICE=rascal-device-manager.service
SERVICE_USER=rascal
MIN_NODE_MAJOR=20
MIN_NODE_MINOR=19

MODE=linux
START=1
BUILD=0
for arg in "$@"; do
  case "$arg" in
    --mock) MODE=mock ;;
    --no-start) START=0 ;;
    --build) BUILD=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

# --- preflight ------------------------------------------------------------------
[[ "$(uname -s)" == "Linux" ]] || fail "This installer only runs on Linux."
[[ $EUID -eq 0 ]] || fail "Run as root: sudo $0 $*"
command -v node >/dev/null || fail "Node.js is not installed. Install Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ (e.g. NodeSource 22.x)."
command -v npm >/dev/null || fail "npm is not installed."
NODE_VER="$(node -p 'process.versions.node')"
IFS=. read -r NODE_MAJOR NODE_MINOR _ <<<"$NODE_VER"
if (( NODE_MAJOR < MIN_NODE_MAJOR || (NODE_MAJOR == MIN_NODE_MAJOR && NODE_MINOR < MIN_NODE_MINOR) )); then
  fail "Node.js $NODE_VER found; ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ required."
fi
[[ "$(command -v node)" == "/usr/bin/node" ]] || warn "node is at $(command -v node); the systemd unit uses /usr/bin/node — adjust ExecStart if needed."
info "Architecture: $(uname -m), Node.js $NODE_VER, mode: $MODE"

if [[ ! -f "$SRC_DIR/dist/server/index.js" || ! -f "$SRC_DIR/dist/client/index.html" ]]; then
  if (( BUILD )); then
    info "Building from source (this can take several minutes on a Raspberry Pi)…"
    (cd "$SRC_DIR" && npm ci && npm run build)
  else
    fail "No build output found. Build on your computer (npm run build && npm run package) or re-run with --build."
  fi
fi

# --- user -------------------------------------------------------------------------
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  info "Creating system user $SERVICE_USER"
  useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
for grp in systemd-journal netdev; do
  getent group "$grp" >/dev/null && usermod -aG "$grp" "$SERVICE_USER" || warn "group $grp not found (logs or wpa_supplicant access may be limited)"
done

# --- application ----------------------------------------------------------------------
info "Installing application to $APP_DIR"
install -d -m 0755 "$APP_DIR"
rm -rf "$APP_DIR/dist"
cp -a "$SRC_DIR/dist" "$APP_DIR/"
for f in package.json package-lock.json README.md .env.example; do
  [[ -f "$SRC_DIR/$f" ]] && cp -a "$SRC_DIR/$f" "$APP_DIR/"
done
[[ -d "$SRC_DIR/docs" ]] && cp -a "$SRC_DIR/docs" "$APP_DIR/"
[[ -d "$SRC_DIR/deploy" ]] && cp -a "$SRC_DIR/deploy" "$APP_DIR/"
[[ -d "$SRC_DIR/scripts" ]] && cp -a "$SRC_DIR/scripts" "$APP_DIR/"
info "Installing production dependencies"
(cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund)
chown -R root:root "$APP_DIR"

# --- configuration -----------------------------------------------------------------------
install -d -m 0755 -o root -g root "$ETC_DIR"
# Central AP network (1.1.4 default 192.168.50.1/24). An existing file is kept.
if [[ ! -f "$ETC_DIR/ap-network.conf" ]]; then
  install -m 0644 -o root -g root "$SRC_DIR/deploy/system/ap-network.conf.example" "$ETC_DIR/ap-network.conf"
fi
if [[ ! -f "$ETC_DIR/rascal.env" ]]; then
  info "Creating $ETC_DIR/rascal.env"
  cat > "$ETC_DIR/rascal.env" <<ENV
# Rascal Device Manager — production configuration. See $APP_DIR/.env.example for all options.
DEVICE_MODE=$MODE
NODE_ENV=production
# "ap" = the access point address from /etc/rascal-device-manager/ap-network.conf
HOST=ap
PORT=80
DATA_DIR=/var/lib/rascal-device-manager
SERVE_CLIENT=true
CLIENT_DIST_DIR=$APP_DIR/dist/client
ALLOWED_CLIENT_CIDRS=ap
COOKIE_SECURE=false
LOG_LEVEL=info
# Keep false until the network integration has been validated (deploy/network-integration.md).
LINUX_ALLOW_SYSTEM_CHANGES=false
ENV
  chown root:"$SERVICE_USER" "$ETC_DIR/rascal.env"
  chmod 0640 "$ETC_DIR/rascal.env"
else
  info "Keeping existing $ETC_DIR/rascal.env"
fi

# --- privileged helper -------------------------------------------------------------------
info "Installing privileged helper"
install -d -m 0755 -o root -g root "$HELPER_DIR"
install -m 0755 -o root -g root "$SRC_DIR/deploy/helper/rascal-helper" "$HELPER_DIR/rascal-helper"
install -d -m 0700 -o root -g root "$HELPER_STATE"
if [[ ! -f "$ETC_DIR/helper.conf" ]]; then
  install -m 0644 -o root -g root "$SRC_DIR/deploy/helper/helper.conf.example" "$ETC_DIR/helper.conf"
fi
SUDOERS_TMP="$(mktemp)"
cp "$SRC_DIR/deploy/sudoers/rascal-device-manager" "$SUDOERS_TMP"
if visudo -cf "$SUDOERS_TMP" >/dev/null; then
  install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/rascal-device-manager
else
  rm -f "$SUDOERS_TMP"
  fail "sudoers rule failed validation; nothing installed in /etc/sudoers.d"
fi
rm -f "$SUDOERS_TMP"

# --- shared library, network guard, runtime dirs ---------------------------------------------
info "Installing shared library and independent network guard"
install -m 0644 -o root -g root "$SRC_DIR/deploy/system/rascal-common.sh" "$HELPER_DIR/rascal-common.sh"
install -m 0755 -o root -g root "$SRC_DIR/deploy/system/rascal-network-guard" "$HELPER_DIR/rascal-network-guard"
install -m 0644 -o root -g root "$SRC_DIR/deploy/system/rascal-helper.tmpfiles" /etc/tmpfiles.d/rascal-helper.conf
systemd-tmpfiles --create /etc/tmpfiles.d/rascal-helper.conf
install -m 0644 -o root -g root "$SRC_DIR/deploy/system/rascal-network-guard.service" /etc/systemd/system/rascal-network-guard.service
install -m 0644 -o root -g root "$SRC_DIR/deploy/system/rascal-network-guard.timer" /etc/systemd/system/rascal-network-guard.timer
# The AP start-up scripts (/usr/local/bin/rascal-ap-setup.sh, rascal-ap-ready.sh) are NOT
# replaced automatically. Reference versions: deploy/system/ — see deploy/MIGRATION-1.1.md.

# --- systemd -----------------------------------------------------------------------------
info "Installing systemd unit"
install -m 0644 -o root -g root "$SRC_DIR/deploy/rascal-device-manager.service" "/etc/systemd/system/$SERVICE"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl enable --now rascal-network-guard.timer >/dev/null
if (( START )); then
  systemctl restart "$SERVICE"
  sleep 3
  systemctl --no-pager --lines=0 status "$SERVICE" || true
fi

cat <<DONE

$(printf '\033[1;32m')Installation complete.$(printf '\033[0m')

  Panel:              http://$(grep -E '^AP_ADDRESS=' "$ETC_DIR/ap-network.conf" | cut -d= -f2 | cut -d/ -f1)  (connect to the device's Wi-Fi first)
  Initial password:   sudo cat /var/lib/rascal-device-manager/initial-admin-password.txt
                      (also printed in: journalctl -u $SERVICE)
  Logs:               journalctl -u $SERVICE -f
  Configuration:      $ETC_DIR/rascal.env

  System changes are DISABLED. The panel runs read-only until you:
    1. complete the manual steps in $APP_DIR/deploy/network-integration.md
    2. set LINUX_ALLOW_SYSTEM_CHANGES=true in $ETC_DIR/rascal.env
    3. set ALLOW_CHANGES=true in $ETC_DIR/helper.conf
    4. sudo systemctl restart $SERVICE

  Network guard:      systemctl status rascal-network-guard.timer
                      sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status

  hostapd, dnsmasq, Netplan, wpa_supplicant and the AP start-up scripts were NOT modified.
DONE
