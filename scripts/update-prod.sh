#!/usr/bin/env bash
# Update the production deployment: pull latest main, refresh deps, restart.
set -euo pipefail

PROD_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/herdweb"
UNIT_SOURCE="$PROD_DIR/systemd/herdweb.service"

health_fail() {
  printf 'UPDATE-PROD-HEALTH-FAILED: herdweb.service: %s\n' "$1" >&2
  exit 1
}

git -C "$PROD_DIR" pull --ff-only
unit_path="$(grep '^Environment=PATH=' "$UNIT_SOURCE")" || health_fail 'unit is missing Environment=PATH'
unit_path="${unit_path#Environment=PATH=}"
[[ -n "$unit_path" ]] || health_fail 'unit has an empty PATH'
restart_sec="$(grep '^RestartSec=' "$UNIT_SOURCE")" || health_fail 'unit is missing RestartSec'
restart_sec="${restart_sec#RestartSec=}"
[[ "$restart_sec" =~ ^[1-9][0-9]*$ ]] || health_fail 'unit RestartSec must be a positive number of seconds'

PATH="${unit_path//%h/"$HOME"}" pnpm --dir "$PROD_DIR" install --frozen-lockfile
systemctl --user restart herdweb.service || health_fail 'systemctl restart failed'
before="$(systemctl --user show --property=NRestarts --value herdweb.service)" || health_fail 'cannot read initial NRestarts'
[[ "$before" =~ ^[0-9]+$ ]] || health_fail 'missing or invalid initial NRestarts'
sleep "${HERDWEB_UPDATE_CHECK_WAIT_SECONDS:-$((restart_sec + 1))}" || health_fail 'observation wait failed'

state="$(systemctl --user show --property=ActiveState,NRestarts herdweb.service)" || health_fail 'cannot read service state'
active='' restarts=''
while IFS='=' read -r property value; do
  case "$property" in
    ActiveState) active="$value" ;;
    NRestarts) restarts="$value" ;;
  esac
done <<< "$state"
[[ "$active" == active ]] || health_fail "ActiveState=${active:-missing} (expected active)"
[[ "$restarts" =~ ^[0-9]+$ ]] || health_fail 'missing or invalid final NRestarts'
[[ "$restarts" == "$before" ]] || health_fail "NRestarts changed ($before -> $restarts)"

status="$(curl --disable --noproxy '*' -fsS --max-time 5 --output /dev/null \
  --write-out '%{http_code}' http://127.0.0.1:7681/)" || health_fail "local HTTP probe failed (status=${status:-unavailable})"
[[ "$status" == 200 ]] || health_fail "local HTTP status=$status (expected 200)"
printf 'production updated and restarted from %s\n' "$PROD_DIR"
