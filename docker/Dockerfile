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
# builder
# ============================================================
FROM debian:bookworm-slim AS builder

ARG NODE_VERSION
ARG TARGETARCH

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils python3 make g++ \
    libatomic1 \
  && rm -rf /var/lib/apt/lists/*

# Node from the official tarball, pinned and checksum-verified: the base is
# plain Debian, so there is no nvm to keep in sync and no 232 MB .nvm tree.
RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${arch}" in \
    amd64) node_arch=x64 ;; \
    arm64) node_arch=arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  base="https://nodejs.org/dist/v${NODE_VERSION}"; \
  curl -fsSL --retry 5 --retry-all-errors -o /tmp/node.tar.xz \
    "${base}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
  curl -fsSL --retry 5 --retry-all-errors -o /tmp/SHASUMS256.txt \
    "${base}/SHASUMS256.txt"; \
  (cd /tmp && grep " node-v${NODE_VERSION}-linux-${node_arch}.tar.xz\$" SHASUMS256.txt | sha256sum -c -); \
  tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
  rm -f /tmp/node.tar.xz /tmp/SHASUMS256.txt; \
  node -v; npm -v

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .

# build:ts + schemas + adblock + devtools + openapi, then the /function bundle.
RUN npm run build && npm run build:function

# Prod-only tree, produced *before* the runtime stage copies it, so the
# devDependencies bytes never exist in any image layer.
RUN npm prune --omit=dev && npm cache clean --force && rm -rf /root/.npm /tmp/*

# ============================================================
# runtime
# ============================================================
FROM debian:bookworm-slim AS runtime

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
    ca-certificates curl unzip dumb-init fontconfig \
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

# Chrome for Testing 而不是 google-chrome-stable 的 .deb：deb 会拖进
# xdg-utils / libgtk-3-0 / libgtk-4-1 / libu2f-udev 一大串，镜像立起来大 150 MB 以上，
# 而我们只要 /opt/chrome 那一个目录。二进制仍然报 "Google Chrome" 品牌。
RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${arch}" in \
    amd64) cft=linux64 ;; \
    arm64) cft=linux-arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  ver="${CHROME_VERSION}"; \
  if [ -z "${ver}" ]; then \
    ver="$(curl -fsSL --retry 5 --retry-all-errors \
      https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json \
      | sed -n 's/.*"stable":{[^}]*"version":"\([^"]*\)".*/\1/p')"; \
  fi; \
  echo "==> Chrome for Testing ${ver} (${arch})"; \
  curl -fsSL --retry 5 --retry-all-errors -o /tmp/chrome.zip \
    "https://storage.googleapis.com/chrome-for-testing-public/${ver}/${cft}/chrome-${cft}.zip"; \
  unzip -q /tmp/chrome.zip -d /opt; \
  rm -f /tmp/chrome.zip; \
  mv "/opt/chrome-${cft}" /opt/chrome; \
  ln -sf /opt/chrome/chrome /usr/bin/google-chrome-stable; \
  ln -sf /opt/chrome/chrome /usr/bin/google-chrome; \
  chrome_version="$(/opt/chrome/chrome --version)"; \
  echo "==> ${chrome_version}"

RUN set -eux; \
  groupadd -r blessuser; \
  useradd --uid "${BLESS_USER_ID}" -r -g blessuser -G audio,video blessuser; \
  mkdir -p /home/blessuser/Downloads "${APP_DIR}"; \
  chown -R blessuser:blessuser /home/blessuser

# node 二进制就够运行时用；npm/npx 只在构建阶段有意义。
COPY --from=builder /usr/local/bin/node /usr/local/bin/node

COPY --chown=blessuser:blessuser --from=builder /app ${APP_DIR}

WORKDIR ${APP_DIR}
USER blessuser

EXPOSE 3000
CMD ["./scripts/start.sh"]
