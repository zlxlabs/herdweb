#!/usr/bin/env bash
# check-exposure.sh contract test: local fake server only.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/check-exposure.sh"
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
[[ -x "$SCRIPT" ]] || fail "missing executable: $SCRIPT"
grep -F -- '--http1.1' "$SCRIPT" >/dev/null || fail 'WebSocket check must force HTTP/1.1'
grep -F -- '--output /dev/null' "$SCRIPT" >/dev/null || fail 'WebSocket body must not be written to disk'
if grep -Eq -- 'head -c|max-filesize|\$\{?body|\$body' "$SCRIPT"; then fail 'WebSocket check must not read the response body'; fi

TEST_ROOT="$(mktemp -d)"
SERVER_INFO="$TEST_ROOT/server.info"
SERVER_PID=''
SERVER_URL=''
REAL_CURL="$(command -v curl)"
cleanup() {
  set +e
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null && wait "$SERVER_PID" 2>/dev/null
  rm -rf -- "$TEST_ROOT"
}
trap cleanup EXIT

# Use real curl on a local socket with a non-loopback Host. On plain HTTP, the
# two requests otherwise look identical; tag the one that passed --http1.1.
mkdir "$TEST_ROOT/bin"
cat > "$TEST_ROOT/bin/curl" <<'EOF'
#!/usr/bin/env bash
tag=()
for arg in "$@"; do
  if [[ "$arg" == --http1.1 ]]; then tag=(-H 'X-Test-Force-HTTP11: true'); fi
done
exec "$REAL_CURL" "$@" --noproxy '*' --resolve "herdweb.test:$SERVER_PORT:127.0.0.1" "${tag[@]}"
EOF
chmod +x "$TEST_ROOT/bin/curl"

start_server() {
  rm -f -- "$SERVER_INFO"
  SERVER_MODE="$1" python3 - "$SERVER_INFO" <<'PY_SERVER' &
import http.server, os, pathlib, sys
from urllib.parse import urlsplit
info_path = pathlib.Path(sys.argv[1])
mode = os.environ["SERVER_MODE"]
base_path = "/herdweb" if mode == "ws-only" else ""

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def respond(self, status, body=b"", **headers):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def gate_403(self, body=b"FAKE_PROTECTED_BODY_SHOULD_NOT_LEAK"):
        self.respond(403, body, **{"Content-Type": "text/html; charset=UTF-8", "cf-mitigated": "challenge"})

    def truncated_403(self):
        # Identity-gate headers but the body stops short of Content-Length.
        self.send_response(403)
        self.send_header("Content-Length", "100")
        self.send_header("cf-mitigated", "challenge")
        self.end_headers()
        self.wfile.write(b"FAKE_TRUNCATED_BODY_SHOULD_NOT_LEAK")
        self.close_connection = True

    def chunked_403(self, body, **headers):
        self.send_response(403)
        self.send_header("Transfer-Encoding", "chunked")
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        payload = ("%x\r\n" % len(body)).encode() + body + b"\r\n0\r\n\r\n"
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass
        self.close_connection = True

    def do_GET(self):
        if self.path == base_path + "/":
            if mode == "exposed":
                self.respond(200, b"<title>herdweb</title><div>xterm</div>FAKE_BODY_SHOULD_NOT_LEAK")
            elif mode == "protected":
                self.respond(403, b"FAKE_PROTECTED_BODY_SHOULD_NOT_LEAK")
            else:
                self.respond(302, Location="/login")
            return
        if self.path != base_path + "/ws" or mode == "ws-not-found":
            self.respond(404)
            return
        force_http11 = self.headers.get("X-Test-Force-HTTP11") == "true"
        if mode == "http11-disconnected" and force_http11:
            self.close_connection = True
            return
        # Model the upstream Origin gate in serve.ts, separately from the proxy.
        host = self.headers.get("Host", "")
        if mode == "origin-rewrite":
            host = "herdweb-upstream:7681"  # The reverse proxy rewrites Host but preserves Origin.
        origin = self.headers.get("Origin")
        origin_allowed = (
            urlsplit(origin).netloc == host if origin is not None
            else urlsplit("//" + host).hostname in {"127.0.0.1", "::1", "localhost"}
        )
        if not origin_allowed:
            self.respond(403, b"Forbidden", **{"Content-Type": "text/plain; charset=UTF-8"})
            return
        if mode == "protected" or (mode == "default-only" and force_http11):
            self.gate_403()
            return
        if mode == "html-403":
            self.respond(403, b"<html>STDERR_GENERIC_403_SHOULD_NOT_LEAK</html>", **{"Content-Type": "text/html; charset=UTF-8"})
            return
        if mode == "opaque-403":
            self.respond(403, b"Access denied", **{"Content-Type": "text/plain; charset=UTF-8"})
            return
        if mode == "www-auth-403":
            self.respond(403, b"denied", **{"Content-Type": "text/plain; charset=UTF-8", "WWW-Authenticate": 'Basic realm="gate"'})
            return
        if mode == "proxy-auth-403":
            self.respond(403, b"denied", **{"Content-Type": "text/plain; charset=UTF-8", "Proxy-Authenticate": 'Basic realm="gate"'})
            return
        if mode == "cf-access-403":
            self.respond(403, b"denied", **{"Content-Type": "text/plain; charset=UTF-8", "CF-Access-Domain": "example.com"})
            return
        if mode == "truncated-403":
            self.truncated_403()
            return
        if mode == "keyword-gate":
            self.respond(403, b"<html>Cloudflare Access login required</html>", **{"Content-Type": "text/html; charset=UTF-8"})
            return
        if mode == "chunked-huge-gate":
            self.chunked_403(
                b"FAKE_HUGE_BODY_SHOULD_NOT_LEAK" + b"A" * 200000,
                **{"Content-Type": "text/html; charset=UTF-8", "cf-mitigated": "challenge"},
            )
            return
        if mode == "chunked-late-keyword":
            self.chunked_403(
                b"A" * 4096 + b"Cloudflare Access",
                **{"Content-Type": "text/html; charset=UTF-8"},
            )
            return
        if self.headers.get("Upgrade") != "websocket" or self.headers.get("Sec-WebSocket-Version") != "13":
            self.respond(400)
            return
        self.send_response_only(101)
        self.send_header("Connection", "Upgrade")
        self.send_header("Upgrade", "websocket")
        self.end_headers()
        self.close_connection = True
    def log_message(self, _format, *_args): pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
info_path.write_text(str(server.server_port), encoding="ascii")
server.serve_forever()
PY_SERVER
  SERVER_PID=$!
  for _ in {1..100}; do
    if [[ -s "$SERVER_INFO" ]]; then set_server_url "$1"; return; fi
    sleep 0.02
  done
  fail 'fake server did not publish its port'
}
set_server_url() {
  SERVER_PORT="$(<"$SERVER_INFO")"
  SERVER_URL="http://herdweb.test:$SERVER_PORT"
  if [[ "$1" == ws-only ]]; then SERVER_URL+=/herdweb; fi
}
stop_server() { set +e; kill "$SERVER_PID"; wait "$SERVER_PID" 2>/dev/null; SERVER_PID=''; set -e; }
run_check() {
  local label="$1" expected_rc="$2" url="${3:-$SERVER_URL}" output rc=0
  output="$(PATH="$TEST_ROOT/bin:$PATH" REAL_CURL="$REAL_CURL" SERVER_PORT="$SERVER_PORT" \
    bash "$SCRIPT" "$url" 2>&1)" || rc=$?
  printf '%s %s rc=%s\n%s\n' "$label" "$url" "$rc" "$output"
  [[ "$rc" -eq "$expected_rc" ]] || fail "$label $url expected rc=$expected_rc, got rc=$rc"
  [[ "$output" != *FAKE_BODY_SHOULD_NOT_LEAK* ]] || fail "$label leaked homepage body"
  [[ "$output" != *FAKE_PROTECTED_BODY_SHOULD_NOT_LEAK* ]] || fail "$label leaked protected body"
  [[ "$output" != *FAKE_HUGE_BODY_SHOULD_NOT_LEAK* ]] || fail "$label leaked huge body"
  [[ "$output" != *FAKE_TRUNCATED_BODY_SHOULD_NOT_LEAK* ]] || fail "$label leaked truncated body"
  if [[ "$label" == truncated-403 ]]; then
    [[ "$output" == *'响应不完整'* ]] || fail 'truncated-403 did not report the incomplete response'
  fi
  [[ "$output" != *STDERR_GENERIC_403_SHOULD_NOT_LEAK* ]] || fail "$label leaked generic 403 body"
  [[ "$output" != *'Cloudflare Access'* ]] || fail "$label leaked gate page body"
  if [[ "$output" == *'FAIL: WebSocket 未受保护'* ]]; then
    [[ "$output" != *'PASS: 协议假阴性护栏'* ]] || fail "$label reported a protocol guard PASS after a WebSocket FAIL"
  fi
  if [[ "$label" == ws-only ]]; then
    [[ "$output" == *'PASS: 首页需要认证（status=302）'* ]] || fail 'ws-only homepage was not protected'
    [[ "$output" == *'FAIL: WebSocket 未受保护'* ]] || fail 'ws-only did not report the unauthenticated upgrade'
  fi
  if [[ "$label" == default-only || "$label" == http11-disconnected ]]; then
    [[ "$output" == *'FAIL: WebSocket 未受保护（status=101；http1.1=false）'* ]] || fail "$label missed the default protocol upgrade"
    [[ "$output" != *'FAIL: WebSocket 未受保护（status=101；http1.1=true）'* ]] || fail "$label did not distinguish the two probes"
  fi
  if [[ "$label" == protected || "$label" == www-auth-403 || "$label" == proxy-auth-403 \
    || "$label" == cf-access-403 || "$label" == chunked-huge-gate ]]; then
    [[ "$output" == *'PASS: 协议假阴性护栏 http1.1=403 default=403'* ]] || fail "$label did not report the protocol guard PASS"
  fi
  if [[ "$label" == opaque-403 || "$label" == html-403 || "$label" == keyword-gate || "$label" == chunked-late-keyword ]]; then
    [[ "$output" == *'无前置身份门特征头'* && "$output" == *'反代重写了 Host/Origin'* ]] || fail "$label did not explain missing gate evidence"
    [[ "$output" != *'PASS: 协议假阴性护栏'* ]] || fail "$label treated a non-gate 403 as a PASS"
  fi
  if [[ "$label" == opaque-403 ]]; then
    [[ "$output" != *'Access denied'* ]] || fail 'opaque-403 leaked the WebSocket response body'
  fi
  if [[ "$label" == origin-rewrite ]]; then
    [[ "$output" == *'反代重写了 Host/Origin'* ]] || fail 'origin-rewrite did not explain the suspicious 403'
    [[ "$output" != *'PASS: 协议假阴性护栏'* ]] || fail 'origin-rewrite treated an upstream 403 as an access gate'
    [[ "$output" != *Forbidden* ]] || fail 'origin-rewrite leaked the WebSocket response body'
  fi
}

start_server exposed
run_check exposed 1
run_check exposed 1 "http://127.0.0.1:$SERVER_PORT"
stop_server
start_server ws-only
no_origin_status="$("$REAL_CURL" --disable --silent --output /dev/null --write-out '%{http_code}' \
  --noproxy '*' --resolve "herdweb.test:$SERVER_PORT:127.0.0.1" "$SERVER_URL/ws")"
[[ "$no_origin_status" == 403 ]] || fail 'fake upstream did not reject a non-loopback Host without Origin'
run_check ws-only 1
run_check ws-only 1 "http://127.0.0.1:$SERVER_PORT/herdweb"
stop_server
start_server default-only; run_check default-only 1; stop_server
start_server http11-disconnected; run_check http11-disconnected 1; stop_server
start_server ws-not-found; run_check ws-not-found 2; stop_server
start_server origin-rewrite; run_check origin-rewrite 2; stop_server
start_server opaque-403; run_check opaque-403 2; stop_server
start_server html-403; run_check html-403 2; stop_server
start_server www-auth-403; run_check www-auth-403 0; stop_server
start_server proxy-auth-403; run_check proxy-auth-403 0; stop_server
start_server cf-access-403; run_check cf-access-403 0; stop_server
start_server keyword-gate; run_check keyword-gate 2; stop_server
start_server chunked-huge-gate; run_check chunked-huge-gate 0; stop_server
start_server chunked-late-keyword; run_check chunked-late-keyword 2; stop_server
start_server truncated-403; run_check truncated-403 2; stop_server
start_server protected
run_check protected 0
run_check protected 0 "http://127.0.0.1:$SERVER_PORT"
stop_server
python3 - "$SERVER_INFO" <<'PY_PORT'
import pathlib, socket, sys
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0)); pathlib.Path(sys.argv[1]).write_text(str(sock.getsockname()[1]), encoding="ascii")
PY_PORT
set_server_url unreachable
run_check unreachable 2
run_check unreachable 2 "http://127.0.0.1:$SERVER_PORT"
printf 'PASS: exposure check covers hostname and IPv4 endpoints, protocol disagreement, strict 403 gate headers, and discarded bodies\n'
