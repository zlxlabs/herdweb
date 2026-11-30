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
