#!/usr/bin/env bash
# Production systemd and serve-prod.sh contract tests; no service is started.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
UNIT="$ROOT/systemd/herdweb.service"
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
has() { grep -F -- "$2" "$1" >/dev/null || fail "$3"; }

[[ -x "$ROOT/scripts/serve-prod.sh" ]] || fail 'serve-prod.sh is not executable'
[[ -x "$ROOT/scripts/install-prod.sh" ]] || fail 'install-prod.sh is not executable'
[[ -x "$ROOT/scripts/install-debug.sh" ]] || fail 'install-debug.sh is not executable'
[[ -x "$ROOT/scripts/update-prod.sh" ]] || fail 'update-prod.sh is not executable'
has "$UNIT" 'WorkingDirectory=%h/.local/share/herdweb' 'production path must be the XDG deployment clone'
has "$UNIT" 'ExecStart=%h/.local/share/herdweb/scripts/serve-prod.sh serve --host 127.0.0.1 --port 7681 -- herdr --session default' 'production command contract changed'
has "$UNIT" 'Environment=PATH=%h/.local/share/fnm/aliases/default/bin:%h/.local/bin:' 'production PATH must use fnm default alias'
has "$UNIT" 'Restart=always' 'production unit must restart after a signalled (SIGTERM) exit'
has "$UNIT" 'StartLimitIntervalSec=60' 'Restart=always needs a start limit to bound a crash loop'
grep -F -- 'node-versions/' "$UNIT" >/dev/null && fail 'production PATH must not pin node-versions'
grep -F -- '0.0.0.0' "$UNIT" >/dev/null && fail 'production unit must remain loopback-only'
grep -F -- '/home/' "$UNIT" >/dev/null && fail 'production unit must not embed an absolute home path (use %h)'
grep -Fx -- '[Install]' "$UNIT" >/dev/null || fail 'production unit must be installable'
has "$ROOT/scripts/install-prod.sh" 'UNIT_SOURCE="${REPO_ROOT}/systemd/herdweb.service"' 'prod installer must only install prod unit'
grep -F -- 'herdweb-debug.service' "$ROOT/scripts/install-prod.sh" >/dev/null && fail 'prod installer must not install debug unit'
has "$ROOT/scripts/install-debug.sh" 'UNIT_SOURCE="${REPO_ROOT}/systemd/herdweb-debug.service"' 'debug installer contract missing'

TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/xdg/systemd/user"
cat > "$TMP/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\0' "$#" "$@" >> "$CAPTURE"
EOF
chmod +x "$TMP/bin/systemctl"
install_prod() {
  CAPTURE="$TMP/systemctl.args" XDG_CONFIG_HOME="$TMP/xdg" PATH="$TMP/bin:/usr/bin:/bin" \
    "$ROOT/scripts/install-prod.sh" "$@"
}
TARGET="$TMP/xdg/systemd/user/herdweb.service"
printf '# previous local unit\n' > "$TMP/old.service"
cp "$TMP/old.service" "$TARGET"
for invalid in unknown empty extra; do
  case "$invalid" in
    unknown) args=(--unknown) ;;
    empty) args=('') ;;
    extra) args=(--enable --unknown) ;;
  esac
  rc=0
  install_prod "${args[@]}" > "$TMP/install.out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "installer did not reject $invalid argv (rc=$rc)"
  has "$TMP/install.out" 'usage:' 'installer did not explain valid syntax'
  cmp "$TMP/old.service" "$TARGET" || fail "installer changed the old unit for $invalid argv"
  [[ ! -e "$TMP/systemctl.args" ]] || fail "installer invoked systemctl for $invalid argv"
done

install_prod
cmp "$UNIT" "$TARGET" || fail 'installer did not copy the production unit'
printf '%s\0' 2 --user daemon-reload > "$TMP/expected"
cmp "$TMP/expected" "$TMP/systemctl.args" || fail 'installer emitted wrong argv without --enable'
rm "$TMP/systemctl.args"
cp "$TMP/old.service" "$TARGET"
install_prod --enable
cmp "$UNIT" "$TARGET" || fail 'installer --enable did not copy the production unit'
printf '%s\0' 2 --user daemon-reload 4 --user enable --now herdweb.service > "$TMP/expected"
cmp "$TMP/expected" "$TMP/systemctl.args" || fail 'installer --enable emitted wrong argv'
cat > "$TMP/bin/git" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == -C && "$3" == symbolic-ref && "$4" == --quiet && "$5" == --short && "$6" == HEAD ]] || exit 99
printf '%s\n' "${GIT_BRANCH}"
EOF
cat > "$TMP/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$CAPTURE"
EOF
chmod +x "$TMP/bin/git" "$TMP/bin/pnpm"
printf '%s\n' exec tsx cli.ts serve --host 127.0.0.1 --port 7681 -- herdr --session default > "$TMP/expected"
GIT_BRANCH=main CAPTURE="$TMP/args" PATH="$TMP/bin:/usr/bin:/bin" \
  "$ROOT/scripts/serve-prod.sh" serve --host 127.0.0.1 --port 7681 -- herdr --session default
diff -u "$TMP/expected" "$TMP/args" || fail 'serve-prod.sh emitted the wrong pnpm argv'
rm -f "$TMP/args"
if GIT_BRANCH=card/test CAPTURE="$TMP/args" PATH="$TMP/bin:/usr/bin:/bin" \
  "$ROOT/scripts/serve-prod.sh" serve --host 127.0.0.1 --port 7681; then
  fail 'serve-prod.sh accepted a non-main branch'
fi
[[ ! -e "$TMP/args" ]] || fail 'serve-prod.sh invoked pnpm after rejecting the branch'
printf 'PASS: production unit, installer validation/argv, and serve-prod branch/argv contracts\n'

# Run update-prod under an empty environment; all side-effecting commands are fakes.
UPDATE_HOME="$TMP/update-home"
UPDATE_DATA="$TMP/data"
UPDATE_PROD="$UPDATE_DATA/herdweb"
UPDATE_BIN="$TMP/update-bin"
FNM_BIN="$UPDATE_HOME/.local/share/fnm/aliases/default/bin"
mkdir -p "$FNM_BIN" "$UPDATE_BIN" "$UPDATE_PROD/systemd"
cp "$UNIT" "$UPDATE_PROD/systemd/herdweb.service"
cat > "$UPDATE_BIN/stub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cmd="${0##*/}"
printf '%s\0' "$cmd" "$#" "$@" >> "$TRACE"
case "$cmd" in
  git) ;;
  sleep) printf '%s\0' "$cmd" "$#" "$@" > "$TRACE.wait" ;;
  pnpm) printf '%s\n' "$PATH" > "$TRACE.path" ;;
  systemctl)
    case "$*" in
      '--user restart herdweb.service') [[ "$MODE" != restart-failed ]] ;;
      '--user show --property=NRestarts --value herdweb.service') printf '0\n' ;;
      '--user show --property=ActiveState,NRestarts herdweb.service')
        case "$MODE" in
          crash-loop) printf 'NRestarts=1\nActiveState=active\n' ;;
          inactive) printf 'NRestarts=0\nActiveState=failed\n' ;;
          *) printf 'NRestarts=0\nActiveState=active\n' ;;
        esac ;;
      *) exit 99 ;;
    esac ;;
  curl)
    case "$MODE" in
      unreachable) printf '000'; exit 7 ;;
      redirect) printf '302' ;;
      *) printf '200' ;;
    esac ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$UPDATE_BIN/stub"
for cmd in git sleep systemctl curl; do ln -s stub "$UPDATE_BIN/$cmd"; done
ln -s "$UPDATE_BIN/stub" "$FNM_BIN/pnpm"
# A pnpm on the caller's PATH must not accidentally use the caller's Node.
ln -s /bin/false "$UPDATE_BIN/pnpm"

run_update() {
  local mode="$1" expected_error="${2:-}" rc=0
  local -a wait_env=()
  if [[ "$mode" != healthy ]]; then wait_env=(HERDWEB_UPDATE_CHECK_WAIT_SECONDS=0); fi
  rm -f -- "$TMP/update.trace" "$TMP/update.trace.path" "$TMP/update.trace.wait"
  env -i HOME="$UPDATE_HOME" XDG_DATA_HOME="$UPDATE_DATA" PATH="$UPDATE_BIN:/usr/bin:/bin" \
    MODE="$mode" TRACE="$TMP/update.trace" "${wait_env[@]}" \
    "$ROOT/scripts/update-prod.sh" > "$TMP/update.out" 2>&1 || rc=$?
  if [[ -n "$expected_error" ]]; then
    [[ "$rc" != 0 ]] || fail "$mode updated successfully despite the failure"
    has "$TMP/update.out" "UPDATE-PROD-HEALTH-FAILED: herdweb.service: $expected_error" "$mode did not diagnose $expected_error"
    if grep -Fq 'production updated and restarted' "$TMP/update.out"; then fail "$mode printed success"; fi
  else
    [[ "$rc" == 0 ]] || fail "$mode update exited $rc"
    has "$TMP/update.out" "production updated and restarted from $UPDATE_PROD" "$mode did not report success"
  fi
}

run_update healthy
expected_path="$(grep '^Environment=PATH=' "$UNIT")"
expected_path="${expected_path#Environment=PATH=}"
[[ "$(<"$TMP/update.trace.path")" == "${expected_path//%h/"$UPDATE_HOME"}" ]] || fail 'pnpm did not receive the unit PATH'
{
  printf '%s\0' git 4 -C "$UPDATE_PROD" pull --ff-only
  printf '%s\0' pnpm 4 --dir "$UPDATE_PROD" install --frozen-lockfile
  printf '%s\0' systemctl 3 --user restart herdweb.service
  printf '%s\0' systemctl 5 --user show --property=NRestarts --value herdweb.service
  printf '%s\0' sleep 1 4
  printf '%s\0' systemctl 4 --user show --property=ActiveState,NRestarts herdweb.service
  printf '%s\0' curl 11 --disable --noproxy '*' -fsS --max-time 5 --output /dev/null --write-out '%{http_code}' http://127.0.0.1:7681/
} > "$TMP/expected"
cmp "$TMP/expected" "$TMP/update.trace" || fail 'update-prod emitted the wrong commands, argv, or default observation window'
run_update restart-failed 'systemctl restart failed'
run_update crash-loop 'NRestarts changed (0 -> 1)'
printf '%s\0' sleep 1 0 > "$TMP/expected"
# Check the override at the sleep boundary, not just that the caller supplied it.
cmp "$TMP/expected" "$TMP/update.trace.wait" || fail 'update-prod did not use the injected observation window'
run_update inactive 'ActiveState=failed (expected active)'
run_update unreachable 'local HTTP probe failed (status=000)'
run_update redirect 'local HTTP status=302 (expected 200)'
printf 'PASS: production updater PATH, restart observation window, and failure visibility\n'
