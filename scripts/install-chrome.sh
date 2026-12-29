#!/usr/bin/env bash
#
# Install Chrome for Testing for the host architecture.
# Mirrors cloudflare-solver / docker/Dockerfile: /opt/chrome/chrome is the
# single browser binary used by browserless and the solver.
#
set -euo pipefail

ARCH="$(dpkg --print-architecture)"
case "${ARCH}" in
  amd64) CFT=linux64 ;;
  arm64) CFT=linux-arm64 ;;
  *)
    echo "ERROR: Chrome for Testing is not published for '${ARCH}'." >&2
    exit 1
    ;;
esac

if [ -n "${CHROME_VERSION:-}" ]; then
  VER="${CHROME_VERSION}"
  URL="https://storage.googleapis.com/chrome-for-testing-public/${VER}/${CFT}/chrome-${CFT}.zip"
else
  URL="$(curl -fsSL --retry 5 --retry-all-errors \
    https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json \
    | grep -o "https://storage.googleapis.com/chrome-for-testing-public/[^\"]*/${CFT}/chrome-${CFT}\.zip" \
    | head -n1 || true)"
fi

test -n "${URL}"
echo "==> Chrome for Testing (${ARCH}): ${URL}"
rm -rf /tmp/chrome-dl /opt/chrome
mkdir -p /tmp/chrome-dl
curl -fL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 30 \
  -o /tmp/chrome.zip "${URL}"
unzip -q /tmp/chrome.zip -d /tmp/chrome-dl
rm -f /tmp/chrome.zip

BIN="$(find /tmp/chrome-dl -maxdepth 2 -type f -name chrome | head -n1)"
test -n "${BIN}"
mv "$(dirname "${BIN}")" /opt/chrome
rm -rf /tmp/chrome-dl
ln -sfn /opt/chrome/chrome /usr/local/bin/chrome
ln -sfn /opt/chrome/chrome /usr/bin/google-chrome-stable
ln -sfn /opt/chrome/chrome /usr/bin/google-chrome
if [ -d /opt/chrome/locales ]; then
  find /opt/chrome/locales -type f ! -name 'en-US.pak' ! -name 'en-GB.pak' -delete
fi
rm -rf /opt/chrome/WidevineCdm /opt/chrome/chrome_200_percent.pak
/opt/chrome/chrome --version
