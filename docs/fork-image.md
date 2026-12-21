# fork 说明：Debian 基底 + patchright 的过盾镜像

这个 fork 不再是「在官方 browserless base 上打补丁」，而是换了个地基：

|          | 官方 browserless                                 | 本 fork（当前）                            |
| :------- | :----------------------------------------------- | :----------------------------------------- |
| 基底     | `ubuntu:resolute` + nvm                          | **`debian:bookworm-slim`**                 |
| Node     | nvm 装的 v26（`.nvm` 目录 232 MB）               | 官方 tarball，只留二进制                   |
| 浏览器   | playwright 的 chromium 或 `google-chrome-stable` | **`google-chrome-stable` deb**（品牌一致） |
| 自动化库 | `playwright-core` + 5 个版本别名                 | **`patchright-core`**（单一版本）          |
| 引擎     | chromium / chrome / edge / firefox / webkit      | **只留 chrome 一套**                       |
| 镜像     | 2.49 GB                                          | **1.39 GB**                                |

镜像：`ghcr.io/kyuphoenix/browserless:gl`

---

## 1. 为什么换 Debian 基底

不是为了省那几个 MB，是为了让**操作系统的画像**和本项目（cloudflare-solver）
那套实测过 Turnstile 的环境一致：Xvfb `1920x1080x24`、Mesa/llvmpipe、
`TZ=Asia/Shanghai`、精简 apt 集合。

单个 `docker/Dockerfile`，两个阶段都在 `debian:bookworm-slim` 上：

```
builder ① apt: curl xz-utils unzip python3 make g++ libatomic1
        ② Node 官方 tarball（带 sha256 校验）
        ③ npm ci → npm run build → npm run build:function
        ④ npm prune --omit=dev
runtime ① apt: Chrome 运行依赖 + Mesa + CJK 字体 + dumb-init + xvfb
        ② google-chrome-stable deb（apt 解析 Depends）
        ③ COPY --from=builder /app   ← prod 依赖 + build/static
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

## 3. 浏览器：deb 而不是 Chrome for Testing

一开始图省事用了 CfT（少一圈 GTK 依赖），实测出问题：

|                      | `navigator.userAgentData.brands`             | UA 字符串                      |
| :------------------- | :------------------------------------------- | :----------------------------- |
| Chrome for Testing   | `["Chromium","Not/A)Brand"]`                 | `Chrome/159.0.0.0` ❌ 自相矛盾 |
| google-chrome-stable | `["Google Chrome","Not/A)Brand","Chromium"]` | `Chrome/159.0.0.0` ✅          |

CfT 是未打品牌的构建，UA 里写着 Chrome 品牌列表里却没有 Google Chrome ——
这正是风控最爱抓的那类矛盾。多花约 120 MB 装 deb 换掉这个信号是划算的。
要体积就用 `--build-arg CHROME_FLAVOR=cft`。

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
- `--use-gl=angle --use-angle=gl`：WebGL 走 Mesa/llvmpipe，和 headed 的渲染器字符串一致
  （不加时 headless 是 SwiftShader，这是个比 UA 更显眼的自动化信号）
- 去掉 `--hide-scrollbars` / `--mute-audio`（保留滚动条、不静音）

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
| `BLESS_BROWSER_LANG`          | 浏览器语言，默认 `zh-CN`；同时派生 `--lang` 和 `--accept-lang` |
| `BLESS_HEADLESS_TELLS`        | 无头特征修补分量，默认全开；`0` 关闭，或逗号列表 `ua,screen,gpu,pointer,scrollbars,audio` 只开几项 |
| `TZ`（build-arg）             | 时区，默认 `Asia/Shanghai`，必须和语言自洽                     |
| `CHROME_FLAVOR`（build-arg）  | `deb`（默认）/ `cft`                                           |
| `CHROME_VERSION`（build-arg） | 只对 `cft` 有效，留空取当前 stable                             |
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
  "language": "zh-CN",
  "languages": ["zh-CN", "zh"],
  "brands": [
    { "brand": "Google Chrome", "version": "159" },
    { "brand": "Not/A)Brand", "version": "8" },
    { "brand": "Chromium", "version": "159" }
  ],
  "tz": "Asia/Shanghai"
}
```

WebGL 这里有一条容易踩的坑：Xvfb 下没有 `/dev/dri`，不强制 Mesa 走软件光栅
就会整条 blocklist 掉（`WebGL1 blocklisted`），`getContext('webgl')` 返回
**null**。真实用户机器上 WebGL 为 null 极罕见，比任何 renderer 字符串都显眼。
所以镜像里钉了 `LIBGL_ALWAYS_SOFTWARE=1` / `GALLIUM_DRIVER=llvmpipe`，并且
每次 launch 都带 `--ignore-gpu-blocklist --enable-unsafe-swiftshader`
（后者是没 Mesa 时的兜底，见 `src/browsers/stealth-args.ts`）。

语言那条也有坑：**`--lang=zh-CN` 改不动 `navigator.language`**。

| 启动参数                              | `navigator.language` | `navigator.languages`  | 请求头           |
| :------------------------------------ | :------------------- | :--------------------- | :--------------- |
| 无                                    | `en-US`              | `[en-US, en]`          | `en-US,en;q=0.9` |
| `--lang=zh-CN`                        | `en-US`              | `[en-US, en]`          | `en-US,en;q=0.9` |
| `--lang=zh-CN --accept-lang=zh-CN,zh` | `zh-CN`              | `[zh-CN, zh]`          | `zh-CN,zh;q=0.9` |
| `--accept-lang=zh-CN,zh;q=0.9`        | `zh-CN`              | `[zh-CN, zh;q=0.9]` ❌ | `zh-CN,zh;q=0.9` |

`--accept-lang` 里不能写 q 值（q 会原样漏进 `navigator.languages`）。

## 7. 改这个镜像要注意什么

1. **行尾必须 LF**。仓库里有 `.gitattributes` 钉死。CRLF 的 `#!/bin/bash\r`
   会让容器 `exec` 报 `no such file or directory`，`set -euo pipefail\r` 会让
   脚本直接语法错误。
2. **删除动作要和产生它的 RUN 合并**。否则字节留在 lower layer，镜像不变小。
3. **别在最终层 `npm prune`**。要 prune 就在 builder 里 prune，再 COPY。
4. 改完 `npm run build` 要能过：`tsc --noEmit`；
   `mocha build/browsers/*.spec.js`（99 passing）。
