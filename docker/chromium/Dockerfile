ARG VERSION=latest

# 用本仓库自己构建的 base（含 Mesa/GL 驱动）。
ARG BASE_IMAGE=ghcr.io/kyuphoenix/browserless-base

# ============================================================
# Builder stage: compile TypeScript, generate static + extension
# assets, install the debugger. Inherits the full toolchain
# (devDependencies + optionalDependencies) from the base image.
# ============================================================
FROM ${BASE_IMAGE}:$VERSION AS builder
LABEL org.opencontainers.image.source=https://github.com/browserless/browserless

COPY src src/

RUN npm run build && \
    npm run build:function && \
    npm run install:debugger

# ============================================================
# Runtime stage: production-only deps + Chromium + built artifacts.
# `npm prune --omit=dev` strips ~100 MB of build/lint/test tooling.
# ============================================================
FROM ${BASE_IMAGE}:$VERSION
LABEL org.opencontainers.image.source=https://github.com/browserless/browserless

# Drop devDependencies — the base image installs the full tree so the
# builder stage can compile, but the runtime image only needs runtime deps.
RUN npm prune --omit=dev && npm cache clean --force && rm -rf /root/.npm /tmp/*

# NOTE it's important to not use npx playwright-core here since it'll likely install
# a more recent version than we potentially have in our own package.json
RUN ./node_modules/playwright-core/cli.js install --with-deps chromium && \
    apt-get clean && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

# Pull built artifacts from builder. `static/` and `extensions/` are
# enriched by `npm run build` (adblock filters, devtools, function
# bundle, debugger payload).
# 所有权必须在 COPY 时定： `chown -R` 会把整棵树的文件内容 copy-up 到新层，
# 白白多出几百 MB（见 docker/chrome/Dockerfile 的注释）。
COPY --chown=blessuser:blessuser --from=builder $APP_DIR/build ./build
COPY --chown=blessuser:blessuser --from=builder $APP_DIR/static ./static
COPY --chown=blessuser:blessuser --from=builder $APP_DIR/extensions ./extensions

RUN chown blessuser:blessuser $APP_DIR

USER blessuser

CMD ["./scripts/start.sh"]
