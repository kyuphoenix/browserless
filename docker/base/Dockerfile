# Resolute is Ubuntu 26.04. Its codename keeps Dependabot digest refreshes enabled
# even when digest-only updates for numeric version tags are suppressed.
FROM ubuntu:resolute@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd

LABEL org.opencontainers.image.source=https://github.com/browserless/browserless

# Chrome/Edge vendor installers invoke apt without --no-install-recommends.
# Apply the minimal-package policy before any apt usage, including child images.
RUN printf 'APT::Install-Recommends "false";\n' > /etc/apt/apt.conf.d/99browserless

ARG DEBIAN_FRONTEND=noninteractive
# 时区必须和浏览器语言一致（--lang=zh-CN 见 src/browsers/stealth-args.ts）：
# Turnstile / 风控能读到 Intl.DateTimeFormat().resolvedOptions().timeZone，
# "zh-CN 的语言 + 洛杉矶的时区" 本身就是一条矛盾信号。
ARG TZ=Asia/Shanghai
ARG BLESS_USER_ID=999
ARG APP_DIR=/usr/src/app
ARG NODE_VERSION=v26.14.0
ARG NPM_VERSION=11.21.3

ENV NODE_VERSION=$NODE_VERSION
ENV NVM_DIR=/usr/src/.nvm
ENV NODE_PATH=$NVM_DIR/versions/node/$NODE_VERSION/bin
ENV PATH=$NODE_PATH:$PATH
ENV APP_DIR=$APP_DIR
ENV TZ=$TZ
ENV DEBIAN_FRONTEND=$DEBIAN_FRONTEND
ENV HOST=0.0.0.0
ENV PORT=3000
ENV LANG="C.UTF-8"
ENV DEBUG_COLORS=true
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV PLAYWRIGHT_BROWSERS_PATH=/usr/local/bin/playwright-browsers
# Xvfb 下没有 /dev/dri：强制 Mesa 走 llvmpipe 软件光栅，否则 libGL 会去尝试
# 打开不存在的 DRI 设备然后失败，Chrome 退回 SwiftShader（renderer 字符串变成
# "Google SwiftShader"，比 llvmpipe 更像服务器）。
ENV LIBGL_ALWAYS_SOFTWARE=1
ENV GALLIUM_DRIVER=llvmpipe

RUN mkdir -p $APP_DIR $NVM_DIR && \
  groupadd -r blessuser && useradd --uid ${BLESS_USER_ID} -r -g blessuser -G audio,video blessuser && \
  mkdir -p /home/blessuser/Downloads && \
  chown -R blessuser:blessuser /home/blessuser

WORKDIR $APP_DIR

COPY fonts/* /usr/share/fonts/truetype/
COPY fonts/fonts.conf /etc/fonts/local.conf

# Optional apt mirror override. Keep Ubuntu's upstream defaults unless a caller
# explicitly chooses a mirror serving both the archive and security suites.
ARG APT_MIRROR=
RUN if [ -n "${APT_MIRROR}" ]; then \
    sed -i "s|archive.ubuntu.com|${APT_MIRROR}|g; s|security.ubuntu.com|${APT_MIRROR}|g" \
      /etc/apt/sources.list.d/ubuntu.sources; \
  fi

RUN apt-get update \
  # 不要 apt-get upgrade：它把上游镜像里的包在新一层重新装一遍，旧字节永远留在
  # lower layer（白白胖几百 MB），而且同一份 Dockerfile 两次构建结果可能不同。
  # 要安全补丁就重新钉一次 ubuntu 的 digest。
  && apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  dumb-init \
  # Official Node.js >= 25 Linux binaries link against libatomic
  libatomic1 \
  unzip \
  wget \
  xvfb \
  # GL/EGL 驱动：Xvfb 下没有 DRI 驱动时 WebGL 会是 null，
  # 这是 Turnstile / 反自动化检测的强信号。补上 llvmpipe 软件渲染。
  libgl1-mesa-dri \
  libglx-mesa0 \
  libegl1 \
  mesa-utils \
  # Font packages
  fontconfig \
  fonts-freefont-ttf \
  fonts-gfs-neohellenic \
  fonts-indic \
  fonts-ipafont-gothic \
  fonts-kacst \
  fonts-liberation \
  fonts-noto-cjk \
  fonts-noto-color-emoji \
  fonts-roboto \
  fonts-thai-tlwg \
  fonts-ubuntu \
  fonts-wqy-zenhei \
  fonts-open-sans \
  fonts-crosextra-carlito \
  fonts-dejavu-core \
  && fc-cache -f -v \
  # Noto CJK 的 Serif 两份（Regular/Bold，共 53 MB）用不到，只留 Sans。
  # 删除必须和 apt install 在同一个 RUN 里，否则字节还留在上一层。
  && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* \
     /usr/share/fonts/truetype/noto \
     /usr/share/fonts/opentype/noto/NotoSerifCJK-*

# nvm v0.41.0: keep the installer and its payloads on the same immutable commit.
RUN curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/4e8758a801eea9479b32a904f31093e410ddaba4/install.sh -o /tmp/nvm-install.sh &&\
  echo '045932fe05f0d4247c946f2ec0ec4026dbfd8ce88a5f67ea28d8ea833227f48b  /tmp/nvm-install.sh' | sha256sum -c - &&\
  NVM_INSTALL_VERSION=4e8758a801eea9479b32a904f31093e410ddaba4 bash /tmp/nvm-install.sh &&\
  rm /tmp/nvm-install.sh &&\
  . $NVM_DIR/nvm.sh &&\
  nvm install $NODE_VERSION &&\
  npm install -g npm@$NPM_VERSION &&\
  # nvm 的下载缓存（node tarball，镜像里实测 61 MB）运行时用不到。
  rm -rf $NVM_DIR/.cache

COPY package.json package-lock.json ./

RUN npm clean-install && \
  npm cache clean --force && \
  rm -rf /root/.npm /tmp/*

# NODE_ENV is set after npm clean-install so devDependencies are present in
# this base image. Multi-stage browser images use this base for the build
# stage and then run `npm prune --omit=dev` in the runtime stage.
ENV NODE_ENV=production

COPY assets assets
COPY bin bin
COPY extensions extensions
COPY external external
COPY scripts scripts
COPY static static

RUN node scripts/install-playwright-ffmpeg.js

COPY CHANGELOG.md LICENSE NOTICE.txt README.md tsconfig.json ./

EXPOSE $PORT
