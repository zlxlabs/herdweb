#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -ne 1 ]]; then
  printf '用法：%s <base-url>\n' "$0" >&2
  exit 2
fi

BASE_URL="${1%/}"
if [[ "$BASE_URL" =~ ^(https?://)([^/?#@[:space:]]+)(/[^?#]*)?$ ]]; then
  # Hostnames are case-insensitive; serve.ts compares the Host and Origin authorities.
  ORIGIN="${BASH_REMATCH[1]}${BASH_REMATCH[2],,}"
  BASE_URL="${ORIGIN}${BASH_REMATCH[3]}"
else
  printf '无法判定：base-url 必须使用 http:// 或 https://，且不能带凭据、查询参数或片段\n' >&2
  exit 2
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TMP_DIR"' EXIT
HOME_BODY="${TMP_DIR}/home.body"
WS_KEY='dGhlIHNhbXBsZSBub25jZQ=='
# Hard-truncate /ws response bodies so an oversized reply cannot fill the temp directory.
WS_BODY_LIMIT=4096
EXPOSED=0
UNKNOWN=0
WS_BODY=''
WS_BODY_BYTES=0
WS_CURL_RC=0
WS_HEAD_RC=0

curl_home() {
  curl --disable --silent --output "$HOME_BODY" --write-out '%{http_code}' \
    --connect-timeout 5 --max-time 15 "$BASE_URL/" 2>/dev/null
}

check_homepage() {
  local status feature_count access_count
  if ! status="$(curl_home)"; then
    printf 'FAIL: 首页无法判定（网络错误）\n'; UNKNOWN=1; return
  fi
  case "$status" in
    302|403|401) printf 'PASS: 首页需要认证（status=%s）\n' "$status" ;;
    200)
      feature_count="$(grep -aEic 'herdweb|xterm' "$HOME_BODY" || :)"
      access_count="$(grep -aEic 'cloudflare access|cf-access|zero trust|access login|one-time pin|email verification' "$HOME_BODY" || :)"
      if (( access_count > 0 )); then
        printf 'PASS: 首页显示身份门页面（status=%s access_features=%s）\n' "$status" "$access_count"
      elif (( feature_count > 0 )); then
        printf 'FAIL: 首页暴露 herdweb 应用（status=%s app_features=%s）\n' "$status" "$feature_count"; EXPOSED=1
      else
        printf 'FAIL: 首页无法判定（status=%s app_features=0 access_features=0）\n' "$status"; UNKNOWN=1
      fi
      ;;
    *) printf 'FAIL: 首页无法判定（status=%s）\n' "$status"; UNKNOWN=1 ;;
  esac
}

ws_fetch() {
  local force_http11="$1" body="$2" headers="$3"
  local -a args=(--disable --silent --dump-header "$headers"
    --connect-timeout 5 --max-time 15 -H 'Connection: Upgrade' -H 'Upgrade: websocket'
    -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: ${WS_KEY}" -H "Origin: ${ORIGIN}")
  [[ "$force_http11" == true ]] && args+=(--http1.1)
  rm -f -- "$body" "$headers"
  # head closes the pipe after WS_BODY_LIMIT bytes; curl's resulting exit
  # (23/141/18) is expected, and classification uses the status line plus the
  # bounded body.
  set +e
  curl "${args[@]}" "$BASE_URL/ws" 2>/dev/null | head -c "$WS_BODY_LIMIT" > "$body"
  local -a pipe_status=("${PIPESTATUS[@]}")
  set -e
  WS_CURL_RC="${pipe_status[0]:-0}"
  WS_HEAD_RC="${pipe_status[1]:-0}"
}

ws_status_from_headers() {
  local headers="$1" line status=''
  [[ -f "$headers" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^HTTP/[0-9.]+[[:space:]]+([0-9]{3}) ]]; then
      status="${BASH_REMATCH[1]}"
    fi
  done < "$headers"
  printf '%s' "$status"
}

load_ws_body() {
  local body="$1"
  WS_BODY=''
  WS_BODY_BYTES=0
  [[ -f "$body" ]] || return 0
  WS_BODY_BYTES="$(wc -c < "$body" | tr -d '[:space:]')"
  (( WS_BODY_BYTES > 0 )) || return 0
  # Read with NUL delimiter so trailing newlines are not stripped; NUL bytes
  # truncate the variable, which the byte-count check below detects.
  IFS= read -r -d '' WS_BODY < "$body" || true
}

ws_has_header() {
  local headers="$1" pattern="$2"
  [[ -f "$headers" ]] && grep -aiqE "^${pattern}" "$headers"
}

ws_body_has_gate_keyword() {
  local body="$1"
  [[ -f "$body" ]] && grep -aEiq 'cloudflare access|cf-access|zero trust|access login|one-time pin|email verification' "$body"
}

check_ws_403() {
  local force_http11="$1" body="$2" headers="$3"
  # Strict positive evidence that a front identity gate rejected the request.
  if ws_has_header "$headers" 'cf-mitigated:' \
    || ws_has_header "$headers" 'www-authenticate:' \
    || ws_has_header "$headers" 'proxy-authenticate:' \
    || ws_has_header "$headers" 'cf-access-' \
    || ws_body_has_gate_keyword "$body"; then
    blocked=$((blocked + 1))
    return
  fi
  load_ws_body "$body"
  if [[ "$WS_BODY_BYTES" -eq 9 && "$WS_BODY" == Forbidden ]]; then
    printf 'FAIL: WebSocket 无法判定（status=403；http1.1=%s）：响应体符合 herdweb 的 Origin 拒绝，可能是反代重写了 Host/Origin；无法证明前置身份门生效\n' "$force_http11"
  else
    printf 'FAIL: WebSocket 无法判定（status=403；http1.1=%s）：响应无前置身份门特征头或身份门页面关键词（可能是应用层拒绝或通用错误页）\n' "$force_http11"
  fi
  UNKNOWN=1
}

check_websocket() {
  local force_http11 body headers status blocked=0
  local -a statuses=()
  for force_http11 in true false; do
    body="$TMP_DIR/ws-$force_http11.body"
    headers="$TMP_DIR/ws-$force_http11.headers"
    ws_fetch "$force_http11" "$body" "$headers"
    status="$(ws_status_from_headers "$headers")"
    statuses+=("${status:-none}")
    if [[ -z "$status" ]]; then
      printf 'FAIL: WebSocket 无法判定（网络错误或无合法状态行；curl_rc=%s head_rc=%s；http1.1=%s）\n' "$WS_CURL_RC" "$WS_HEAD_RC" "$force_http11"
      UNKNOWN=1
    elif [[ "$status" == 101 ]]; then
      printf 'FAIL: WebSocket 未受保护（status=%s；http1.1=%s）\n' "$status" "$force_http11"
      EXPOSED=1
    elif [[ "$status" == 403 ]]; then
      check_ws_403 "$force_http11" "$body" "$headers"
    else
      case "$status" in
        302|401) blocked=$((blocked + 1)) ;;
        *) printf 'FAIL: WebSocket 无法判定（status=%s；http1.1=%s）\n' "$status" "$force_http11"; UNKNOWN=1 ;;
      esac
    fi
  done
  if (( blocked == 2 )); then
    printf 'PASS: 协议假阴性护栏 http1.1=%s default=%s\n' "${statuses[@]}"
  fi
}

check_homepage
check_websocket
if (( EXPOSED )); then
  printf '暴露警告：公网入口仍可直接访问 herdweb，退出码=1\n'; exit 1
fi
if (( UNKNOWN )); then
  printf '无法判定：网络或响应状态不足以证明入口已受保护，退出码=2\n'; exit 2
fi
printf '检查结论：公网入口已受身份保护，退出码=0\n'
