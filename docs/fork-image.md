# 本 fork 相对上游 browserless 的改动

目标只有一个：**这台镜像里跑出来的 Chrome，在 Cloudflare Turnstile / cf_clearance
这类风控眼里要尽量像「一台真人的 Linux 桌面 Chrome」**，同时不牺牲镜像体积和启动速度。

上游 browserless 的定位是「远程浏览器 API」，不是「过盾」。默认配置里有几处会直接
把浏览器指纹打成服务器，下面逐条列改动和依据。

---

## 1. GL / WebGL：Xvfb 下 WebGL 不能是 `null`

### 现象

容器里 Chrome 跑在 Xvfb 上（有头模式，见第 4 节）。如果镜像里没有 Mesa，
`canvas.getContext('webgl')` 直接返回 **null**；就算装了 Mesa，Chromium 还会把它
判成软件渲染然后 blocklist 掉：

```
[VERBOSE] gpu/command_buffer/service/context_group.cc:140
ContextResult::kFatalFailure: WebGL1 blocklisted
```

`WEBGL_debug_renderer_info` 也就拿不到任何东西。

### 依据（本机实测，Debian 13 / Mesa 25.0.7 / Chrome for Testing 158.0.8127.107 / Xvfb 1920x1080x24）

| 配置                                           | `getContext('webgl')` | `UNMASKED_RENDERER_WEBGL`                                                             |
| :--------------------------------------------- | :-------------------- | :------------------------------------------------------------------------------------ |
| 有头 + Mesa，无任何开关                        | **null**              | —                                                                                     |
| 有头 + Mesa + `--ignore-gpu-blocklist`         | ok                    | `ANGLE (Mesa, llvmpipe (LLVM 19.1.7 256 bits), OpenGL 4.5)`                           |
| 有头 + 无 Mesa + `--enable-unsafe-swiftshader` | ok                    | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) ...), SwiftShader driver)` |
| `--headless=new`，无任何开关                   | ok                    | SwiftShader（headless 不需要开 unsafe）                                               |

「声称支持 WebGL 却拿不到上下文」在真实用户里极其罕见，比任何 renderer 字符串都显眼。

### 改动

- `docker/base/Dockerfile`：装 `libgl1-mesa-dri libglx-mesa0 libegl1 mesa-utils`，
  并固定 `LIBGL_ALWAYS_SOFTWARE=1` / `GALLIUM_DRIVER=llvmpipe`（容器里没有
  `/dev/dri`，不强制软件光栅时 libGL 会去开不存在的 DRI 设备然后失败）。
- `src/browsers/stealth-args.ts`：所有 launch 追加 `--ignore-gpu-blocklist`
  和 `--enable-unsafe-swiftshader`（后者是没 Mesa 时的兜底）。

---

## 2. 语言 / 时区必须自洽

`--lang=zh-CN` 会让 `navigator.language(s)`、`Accept-Language`、
`navigator.userAgentData` 一起变成中文语境，但容器默认 `TZ=America/Los_Angeles`：
页面里读 `Intl.DateTimeFormat().resolvedOptions().timeZone` 得到洛杉矶，
和「中文用户」自相矛盾。

另一个坑：**光靠 `--lang` 号是改不动 `navigator.language` 的**。实测
（CfT 158 + Xvfb，容器里 `LANG=C.UTF-8`）：

| 启动参数                              | `navigator.language` | `navigator.languages`  | 请求头 `Accept-Language` |
| :------------------------------------ | :------------------- | :--------------------- | :----------------------- |
| 无                                    | `en-US`              | `[en-US, en]`          | `en-US,en;q=0.9`         |
| `--lang=zh-CN`                        | `en-US`              | `[en-US, en]`          | `en-US,en;q=0.9`         |
| `--lang=zh-CN --accept-lang=zh-CN,zh` | `zh-CN`              | `[zh-CN, zh]`          | `zh-CN,zh;q=0.9`         |
| `--accept-lang=zh-CN,zh;q=0.9`        | `zh-CN`              | `[zh-CN, zh;q=0.9]` ❌ | `zh-CN,zh;q=0.9`         |

所以两条都要发，而且 `--accept-lang` 里**不能写 q 值**（q 会原样漏到
`navigator.languages`，真 Chrome 报的是 `["zh-CN","zh"]`）。

改动：

- `docker/base/Dockerfile`：`ARG TZ=Asia/Shanghai`（可用 build-arg 覆盖）。
- 语言提成环境变量 `BLESS_BROWSER_LANG`（默认 `zh-CN`），
  `stealthArgs()` 同时发 `--lang=` 和 `--accept-lang=`（后者由 `acceptLanguage()` 派生）。

---

## 3. 两条 launch 路径必须给出同一份命令行

browserless 有两套启动路径：

- `/chromium/*`、`/chrome/*` 等 → `src/browsers/browsers.cdp.ts`（puppeteer）
- `/playwright/*` → `src/browsers/browsers.playwright.ts`（playwright）

fork 之前只有 cdp 路径加了 `--disable-blink-features=AutomationControlled`
和 `--lang=zh-CN`，走 playwright 路由的会话一条都拿不到。

改动：新增 `src/browsers/stealth-args.ts` 作为唯一来源，两处都调用它。

顺带修掉一个**会静默丢参数**的坑：`--disable-blink-features` 和
`--disable-features` 一样是**单值**开关 —— 命令行上出现多次时 Chromium 只保留
最后一条。Playwright 客户端默认自己就会发
`--disable-blink-features=AutomationControlled`，直接 push 我们自己那条会让
先出现的那条整条失效。现在用 `withMergedBlinkFeatures()` 做并集，
统一输出成一条。

`--disable-blink-features=AutomationControlled` 的作用是覆盖 puppeteer 默认的
`--enable-automation`，让 `navigator.webdriver === false`。它是浏览器**原生**
行为，不是 `Object.defineProperty` 那种 JS 补丁，`Function.prototype.toString`
完整性探针查不出来。

---

## 4. 浏览器变体：用 Google Chrome stable，不要用 Playwright 的 Chromium

`navigator.userAgentData.brands` 是 UA 之外最容易露馅的一项：

| 浏览器                                               | `brands`                                                |
| :--------------------------------------------------- | :------------------------------------------------------ |
| 真实 Google Chrome stable（本机 158.0.8127.37 实测） | `[{Chromium,158},{Not.A/Brand,24},{Google Chrome,158}]` |
| Chrome for Testing 158（本机实测）                   | `[{Not.A/Brand,24},{Chromium,158}]`                     |
| Debian chromium 156（本机实测）                      | `[{Not:A-Brand,8},{Chromium,156}]`                      |

UA 里写着 `Chrome/158`，`brands` 里却没有 `Google Chrome` —— 这是一条
「自称 Chrome 但不是 Chrome」的矛盾信号。

所以 `.github/workflows/build-fork.yml` 默认构建 **`docker/chrome`**（Google 官方
deb，`scripts/install-chrome.sh`），`chromium` 变体保留给 armv7 之类的场景。
两个 Dockerfile 都改成 `FROM ghcr.io/<owner>/browserless-base`，
否则会从官方 base 起、把第 1 节的 GL 修复丢掉。

---

## 5. 必须用有头模式

上游默认是 headless（puppeteer/playwright 的默认值）。**过盾必须显式传
`headless: false`**：

```json
{
  "url": "https://example.com",
  "launch": { "headless": false }
}
```

`scripts/start.sh` 在 `DISPLAY` 未设置时会自动起
`Xvfb :99 -screen 0 1920x1080x24`，无需额外参数。headless 下 WebGL 走
SwiftShader、`navigator.userAgent` 里带 `HeadlessChrome`、`screen` 是
800x600 —— 每一条都是硬信号。

---

## 6. 镜像体积

已做掉的（都必须在「产生它们的那个 RUN」里删，否则字节留在 lower layer）：

| 项                                                                        | 省了               |
| :------------------------------------------------------------------------ | :----------------- |
| 不再 `apt-get upgrade`（旧字节会留在 lower layer，且构建不可复现）        | 与上游包变动量相关 |
| 删 `$NVM_DIR/.cache`（node tarball 缓存）                                 | 61 MB              |
| 删 `NotoSerifCJK-Regular/Bold`，CJK 只留 Sans                             | 51 MB              |
| `npm clean-install` / `npm prune` 之后`npm cache clean` + 删 `/root/.npm` | 小                 |

实测（`docker images`，Chrome stable 变体）：**2.49 GB → 2.33 GB**。

镜像内实际占用：`/opt/google` 458 MB（Chrome）、`node_modules` 309 MB、
`.nvm` 233 MB、`/usr/share/fonts` 207 MB、`static` 76 MB。

### 还没修的结构性浪费：~123 MB

`docker/*/Dockerfile` 的运行时阶段是 `FROM base` + `npm prune --omit=dev`。
分层文件系统下 **prune 删掉的文件仍然留在 base 层里**（base 的 node_modules
是 432 MB，prune 后 309 MB），所以 123 MB 的 devDependencies 会永远跟着最终镜像走。

真要修得把 base 拆成两个：构建版（全量依赖）和运行版
（`npm clean-install --omit=dev`），然后
`FROM runtime-base` + `COPY --from=builder build static extensions`。
改动面较大（CI 要推两个 base、构建时间翻倍），暂未做。

---

## 7. 怎么构建

```bash
# base（含 GL 驱动 + 时区）
docker build -f docker/base/Dockerfile \
  --build-arg NODE_VERSION="$(cat .nvmrc)" \
  -t ghcr.io/kyuphoenix/browserless-base:"$(cat .nvmrc)" .

# Chrome stable 变体
docker build -f docker/chrome/Dockerfile \
  --build-arg VERSION="$(cat .nvmrc)" \
  --build-arg BASE_IMAGE=ghcr.io/kyuphoenix/browserless-base \
  -t browserless:chrome .
```

或者直接跑 GitHub Actions 的 `build-fork`（`variant` 选 `chrome` / `chromium` / `both`）。

---

## 8. 构建后实测（镜像内）

`ghcr.io/kyuphoenix/browserless:gl`（Chrome stable 159 / Ubuntu 26.04 / Mesa LLVM 22.1.2），
用 puppeteer 连 `ws://host:3000/chrome?launch={"headless":false}` 后读出来的指纹：

```json
{
  "webgl1": { "ok": true, "unmasked": "ANGLE (Mesa, llvmpipe (LLVM 22.1.2 256 bits), OpenGL 4.6)" },
  "webgl2": { "ok": true, "unmasked": "ANGLE (Mesa, llvmpipe (LLVM 22.1.2 256 bits), OpenGL 4.6)" },
  "ua": "... Chrome/159.0.0.0 Safari/537.36",
  "webdriver": false,
  "language": "zh-CN",
  "languages": ["zh-CN", "zh"],
  "brands": [{"brand":"Google Chrome","version":"159"}, ...],
  "tz": "Asia/Shanghai",
  "screen": [1920, 1080, 24]
}
```

首版镜像（`--lang` 修前）同一探针在容器里拿到的 `language` 是 `en-US`，
就是第 2 节那个表里验证过的 `--lang` 不生效问题。
