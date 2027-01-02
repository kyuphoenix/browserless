# browserless on a plain Debian base, with the Chrome/OS environment aligned
# with cloudflare-solver (the environment that actually survives Turnstile).
#
# Why not the upstream browserless base? That one is Ubuntu 26.04 + nvm + the
# full npm tree + every font package + an untrimmed apt set: 2.3 GB of image for
# a browser plus a Node server. Everything below is the same server on a trimmed
# bookworm-slim, and the only browser automation library is patchright.
#
# Key fork changes:
#   - Official Google Chrome deb (same artifact /opt/chrome/chrome as solver)
#   - same Chrome launch baseline as solver (see src/chrome-flags.ts)
#   - default WARP egress via usque (image ENV WARP=1, start.sh starts the proxy)
#
# Two stages, and the split matters:
#   builder  — devDependencies live here and never reach the runtime layer.
#   runtime  — node binary + prod node_modules + Chrome + usque.

ARG NODE_VERSION=26.14.0

# ============================================================
# builder —— 永远在**构建机**的架构上跑（--platform=$BUILDPLATFORM）
# ============================================================
# 多架构构建时这一步如果跟着目标架构走，npm ci / tsc / esbuild 全都在 qemu 下
# 执行，构建时间从 ~6 分钟变成 20-30 分钟。构建产物（JS + 纯 JS 的 prod 依赖）
# 与架构无关，所以这里固定成构建机架构，只有 runtime 那层按目标架构走。
FROM --platform=$BUILDPLATFORM debian:bookworm-slim AS builder

ARG NODE_VERSION
ARG TARGETARCH

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils unzip python3 make g++ \
    libatomic1 \
  && rm -rf /var/lib/apt/lists/*

# Node from the official tarball, pinned and checksum-verified: the base is
# plain Debian, so there is no nvm to keep in sync and no 232 MB .nvm tree.
RUN set -eux; \
  # .nvmrc 里带前导 v（v26.14.0），nodejs.org 的路径只能有一个 v
  node_version="${NODE_VERSION#v}"; \
  # 注意这里**不能用** $TARGETARCH：本 stage 钉在 $BUILDPLATFORM 上，多架构
  # 构建时 TARGETARCH 是 arm64，照它下 arm64 的 node 会在 amd64 上直接执行失败。
  arch="$(dpkg --print-architecture)"; \
  case "${arch}" in \
    amd64) node_arch=x64 ;; \
    arm64) node_arch=arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  base="https://nodejs.org/dist/v${node_version}"; \
  tarball="node-v${node_version}-linux-${node_arch}.tar.xz"; \
  curl -fsSL --retry 5 --retry-all-errors -o "/tmp/${tarball}" \
    "${base}/${tarball}"; \
  curl -fsSL --retry 5 --retry-all-errors -o /tmp/SHASUMS256.txt \
    "${base}/SHASUMS256.txt"; \
  # SHASUMS256.txt 里的文件名就是 tarball 本身，sha256sum -c 按行里的名字找文件
  (cd /tmp && grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -); \
  tar -xJf "/tmp/${tarball}" -C /usr/local --strip-components=1 --no-same-owner; \
  rm -f "/tmp/${tarball}" /tmp/SHASUMS256.txt; \
  node -v; npm -v

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .

# 行尾兜底：Windows 上直接 `docker build` 时，工作区里的脚本可能还是 CRLF，
# 而 `#!/bin/bash\r` 会让 exec 报 "no such file or directory"（找的是
# "/bin/bash\r"）。仓库里有 .gitattributes 钉 LF，这一行只防本地工作区没重新检出。
RUN sed -i 's/\r$//' scripts/*.sh bin/*.js 2>/dev/null || true

# build:ts + schemas + adblock + devtools + openapi，再打 /function 的 bundle。
#
# ADBLOCK=0 跳过 uBlock 的下载（它会去 GitHub Releases 抓 zip，某些网络下拿不到）。
# 只有客户端显式传 `blockAds: true` 才需要那份扩展，打码链路用不到。
ARG ADBLOCK=1
RUN if [ "${ADBLOCK}" = "1" ]; then \
      npm run build; \
    else \
      npm run clean \
      && npm run build:ts \
      && npm run build:schemas \
      && npm run build:devtools \
      && npm run build:openapi; \
    fi \
  && npm run build:function

# Prod-only tree, produced *before* the runtime stage copies it, so the
# devDependencies bytes never exist in any image layer.
RUN npm prune --omit=dev && npm cache clean --force && rm -rf /root/.npm /tmp/*

# ============================================================
# runtime
# ============================================================
FROM debian:bookworm-slim AS runtime

# 顶层 ARG 只对 FROM 生效，每个 stage 要用必须自己再声明一次
ARG NODE_VERSION
ARG TZ=Etc/UTC
ARG BLESS_USER_ID=999
ARG APP_DIR=/usr/src/app
ARG USQUE_VERSION=4.2.1
ARG TARGETARCH

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=${TZ} \
    APP_DIR=${APP_DIR} \
    HOST=0.0.0.0 \
    PORT=3000 \
    LANG=C.UTF-8 \
    DEBUG_COLORS=true \
    NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=true \
    CHROME_BIN=/opt/chrome/chrome \
    USQUE_BIN=/usr/local/bin/usque \
    WARP=1 \
    WARP_PORT=33283 \
    WARP_CONFIG=/home/blessuser/.config/usque/warp.json \
    WARP_DEVICE_NAME=browserless

# 依赖清单与 cloudflare-solver 对齐（Chrome 运行依赖 + Mesa/llvmpipe）；
# browserless 额外只保留 Node 需要的 dumb-init / xz-utils / libatomic1。
# 删除动作必须和 apt install 在同一个 RUN 里，否则字节留在 lower layer。
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip xz-utils dumb-init fontconfig \
    libatomic1 \
    fonts-liberation \
    libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
    libcups2 libdrm2 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
    libpango-1.0-0 libcairo2 libasound2 libxshmfence1 libx11-xcb1 libxkbcommon0 \
    xvfb libx11-6 libxext6 libxrender1 libxtst6 libxi6 libxss1 libxcursor1 libxinerama1 \
    libgl1 libegl1 libglx-mesa0 libgl1-mesa-dri \
    libgtk-3-0 libvulkan1 libxcb1 libglib2.0-0 libcurl4 libudev1 xdg-utils \
  && fc-cache -f \
  && rm -rf \
     /usr/share/doc /usr/share/man /var/lib/apt/lists/* /var/tmp/*

# Chrome 来源与 cloudflare-solver 完全一致：amd64/arm64 使用官方
# Google Chrome 包（品牌字段是 Google Chrome，不再是 Chromium / Chrome for
# Testing），其它架构回退 Debian chromium。统一落到 /opt/chrome/chrome。
RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${arch}" in \
    amd64) chrome_url=https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb ;; \
    arm64) chrome_url=https://dl.google.com/linux/direct/google-chrome-stable_current_arm64.deb ;; \
    *)     chrome_url="" ;; \
  esac; \
  if [ -n "$chrome_url" ]; then \
    echo "==> Official Google Chrome (${arch}): ${chrome_url}"; \
    curl -fL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 30 \
      -o /tmp/google-chrome.deb "$chrome_url"; \
    apt-get update; \
    apt-get install -y --no-install-recommends /tmp/google-chrome.deb; \
    rm -f /tmp/google-chrome.deb; \
    rm -rf /var/lib/apt/lists/*; \
  fi; \
  if [ ! -x /opt/google/chrome/chrome ]; then \
    echo "==> No official Google Chrome build for '${arch}', falling back to Debian chromium"; \
    apt-get update; \
    apt-get install -y --no-install-recommends chromium; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /opt/google/chrome; \
    real="$(readlink -f "$(command -v chromium || command -v chromium-browser)")"; \
    ln -sfn "$real" /opt/google/chrome/chrome; \
  fi; \
  mkdir -p /opt/chrome; \
  ln -sfn /opt/google/chrome/chrome /opt/chrome/chrome; \
  ln -sfn /opt/google/chrome/chrome /usr/local/bin/chrome; \
  ln -sfn /opt/google/chrome/chrome /usr/bin/google-chrome-stable; \
  ln -sfn /opt/google/chrome/chrome /usr/bin/google-chrome; \
  if [ -d /opt/google/chrome/locales ]; then \
    find /opt/google/chrome/locales -type f ! -name 'en-US.pak' ! -name 'en-GB.pak' -delete; \
  fi; \
  rm -rf /opt/google/chrome/WidevineCdm /opt/google/chrome/chrome_200_percent.pak; \
  magic="$(od -An -t x1 -N 4 /opt/google/chrome/chrome | tr -d ' \n')"; \
  test "$magic" = "7f454c46"; \
  /usr/local/bin/chrome --version || echo "warning: chrome --version failed (qemu?)" >&2

# WARP 出口：与 cloudflare-solver 内置同一版本 usque，把 MASQUE 隧道转成
# 本地 HTTP 代理；不需要 TUN / NET_ADMIN。默认由 scripts/start.sh 在 node 前启动。
RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${arch}" in \
    amd64) usqarch=amd64 ;; \
    arm64) usqarch=arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  url="https://github.com/Diniboy1123/usque/releases/download/v${USQUE_VERSION}/usque_${USQUE_VERSION}_linux_${usqarch}.zip"; \
  curl -fsSL --retry 3 --retry-all-errors -o /tmp/usque.zip "${url}"; \
  unzip -q /tmp/usque.zip -d /tmp/usque; \
  install -m 0755 /tmp/usque/usque /usr/local/bin/usque; \
  rm -rf /tmp/usque.zip /tmp/usque; \
  usque --help >/dev/null

RUN set -eux; \
  groupadd -r blessuser; \
  useradd --uid "${BLESS_USER_ID}" -r -g blessuser -G audio,video blessuser; \
  mkdir -p /home/blessuser/Downloads /home/blessuser/.config/usque "${APP_DIR}"; \
  chown -R blessuser:blessuser /home/blessuser

# 运行时需要**目标架构**的 node：不能从 builder COPY（那是构建机架构的）。
# 这里再下一次官方 tarball，同样做 sha256 校验；npm/npx 不装，运行时用不到。
RUN set -eux; \
  node_version="${NODE_VERSION#v}"; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${arch}" in \
    amd64) node_arch=x64 ;; \
    arm64) node_arch=arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  tarball="node-v${node_version}-linux-${node_arch}.tar.xz"; \
  base="https://nodejs.org/dist/v${node_version}"; \
  curl -fsSL --retry 5 --retry-all-errors -o "/tmp/${tarball}" "${base}/${tarball}"; \
  curl -fsSL --retry 5 --retry-all-errors -o /tmp/SHASUMS256.txt "${base}/SHASUMS256.txt"; \
  (cd /tmp && grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -); \
  tar -xJf "/tmp/${tarball}" -C /usr/local --strip-components=1 --no-same-owner \
    --exclude='*/npm' --exclude='*/npx' --exclude='*/corepack' --exclude='*/include' --exclude='*/share'; \
  rm -f "/tmp/${tarball}" /tmp/SHASUMS256.txt; \
  node -v

COPY --chown=blessuser:blessuser --from=builder /app ${APP_DIR}

WORKDIR ${APP_DIR}
USER blessuser

EXPOSE 3000
CMD ["./scripts/start.sh"]
