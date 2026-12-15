# browserless on a plain Debian base, with the browser/OS environment modelled on
# the cloudflare-solver image (which is what actually has to survive Turnstile).
#
# Why not the upstream browserless base? That one is Ubuntu 26.04 + nvm + the
# full npm tree + every font package + an untrimmed apt set: 2.3 GB of image for
# a browser plus a Node server. Everything below is the same server on a trimmed
# bookworm-slim, and the only browser automation library is patchright.
#
# Two stages, and the split matters:
#   builder  — devDependencies live here and never reach the runtime layer.
#   runtime  — node binary + prod node_modules + Chrome. No npm, no toolchain.
# `npm prune --omit=dev` in a later stage would *not* work: under a layered
# filesystem the pruned bytes stay in the lower layer (that alone was 123 MB in
# the old image), so the prune happens before anything is copied over.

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
ARG TZ=Asia/Shanghai
ARG BLESS_USER_ID=999
ARG APP_DIR=/usr/src/app
# Empty = resolve the current stable build from Chrome-for-Testing's index.
# Pin it (e.g. 159.0.7629.0) when you need byte-identical rebuilds.
ARG CHROME_VERSION=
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
    # Mesa 走 llvmpipe 软件光栅：Xvfb 下没有 /dev/dri，不强制的话 libGL 会去开
    # 一个不存在的 DRI 设备然后失败，WebGL 直接是 null（这是最强的机器信号）。
    LIBGL_ALWAYS_SOFTWARE=1 \
    GALLIUM_DRIVER=llvmpipe

# 依赖清单照抄 cloudflare-solver（那套是实测过 Turnstile 的最小集合），
# 只额外加了 Mesa 和 CJK 字体。删除动作必须和 apt install 在同一个 RUN 里，
# 否则字节留在 lower layer。
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip xz-utils dumb-init fontconfig \
    # Node 26 的 Linux 官方二进制链接 libatomic；xz-utils 是解 node tarball 用的
    libatomic1 \
    fonts-liberation fonts-noto-cjk \
    libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
    libcups2 libdrm2 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
    libpango-1.0-0 libcairo2 libasound2 libxshmfence1 libx11-xcb1 libxkbcommon0 \
    xvfb libx11-6 libxext6 libxrender1 libxtst6 libxi6 libxss1 libxcursor1 libxinerama1 \
    libgl1 libegl1 libglx-mesa0 libgl1-mesa-dri \
  && fc-cache -f \
  # Noto CJK 只留 Sans，Serif 两份是 53 MB。
  && rm -rf /usr/share/fonts/opentype/noto/NotoSerifCJK-* \
     /usr/share/doc /usr/share/man /var/lib/apt/lists/* /var/tmp/*

# 浏览器来源。默认 deb（Google 官方 Chrome stable），不用 Chrome for Testing：
# CfT 是**未打品牌**的构建，实测 navigator.userAgentData.brands 只有
# ["Chromium", "Not/A)Brand"]，而 UA 字符串里写的是 "Chrome/159.0.0.0" ——
# 真 Chrome 这三处是一致的（brands 里有 "Google Chrome"）。这种自相矛盾正是
# 风控爱抓的信号，所以宁可多花 ~200 MB 装 deb。
# CHROME_FLAVOR=cft 可切回 CfT（体积小，但没有 Google Chrome 品牌）。
ARG CHROME_FLAVOR=deb
ARG CHROME_VERSION=

RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${arch}" in \
    amd64) deb_arch=amd64; cft=linux64 ;; \
    arm64) deb_arch=arm64; cft=linux-arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  if [ "${CHROME_FLAVOR}" = "deb" ]; then \
    curl -fsSL --retry 5 --retry-all-errors -o /tmp/chrome.deb \
      "https://dl.google.com/linux/direct/google-chrome-stable_current_${deb_arch}.deb"; \
    # 上一层的 apt lists 已经被删了，这里重新拉一次再装；\
    # 让 apt 自己解析 Depends（GTK / xdg-utils 那一串），装完清干净。\
    apt-get update; \
    apt-get install -y --no-install-recommends /tmp/chrome.deb; \
    rm -f /tmp/chrome.deb; \
    rm -rf /var/lib/apt/lists/*; \
  else \
    ver="${CHROME_VERSION}"; \
    if [ -z "${ver}" ]; then \
      # 索引里的键是 "Stable"（大写 S），取不到就直接失败，不要落在空版本上。\
      ver="$(curl -fsSL --retry 5 --retry-all-errors \
        https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json \
        | sed -n 's/.*"Stable":{"channel":"Stable","version":"\([^"]*\)".*/\1/p')"; \
    fi; \
    test -n "${ver}"; \
    echo "==> Chrome for Testing ${ver} (${arch})"; \
    curl -fsSL --retry 5 --retry-all-errors -o /tmp/chrome.zip \
      "https://storage.googleapis.com/chrome-for-testing-public/${ver}/${cft}/chrome-${cft}.zip"; \
    unzip -q /tmp/chrome.zip -d /opt; \
    rm -f /tmp/chrome.zip; \
    mv "/opt/chrome-${cft}" /opt/chrome; \
    ln -sf /opt/chrome/chrome /usr/bin/google-chrome-stable; \
    ln -sf /opt/chrome/chrome /usr/bin/google-chrome; \
  fi; \
  # arm64 在 amd64 构建机上走 qemu，Chrome 跑 --version 有可能直接崩；
  # 二进制是否存在才是硬指标，版本号打不出来只 warn。
  google-chrome-stable --version || echo "warning: chrome --version failed (qemu?)" >&2

RUN set -eux; \
  groupadd -r blessuser; \
  useradd --uid "${BLESS_USER_ID}" -r -g blessuser -G audio,video blessuser; \
  mkdir -p /home/blessuser/Downloads "${APP_DIR}"; \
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
