#!/bin/bash
# Default WARP egress for the browserless image.
#
# Mirrors cloudflare-solver's usque integration: convert a MASQUE/WARP tunnel
# into a local HTTP CONNECT proxy (no TUN device, no NET_ADMIN). The proxy is
# started by scripts/start.sh before node; browser launch code adds
# --proxy-server=http://127.0.0.1:${WARP_PORT} by default when WARP is enabled.

WARP_IP_FILE=/tmp/browserless-warp-ip.json
WARP_LOG_FILE=/tmp/browserless-usque.log

warp_truthy() {
  case "$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z')" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

warp_register() {
  local bin="$1" config="$2"
  local device="${WARP_DEVICE_NAME:-browserless}"
  local tmp="${config}.registering"
  rm -f "$tmp" 2>/dev/null || true
  if ! "$bin" register -c "$tmp" -a -n "$device" >/tmp/browserless-warp-register.log 2>&1; then
    echo "[WARP] register failed:" >&2
    tail -n 8 /tmp/browserless-warp-register.log >&2 2>/dev/null || true
    rm -f "$tmp" 2>/dev/null || true
    return 1
  fi
  if ! grep -Eq '"private_key"|"access_token"' "$tmp" 2>/dev/null; then
    echo "[WARP] usque register did not produce a usable config" >&2
    rm -f "$tmp" 2>/dev/null || true
    return 1
  fi
  chmod 600 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$config"
}

warp_stop() {
  if [ -n "${WARP_PID:-}" ]; then
    kill -TERM "$WARP_PID" 2>/dev/null || true
    wait "$WARP_PID" 2>/dev/null || true
    WARP_PID=""
  fi
}

warp_probe() {
  local port="$1"
  rm -f "$WARP_IP_FILE"
  if ! curl -fsS --max-time 10 -x "http://127.0.0.1:${port}" \
      https://api.ipify.org?format=json >"$WARP_IP_FILE" 2>/dev/null; then
    return 1
  fi
  local ip
  ip="$(sed -n 's/.*"ip"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$WARP_IP_FILE" | head -n1)"
  if [ -z "$ip" ]; then
    return 1
  fi
  echo "$ip"
  return 0
}

# Sets WARP_PID on success. Returns 0 when WARP is disabled or ready.
warp_start() {
  WARP_PID=""
  if ! warp_truthy "${WARP:-0}"; then
    return 0
  fi

  local bin="${USQUE_BIN:-/usr/local/bin/usque}"
  local port="${WARP_PORT:-33283}"
  local connect_port="${WARP_CONNECT_PORT:-443}"
  local config="${WARP_CONFIG:-/home/blessuser/.config/usque/warp.json}"
  local ipv6_args=()
  if warp_truthy "${WARP_IPV6:-0}"; then
    ipv6_args+=("-6")
  fi

  if [ ! -x "$bin" ]; then
    echo "[WARP] usque binary not found: $bin" >&2
    return 1
  fi
  mkdir -p "$(dirname "$config")" || return 1

  if ! grep -Eq '"private_key"|"access_token"' "$config" 2>/dev/null; then
    echo "[WARP] no usable config, registering anonymous WARP device..."
    if ! warp_register "$bin" "$config"; then
      return 1
    fi
    echo "[WARP] config saved: $config"
  else
    echo "[WARP] using existing config: $config"
  fi

  local attempt
  for attempt in 1 2 3 4 5; do
    if [ "$attempt" -eq 4 ]; then
      echo "[WARP] repeated probe failures, re-registering a fresh WARP device..."
      warp_register "$bin" "$config" || true
    fi

    : >"$WARP_LOG_FILE"
    "$bin" l4-http-proxy -c "$config" -b 127.0.0.1 -p "$port" \
      -P "$connect_port" "${ipv6_args[@]}" >>"$WARP_LOG_FILE" 2>&1 &
    WARP_PID=$!

    local deadline=$((SECONDS + 20))
    local ip=""
    while [ "$SECONDS" -lt "$deadline" ]; do
      if ! kill -0 "$WARP_PID" 2>/dev/null; then
        break
      fi
      if ip="$(warp_probe "$port")"; then
        echo "[WARP] exit ready 127.0.0.1:${port} exit_ip=${ip}"
        return 0
      fi
      sleep 0.5
    done

    echo "[WARP] attempt ${attempt}/5 failed:" >&2
    tail -n 4 "$WARP_LOG_FILE" >&2 2>/dev/null || true
    warp_stop
    sleep 1
  done

  echo "[WARP] fatal: unable to establish a working WARP egress" >&2
  return 1
}
