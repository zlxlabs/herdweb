#!/usr/bin/env bash
# Install the production user service. --enable is optional and reversible.
set -euo pipefail

if [[ "$#" -ne 0 && ( "$#" -ne 1 || "$1" != --enable ) ]]; then
  printf 'usage: %s [--enable]\n' "$0" >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
UNIT_SOURCE="${REPO_ROOT}/systemd/herdweb.service"
UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
UNIT_TARGET="${UNIT_DIR}/herdweb.service"

[[ -f "$UNIT_SOURCE" ]] || { printf 'install-prod: missing %s\n' "$UNIT_SOURCE" >&2; exit 2; }
install -Dm644 "$UNIT_SOURCE" "$UNIT_TARGET"
systemctl --user daemon-reload
printf 'installed %s\n' "$UNIT_TARGET"

if [[ "$#" -eq 1 ]]; then
  systemctl --user enable --now herdweb.service
  printf 'enabled herdweb.service\n'
else
  printf 'enable with: systemctl --user enable --now herdweb.service\n'
fi
