# fork 说明：Debian 基底 + patchright 的过盾镜像

这个 fork 不再是「在官方 browserless base 上打补丁」，而是换了个地基：

|          | 官方 browserless                                 | 本 fork（当前）                            |
| :------- | :----------------------------------------------- | :----------------------------------------- |
| 基底     | `ubuntu:resolute` + nvm                          | **`debian:bookworm-slim`**                 |
| Node     | nvm 装的 v26（`.nvm` 目录 232 MB）               | 官方 tarball，只留二进制                   |
| 浏览器   | playwright 的 chromium 或 `google-chrome-stable` | **官方 Google Chrome**（amd64/arm64 包，`/opt/chrome/chrome`） |
| 自动化库 | `playwright-core` + 5 个版本别名                 | **`patchright-core`**（单一版本）          |
| 引擎     | chromium / chrome / edge / firefox / webkit      | **只留 chrome 一套**                       |
| 镜像     | 2.49 GB                                          | **约 1.4 GB**                              |

镜像：`ghcr.io/kyuphoenix/browserless:gl`

---

## 1. 为什么换 Debian 基底

不是为了省那几个 MB，是为了让**操作系统的画像**和本项目（cloudflare-solver）
那套实测过 Turnstile 的环境一致：Xvfb `1920x1080x24`、Mesa/llvmpipe、
`TZ=Etc/UTC`、精简 apt 集合、同一份官方 Google Chrome。

单个 `docker/Dockerfile`，两个阶段都在 `debian:bookworm-slim` 上：

```
builder ① apt: curl xz-utils unzip python3 make g++ libatomic1
        ② Node 官方 tarball（带 sha256 校验）
        ③ npm ci → npm run build → npm run build:function
        ④ npm prune --omit=dev
runtime ① apt: Chrome 运行依赖 + Mesa + CJK 字体 + dumb-init + xvfb
        ② 官方 Google Chrome deb → /opt/chrome/chrome（amd64/arm64，裁剪语言包）
        ③ COPY --from=builder /app   ← prod 依赖 + build/static
        ④ usque（WARP 出口，默认随 start.sh 启动）
```

第 ④ 步的位置是关键。旧写法是在**运行时阶段** `npm prune`，分层文件系统下
prune 删掉的文件仍然留在 base 层里（实测 123 MB）。现在 prune 发生在
builder 里，运行时层只 `COPY` 结果，devDependencies 不在任何一层出现。

另外 `docker history` 里曾经有一层 382 MB 的
`RUN chown -R blessuser:blessuser $APP_DIR`——改元数据会把整棵树的文件内容
copy-up 到新层。现在用 `COPY --chown`，运行时也不需要写 `$APP_DIR`
（downloads/data/scratch/metrics 默认都在 `/tmp`，见 `src/config.ts`）。

上游那套 `docker/{base,chrome,chromium,edge,firefox,webkit,multi}` 和对应
workflow 都删了，只剩 `docker/Dockerfile` 和 `docker/sdk`。

## 2. 为什么用 patchright 而不是 playwright

patchright 是 playwright 的 stealth 补丁分支，补的正好是这个场景最疼的几条：

- **`Runtime.enable` 泄漏**：它在隔离的 ExecutionContext 里执行 JS，不再
  对页面 `enable` Runtime 域。本项目在 solver 侧做过对照实验：一次
  `Runtime.evaluate`（哪怕只读 `document.title`）之后，Cloudflare 立刻换发
  新挑战，而且真人在同一个浏览器里接着点也过不去。
- `Console.enable` 泄漏（代价：patchright 里 `console` 直接用不了）。
- 默认旗标：加 `--disable-blink-features=AutomationControlled`，
  去 `--enable-automation` / `--disable-popup-blocking` / `--disable-extensions`。

改动：

- `package.json`：`playwright-core` + 4 个版本别名 → `patchright-core@1.66.0`，
  `playwrightVersions` 收敛成一条。
- `src/config.ts`、`src/utils.ts`、`src/browsers/*` 的 import 全部指向
  `patchright-core`（patchright 是 drop-in 替换，API 一致）。
- 不再自己拼 `--disable-blink-features=AutomationControlled`：patchright 每个
  浏览器进程都会追加，我们再加一条就是同名重复开关（Chromium 只保留最后一条，
  值一样但命令行多一条肉眼可见的重复项）。`browsers.cdp.ts` 那条 puppeteer
  路径没有 patchright，仍然自己加。
- `Config#resolveExecutablePath`：patchright 自带的浏览器不存在时回落到系统
  Chrome。镜像里只有一份 Chrome，没有第二份 300 MB 的 Chromium。

> 补丁在**客户端库**里，所以调用方也必须用 patchright。服务端换成 patchright
> 只覆盖它自己驱动页面的那几条 REST 路由（`/function`、`/content`、
> `/screenshot`、`/pdf`）；客户端如果还用 playwright/puppeteer 连，它自己发的
> `Runtime.enable` 照样泄漏。

## 3. 浏览器：官方 Google Chrome，与 solver/容器实测环境对齐

Cloudflare 会看 UA-CH 品牌和浏览器版本，因此镜像直接使用官方 Google Chrome 包
（不是 Debian chromium，也不是 Chromium 品牌字段）：

- amd64/arm64 下载 `dl.google.com` 的 `google-chrome-stable` deb 并安装；其它架构回退 Debian chromium
- 安装路径统一软链到 `/opt/chrome/chrome`，`CHROME_BIN=/opt/chrome/chrome`
- 裁掉非 en-US/en-GB 语言包、WidevineCdm、`chrome_200_percent.pak`
- 同样用 `--use-gl=angle --use-angle=gl-egl` 走 Mesa/llvmpipe
- 不再设置 `LIBGL_ALWAYS_SOFTWARE` / `GALLIUM_DRIVER`，避免额外的渲染器环境差异
- 语言不强制设置（Chrome 默认 en-US）；不再注入 `--lang` / `--accept-lang`

solver 的默认（clean_profile）启动基线在 `src/chrome-flags.ts` 里维护；
`src/browsers/browsers.cdp.ts` 与 `browsers.playwright.ts` 两条启动路径都应用它。
## 4. 只留 Chromium 系

`src/routes/{chromium,edge,firefox,webkit}` 删除，`availableBrowsers` 只探测
chromium + chrome，`/meta` 里 firefox/webkit 恒为 null，`sdk-utils` 只装
chromium。`/chromium/*`、`/edge/*` 请求实测 404。

BQL（`src/bql`，GraphQL 那套）暂时保留：它和引擎无关，删它要动所有 route 的
构造函数签名（`bql` 是第 8 个位置参数），单独一次做更安全。

## 5. 怎么用

```bash
docker run -d --name browserless -p 3000:3000 \
  --shm-size=1g \
  ghcr.io/kyuphoenix/browserless:gl
```

有头、无头都可以过盾。容器内 `scripts/start.sh` 会自动在 `:99` 起 Xvfb，
所以传 `headless: false` 的客户端照旧可用；无头模式不再被 Cloudflare 识别——
服务端在启动参数上修补了 headless 的可检测特征（`BLESS_HEADLESS_TELLS`，默认全开）：

- `--user-agent`：把进程级 UA 里的 `HeadlessChrome` 换成 `Chrome`（跨域 OOPIF iframe 也一致；
  CDP 的 `Network.setUserAgentOverride` 到不了那里）
- `--screen-info`：虚拟屏幕 1920x1080，不再是 800x600
- `--blink-settings`：`(pointer: fine)` / `(hover: hover)`
- `--use-gl=angle --use-angle=gl-egl`：WebGL 走 Mesa/llvmpipe，和 headed/ solver 的渲染器字符串一致
  （不加时 headless 是 SwiftShader，这是个比 UA 更显眼的自动化信号）
- 去掉 `--hide-scrollbars` / `--mute-audio`（保留滚动条、不静音）

另外两项服务端指纹修补同时覆盖 `/chrome` 与 `/chrome/playwright`：

- **GPU 指纹**（`GPU_SPOOF=1`，默认开）：`GPU_PROFILE` 选择 7 套核显/独显配置之一
  （默认 `random`），在页面脚本执行前替换 WebGL `UNMASKED_VENDOR/RENDERER` 与
  WebGPU adapter info，并保持 `getParameter` 的 native `toString`。CDP 通道会通过
  Puppeteer 的 auto-attach 把脚本同步注入跨域 OOPIF iframe（Turnstile 的挂件 iframe），
  避免主机页与 iframe 指纹不一致。
- **时区**（`AUTO_TIMEZONE=1`，默认开）：启动时按当前出口（WARP → `DEFAULT_PROXY` → 直连）
  查询 `ipinfo.io` / `ipwho.is` / `ipapi.co` 的 IANA 时区，写入浏览器进程 `TZ` 和
  Playwright context `timezoneId` / CDP `Emulation.setTimezoneOverride`；`DEVICE_TIMEZONE`
  可固定覆盖，`GEO_TIMEOUT_MS` 控制单次查询超时。
- **WebRTC 防泄漏**（`WEBRTC_LEAK_PROTECTION=1`，默认开）：两条启动路径都加
  `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` 与
  `--webrtc-ip-handling-policy=disable_non_proxied_udp`。

实测（本 fork + patchright 客户端）：`/chrome/playwright` 带 `headless: true`
打开 ts-a / ts-b 均能过 Turnstile；显式传 `headless: false` 也仍然可用。

patchright 客户端（唯一被支持的用法）：

```js
import { chromium } from 'patchright';

const launch = encodeURIComponent(JSON.stringify({ headless: false }));
const browser = await chromium.connect(
  `ws://127.0.0.1:3000/chrome/playwright?launch=${launch}`,
);
const context = await browser.newContext();
const page = await context.newPage();
```

只用 CDP 的客户端（puppeteer / `connectOverCDP`）连 `/chrome`，那条路没有
patchright 的补丁，`Runtime.enable` 泄漏照旧。

环境变量：

| 变量                          | 作用                                                           |
| :---------------------------- | :------------------------------------------------------------- |
| `BLESS_HEADLESS_TELLS`        | 无头特征修补分量，默认全开；`0` 关闭，或逗号列表 `ua,screen,gpu,pointer,scrollbars,audio` 只开几项 |
| `AUTO_TIMEZONE`               | 默认 `1`：按当前出口 IP 自动探测并设置时区；`0` 关闭            |
| `DEVICE_TIMEZONE`             | 固定时区（IANA，如 `Asia/Hong_Kong`）；设置后跳过自动探测       |
| `GEO_TIMEOUT_MS`              | 自动时区查询单 provider 超时，默认 `5000`，范围 1000–30000      |
| `GPU_SPOOF`                   | 默认 `1`：注入 WebGL/WebGPU GPU 指纹伪装；`0` 关闭              |
| `GPU_PROFILE`                 | 默认 `random`；可选 `intel-uhd-620` / `intel-uhd-630` / `intel-iris-xe-tgl` / `intel-iris-xe-adl` / `amd-radeon-780m` / `amd-radeon-renoir` / `nvidia-rtx-4060-laptop` |
| `WEBRTC_LEAK_PROTECTION`      | 默认 `1`：禁用非代理 UDP，防 WebRTC 泄漏真实 IP；`0` 关闭       |
| `TZ`（build-arg）             | 容器基础时区，默认 `Etc/UTC`；运行时由 `AUTO_TIMEZONE` / `DEVICE_TIMEZONE` 覆盖 |
| `USQUE_VERSION`（build-arg）  | usque 版本，默认 `4.2.1`                                       |
| `WARP`                        | 镜像默认 `1`：start.sh 启动 usque 本地代理，浏览器默认走它；`0` 关闭 |
| `WARP_PORT`                   | usque 本地 HTTP 代理端口，默认 `33283`                         |
| `WARP_CONFIG`                 | usque 配置文件，默认 `/home/blessuser/.config/usque/warp.json` |
| `WARP_DEVICE_NAME`            | 匿名注册 WARP 时的设备名，默认 `browserless`                   |
| `WARP_IPV6` / `WARP_CONNECT_PORT` | 可选：usque 走 IPv6 / 改 MASQUE 连接端口                  |
| `ADBLOCK`（build-arg）        | 默认 1；置 0 跳过 uBlock 下载（只有 `blockAds: true` 才需要）  |

全部接口（鉴权、路由、参数、错误语义）见 [API 文档](./api.md)，机器可读的 OpenAPI 在服务根路径 `/docs/`。

### 两条 WS 通道对照

| 路由                  | 服务端实现                          | `?stealth=true`                                        | 客户端建议                            |
| :-------------------- | :---------------------------------- | :----------------------------------------------------- | :------------------------------------ |
| `/chrome`             | `puppeteer-core` + stealth 插件     | ✅ 含 UA 伪装（`X11; Linux x86_64` → `Windows NT 10.0`）和 JS evasion | puppeteer / `connectOverCDP`          |
| `/chrome/playwright`  | `patchright-core` 的 `launchServer` | ❌ 只加共享的 `stealthArgs()` 旗标（launch 时打 warning） | patchright 客户端 `connect()`         |

> `/chrome` 下还有一组同名的 HTTP 路由（`/chrome/content`、`/chrome/pdf`、`/chrome/screenshot` 等），那是 REST 接口，与上面的 WS CDP 通道不是一回事。

### 超时与心跳

- `TIMEOUT`（默认 30000，甲骨文容器配 180000）是从 job 开始执行起算的**硬上限**：不是空闲超时，不因客户端连接着而暂停/重置。到点后 WS 收到 1013 close frame、socket 被销毁、浏览器被回收；半开连接同样会被清掉。
- 请求可带 `?timeout=<毫秒>` 覆盖，但只能比服务端 `TIMEOUT` 更短：无效值（`0`、负数、非数字）忽略并回落到服务端值，超过服务端值则夹到服务端值（见 `src/utils.ts::parseClientTimeout`）。该值同时作为 Playwright 的 `protocolTimeout` 传入。
- 代理层**没有应用层心跳**：服务端不主动发 ping，也没有 pong 超时检测，只能等 TCP FIN/RST 或到 `TIMEOUT`。Cloudflare 对完全空闲的 WebSocket 约 100 秒会直接切断（客户端表现为 1006）；如果客户端可能长时间不发 CDP 消息，需要客户端自己发 ping 或无害 CDP 命令保活。

### 日志

- 镜像默认 `DEBUG=browserless*:info,browserless*:warn,browserless*:error,browserless*:fatal`（见 `src/config.ts::getDebug`）；要排查可临时设 `DEBUG=browserless*:info,browserless*:trace`。
- docker compose 里应配日志轮转（默认 json-file 无上限）：

```yaml
logging:
  driver: json-file
  options:
    max-size: "50m"
    max-file: "3"
```

## 6. 镜像内实测

`ghcr.io/kyuphoenix/browserless:gl`，patchright 客户端连 `/chrome/playwright`：

```json
{
  "webgl1": {
    "ok": true,
    "unmasked": "ANGLE (Mesa/X.org, llvmpipe (LLVM 15.0.6 256 bits), OpenGL 4.5)"
  },
  "webgl2": {
    "ok": true,
    "unmasked": "ANGLE (Mesa/X.org, llvmpipe (LLVM 15.0.6 256 bits), OpenGL 4.5)"
  },
  "webdriver": false,
  "language": "en-US",
  "languages": ["en-US", "en"],
  "brands": [
    { "brand": "Chromium", "version": "159" },
    { "brand": "Not/A)Brand", "version": "8" }
  ],
  "tz": "UTC"
}
```

WebGL 这里有一条容易踩的坑：Xvfb 下没有 `/dev/dri`，不强制 Mesa 走软件光栅
就会整条 blocklist 掉（`WebGL1 blocklisted`），`getContext('webgl')` 返回
**null**。真实用户机器上 WebGL 为 null 极罕见，比任何 renderer 字符串都显眼。
所以每次 launch 都和 solver 一样带
`--ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl`，而不是额外加
`--enable-unsafe-swiftshader`。

语言不再由 browserless 强行指定：solver 的 clean_profile 不传 `--lang` /
`--accept-lang`，Chrome 默认跟随容器 locale（`en-US`）。之前默认 `zh-CN` 是为了
中文环境画像，但实测和 solver 的 en-US/UTC 画像不一致；现在不要在服务端再加语言参数。
有特殊需要只能由调用方显式传 `launch.args`。

## 7. 改这个镜像要注意什么

1. **行尾必须 LF**。仓库里有 `.gitattributes` 钉死。CRLF 的 `#!/bin/bash\r`
   会让容器 `exec` 报 `no such file or directory`，`set -euo pipefail\r` 会让
   脚本直接语法错误。
2. **删除动作要和产生它的 RUN 合并**。否则字节留在 lower layer，镜像不变小。
3. **别在最终层 `npm prune`**。要 prune 就在 builder 里 prune，再 COPY。
4. 改完 `npm run build` 要能过：`tsc --noEmit`；
   `mocha build/browsers/*.spec.js`（99 passing）。
