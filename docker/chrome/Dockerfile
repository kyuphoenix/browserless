ARG VERSION=latest

# 用本仓库自己构建的 base（含 Mesa/GL 驱动）。直接引用官方
# ghcr.io/browserless/base 的话，下面那几行 GL 修复就白做了。
ARG BASE_IMAGE=ghcr.io/kyuphoenix/browserless-base

# ============================================================
# Builder stage: compile TypeScript, generate static + extension
# assets, install the debugger. Inherits the full toolchain
# (devDependencies) from the base image.
# ============================================================
FROM ${BASE_IMAGE}:$VERSION AS builder
LABEL org.opencontainers.image.source=https://github.com/browserless/browserless

COPY src src/

RUN npm run build && \
    npm run build:function && \
    npm run install:debugger

# ============================================================
# Runtime stage: production-only deps + Chrome + built artifacts.
# ============================================================
FROM ${BASE_IMAGE}:$VERSION
LABEL org.opencontainers.image.source=https://github.com/browserless/browserless

# Drop devDependencies — base installs the full tree so the builder stage
# can compile, but the runtime image only needs runtime deps.
RUN npm prune --omit=dev && npm cache clean --force && rm -rf /root/.npm /tmp/*

# Installs Google's deb directly for the native arch — playwright's own
# `install chrome` hard-fails on arm64. See the script for details.
RUN bash ./scripts/install-chrome.sh && \
    apt-get clean && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

# 所有权必须在 COPY 时定，不能用后面的 `chown -R`：
# 分层文件系统下 `chown -R $APP_DIR` 会把整棵目录树的**文件内容**
# copy-up 到一个新层里，实测白白多出 **382 MB**（node_modules 309 + static 76）。
COPY --chown=blessuser:blessuser --from=builder $APP_DIR/build ./build
COPY --chown=blessuser:blessuser --from=builder $APP_DIR/static ./static
COPY --chown=blessuser:blessuser --from=builder $APP_DIR/extensions ./extensions

# 只把顶层目录改成 blessuser（只改 inode，几乎不占空间），保持
# 「$APP_DIR 下能新建文件」的旧行为；里面已有文件是只读的，
# 而且运行时所有可写路径（downloads/data/scratch/metrics）默认都在 /tmp。
RUN chown blessuser:blessuser $APP_DIR

USER blessuser

CMD ["./scripts/start.sh"]
