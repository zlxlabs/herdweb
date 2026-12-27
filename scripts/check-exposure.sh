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
# Bound /ws response bodies so an oversized reply cannot fill the temp directory.
WS_BODY_LIMIT=4096
# curl exit 63 means the response exceeded WS_BODY_LIMIT; headers are still usable.
CURL_FILESIZE_EXCEEDED=63
EXPOSED=0
UNKNOWN=0
WS_BODY=''
WS_BODY_BYTES=0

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

ws_curl() {
  local force_http11="$1" body="$2" headers="$3"
  local -a args=(--disable --silent --max-filesize "$WS_BODY_LIMIT"
    --output "$body" --dump-header "$headers" --write-out '%{http_code}'
    --connect-timeout 5 --max-time 15 -H 'Connection: Upgrade' -H 'Upgrade: websocket'
    -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: ${WS_KEY}" -H "Origin: ${ORIGIN}")
  [[ "$force_http11" == true ]] && args+=(--http1.1)
  curl "${args[@]}" "$BASE_URL/ws" 2>/dev/null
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
  local headers="$1" name="$2"
  [[ -f "$headers" ]] && grep -aiq "^${name}:" "$headers"
}

ws_content_type() {
  local headers="$1" value
  [[ -f "$headers" ]] || return 0
  value="$(grep -ai '^content-type:' "$headers" | tail -n 1 | cut -d: -f2-)" || return 0
  value="${value//$'\r'/}"
  value="${value,,}"
  printf '%s' "${value#"${value%%[![:space:]]*}"}"
}

check_ws_403() {
  local force_http11="$1" body="$2" headers="$3" content_type
  load_ws_body "$body"
  # Positive evidence that a front identity gate rejected the request.
  if ws_has_header "$headers" 'cf-mitigated' \
    || ws_has_header "$headers" 'www-authenticate' \
    || ws_has_header "$headers" 'proxy-authenticate'; then
    blocked=$((blocked + 1))
    return
  fi
  content_type="$(ws_content_type "$headers")"
  if [[ "$content_type" == text/plain* ]]; then
    if [[ "$WS_BODY_BYTES" -eq 9 && "$WS_BODY" == Forbidden ]]; then
      printf 'FAIL: WebSocket 无法判定（status=403；http1.1=%s）：text/plain 响应体符合 herdweb 的 Origin 拒绝，可能是反代重写了 Host/Origin；无法证明前置身份门生效\n' "$force_http11"
    else
      printf 'FAIL: WebSocket 无法判定（status=403；http1.1=%s）：纯文本响应且无前置身份门特征（cf-mitigated/www-authenticate），可能来自应用层拒绝\n' "$force_http11"
    fi
    UNKNOWN=1
  elif [[ -z "$content_type" ]]; then
    printf 'FAIL: WebSocket 无法判定（status=403；http1.1=%s）：缺少 Content-Type 且无前置身份门特征，无法证明来自前置身份门\n' "$force_http11"
    UNKNOWN=1
  else
    # Non-plain-text denial (for example an HTML gate page) is gate evidence.
    blocked=$((blocked + 1))
  fi
}

check_websocket() {
  local force_http11 body headers status rc blocked=0
  local -a statuses=()
  for force_http11 in true false; do
    body="$TMP_DIR/ws-$force_http11.body"
    headers="$TMP_DIR/ws-$force_http11.headers"
    rc=0
    status="$(ws_curl "$force_http11" "$body" "$headers")" || rc=$?
    statuses+=("$status")
    # curl may time out after an upgrade, but the observed 101 proves exposure.
    if [[ "$status" == 101 ]]; then
      printf 'FAIL: WebSocket 未受保护（status=%s；http1.1=%s）\n' "$status" "$force_http11"
      EXPOSED=1
    elif (( rc != 0 && rc != CURL_FILESIZE_EXCEEDED )); then
      printf 'FAIL: WebSocket 无法判定（网络错误；http1.1=%s）\n' "$force_http11"
      UNKNOWN=1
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
