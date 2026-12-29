#!/bin/bash
set -e

# WARP egress must be ready before node accepts sessions. When WARP=0 this is a
# no-op; the image sets WARP=1 by default (and browser code adds --proxy-server).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/warp.sh
. "${SCRIPT_DIR}/warp.sh"
WARP_PID=""
warp_start

# When docker restarts, this file is still there,
# so we need to kill it just in case
[ -f /tmp/.X99-lock ] && rm -f /tmp/.X99-lock

if [ -z "$DISPLAY" ]
then
  Xvfb :99 -noreset -screen 0 1920x1080x24 -nolisten tcp -nolisten unix >/dev/null &
  xvfb=$!
  export DISPLAY=:99
fi

dumb-init -- node build/index.js "$@" &
node=$!

# Forward SIGTERM/SIGINT to node and usque so their JS/connection handlers can
# run. usque is a plain background child and is also reaped after node exits.
_forward_term() {
  kill -TERM "$node" 2>/dev/null || true
  if [ -n "${WARP_PID:-}" ]; then
    kill -TERM "$WARP_PID" 2>/dev/null || true
  fi
}
trap _forward_term SIGTERM SIGINT

# Loop on wait until node actually exits. The first `wait` returns >128 the
# moment the signal arrives, leaving node still alive and mid-cleanup; with
# `set -e` and a single `wait`, bash would exit here and the kernel would
# SIGKILL node before BrowserManager.shutdown() finishes deleting
# /tmp/browserless-data-dirs/*. Looping until `kill -0` reports the PID is
# gone preserves the SDK's graceful-shutdown contract.
set +e
while kill -0 "$node" 2>/dev/null; do
  wait "$node"
  rc=$?
done
set -e

warp_stop

if [ -n "$xvfb" ]
then
  kill -TERM "$xvfb" 2>/dev/null || true
  wait "$xvfb" 2>/dev/null || true
fi

exit "${rc:-0}"
