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
EXPOSED=0
UNKNOWN=0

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
  # Only response headers touch the disk; the /ws body is discarded so neither
  # an oversized nor an incomplete body can be mistaken for gate evidence.
  local force_http11="$1" headers="$2"
  local -a args=(--disable --silent --output /dev/null --dump-header "$headers"
    --write-out '%{http_code}' --connect-timeout 5 --max-time 15 -H 'Connection: Upgrade'
    -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: ${WS_KEY}"
    -H "Origin: ${ORIGIN}")
  [[ "$force_http11" == true ]] && args+=(--http1.1)
  rm -f -- "$headers"
  set +e
  WS_STATUS="$(curl "${args[@]}" "$BASE_URL/ws" 2>/dev/null)"
  WS_CURL_RC=$?
  set -e
}

ws_has_header() {
  local headers="$1" pattern="$2"
  [[ -f "$headers" ]] && grep -aiqE "^${pattern}" "$headers"
}

check_ws_403() {
  local force_http11="$1" headers="$2"
  # Strict positive evidence that a front identity gate rejected the request.
  if ws_has_header "$headers" 'cf-mitigated:' \
    || ws_has_header "$headers" 'www-authenticate:' \
    || ws_has_header "$headers" 'proxy-authenticate:' \
    || ws_has_header "$headers" 'cf-access-'; then
    blocked=$((blocked + 1))
    return
  fi
  printf 'FAIL: WebSocket 无法判定（status=403；http1.1=%s）：响应无前置身份门特征头（cf-mitigated / www-authenticate / proxy-authenticate / cf-access-*），可能是应用层 Origin 拒绝（如反代重写了 Host/Origin）或通用错误页\n' "$force_http11"
  UNKNOWN=1
}

check_websocket() {
  local force_http11 headers blocked=0
  local -a statuses=()
  for force_http11 in true false; do
    headers="$TMP_DIR/ws-$force_http11.headers"
    ws_fetch "$force_http11" "$headers"
    statuses+=("${WS_STATUS:-none}")
    if [[ "$WS_STATUS" == 101 ]]; then
      # An upgraded socket stays open until the timeout; the upgrade itself is proof.
      printf 'FAIL: WebSocket 未受保护（status=%s；http1.1=%s）\n' "$WS_STATUS" "$force_http11"
      EXPOSED=1
    elif [[ "$WS_CURL_RC" -ne 0 ]]; then
      printf 'FAIL: WebSocket 无法判定（网络错误或响应不完整；status=%s curl_rc=%s；http1.1=%s）\n' "$WS_STATUS" "$WS_CURL_RC" "$force_http11"
      UNKNOWN=1
    elif [[ "$WS_STATUS" == 403 ]]; then
      check_ws_403 "$force_http11" "$headers"
    else
      case "$WS_STATUS" in
        302|401) blocked=$((blocked + 1)) ;;
        *) printf 'FAIL: WebSocket 无法判定（status=%s；http1.1=%s）\n' "$WS_STATUS" "$force_http11"; UNKNOWN=1 ;;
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
