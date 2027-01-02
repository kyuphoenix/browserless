# API 文档（本 fork）

本文按本仓库源码整理，只覆盖**本 fork 实际注册的路由**。上游 browserless
还有 chromium / edge / firefox / webkit 等引擎的路由，本 fork 已删除
（见 [fork-image.md](./fork-image.md)），请求这些路径会得到 404。

机器可读的 OpenAPI（Swagger UI）在服务根路径下：

```
https://<host>/docs/
```

请求体字段的精确 schema 以该 OpenAPI 为准；本文讲调用方式、通道差异和
本 fork 特有的行为（stealth 差异、超时夹紧、默认 headless 等）。

---

## 1. 鉴权

| 方式                          | 说明                                                                 |
| :---------------------------- | :------------------------------------------------------------------- |
| `Authorization: Bearer <TOKEN>` | **推荐**。`TOKEN` 由部署侧环境变量 `TOKEN` 决定                 |
| `?token=<TOKEN>` 查询参数     | 可用，但 token 会进 URL 和访问日志；服务端 shim 会把它移到请求头 |
| `TOKEN_HEADER=<name>` 自定义头 | 设置后只读该请求头里的**原始 token**（不带 `Bearer` 前缀）       |

- 未配置 `TOKEN` 时不鉴权（开发模式）；`STRICT_TOKEN_USE=true` 时拒绝无 token 启动。
- 未带或带错 token 访问鉴权路由返回 **401**。
- 静态资源（`/`、`/docs/`）和 `/devtools/page/*` 不鉴权，其余浏览器与管理接口都需要。

```bash
curl -H "Authorization: Bearer $TOKEN" https://<host>/pressure
# 不带 token:
curl https://<host>/pressure   # -> 401
```

## 2. 通用查询参数

所有浏览器接口（HTTP + WS）都支持以下参数（`src/http.ts` 的
`SystemQueryParameters` 与 legacy shim）：

| 参数             | 说明                                                                 |
| :--------------- | :------------------------------------------------------------------- |
| `launch`         | 启动参数，JSON 或 base64 编码的 JSON，需 URL 编码。内容随路由不同（见 §3） |
| `timeout`        | 本次请求的超时（毫秒）。**只能调短、不能关掉也不能放大**：无效/非正数被忽略，超过服务端 `TIMEOUT` 的值会被夹到服务端值（`parseClientTimeout`）。该值同时作为 Playwright 的 `protocolTimeout` |
| `token`          | 见 §1                                                                |
| `trackingId`     | 自定义会话标识，可在 `/sessions` 里看到，也可用 `/kill/<trackingId>` 终止 |
| `blockAds`       | 是否加载 uBlock-Lite 广告拦截扩展                                    |
| `blockAdsInclude` | `blockAds` 的规则集（CSV 或 JSON 数组文本）                         |
| `profile`        | 已认证 profile 名（构建不带 profile 子系统时为 no-op）              |
| `headless`       | legacy 参数，等价于 `launch.headless`（`false` / `shell` / 其它为 true） |
| `stealth`       | legacy 参数，等价于 `launch.stealth`；只对 `/chrome` CDP 通道生效（见 §3） |
| `ignoreDefaultArgs` / `slowMo` / `ignoreHTTPSErrors` | legacy 参数，等价于对应的 launch 选项 |
| `--proxy-server` | 代理服务器地址，等价于在 launch 的 `args` 里加 `--proxy-server=<url>`。**没有 `?proxy=` 这个参数**，传了会被当未知参数拒绝（400） |

> `launch` 里未声明的键会被透传给底层启动器（puppeteer.launch /
> playwright.launchServer），未知键由启动器忽略或报错，取决于底层。

## 3. WebSocket 接口

### 3.1 `/chrome` —— CDP 通道（puppeteer 服务端）

- 客户端用 `connectOverCDP`（puppeteer / playwright / patchright 均可）连接。
- `launch` 是 **puppeteer.launch 选项**：`headless`、`args`、`defaultViewport`、
  `ignoreDefaultArgs`、`acceptInsecureCerts`、`slowMo`、`userDataDir` 等
  （类型见 `src/types.ts` 的 `CDPLaunchOptions`）。
- **不传 `launch` 时 puppeteer 默认 headless**。无头模式下服务端会自动修补
  headless 可检测特征（见 `BLESS_HEADLESS_TELLS`）：进程级 `--user-agent`（去掉
  `HeadlessChrome`）、`--screen-info`、`--blink-settings` 指针模拟、
  `--use-gl=angle --use-angle=gl-egl`（WebGL 走 Mesa/llvmpipe，与 headed/solver 一致），
  并去掉 `--hide-scrollbars` / `--mute-audio`，所以不传 `headless:false` 也能过 Turnstile；
  需要传统有头模式时仍可显式传 `headless:false`。
- `?stealth=true`（或 `launch.stealth=true`）启用服务端 stealth 插件
  （`@zorilla/puppeteer-extra-plugin-stealth`）：UA 伪装
  （Linux → `Windows NT 10.0; Win64; x64`）、UA-CH、webdriver 等一系列 JS 层规避。
  实测：同样打开 nodeseek `/board`，不带 stealth 卡在"请稍候…"、挂件不渲染；
  带 `stealth=true` 约 3 秒静默通过。
- 代理：镜像默认 `WARP=1`，浏览器会话会自动追加 solver 同款 usque WARP 代理
  `--proxy-server=http://127.0.0.1:${WARP_PORT}`；`WARP=0` 可关闭。
  调用方显式传 `launch.args` 的 `--proxy-server=http://host:port` 或
  Playwright 的 `launch.proxy` 时以调用方为准。需账密的代理 Chromium 本身不支持
  在该参数里内嵌，可用页面层 `Fetch.authRequired` 事件补认证，或改走 playwright 通道的 `launch.proxy`。

```js
import { chromium } from 'patchright';

// stealth CDP 通道（服务端插件过盾）：
const browser = await chromium.connectOverCDP(
  'wss://<host>/chrome?token=<TOKEN>&stealth=true',
  { timeout: 60000 },
);
const [ctx] = browser.contexts();
const page = await ctx.newPage();
await page.goto('https://www.nodeseek.com/board');
// ... 用完必须 close，否则会话一直占着并发名额直到服务端 TIMEOUT
await browser.close();
```

### 3.2 `/chrome/playwright` —— Playwright 通道（patchright 服务端）

- 服务端用 **patchright-core** 的 `launchServer` 起浏览器，客户端必须用
  playwright 系客户端的 `connect()` 连接（**不能**用 `connectOverCDP` 连这里）。
  服务端会校验请求头 UA 里包含 `playwright`，否则返回 400。
- `launch` 是 **playwright.launchServer 选项**：`headless`、`args`、
  `chromiumSandbox`、`proxy: { server, username, password, bypass }` 等
  （类型见 `src/types.ts` 的 `BrowserServerOptions`）。
- **不传 `headless` 时服务端默认追加 `--headless=new`**；无头时同样自动应用
  headless 特征修补（进程级 UA、pointer、去掉 `--hide-scrollbars` / `--mute-audio`）。
  显式传 `{"headless": false}` 则走容器 Xvfb 里的有头模式。
- `stealth` 参数在此通道**无效**（只共享 `stealthArgs()` 的 solver 启动基线：
  `--ignore-gpu-blocklist`、`--use-gl=angle`、`--use-angle=gl-egl` 以及 solver
  的 `--disable-features` / `--enable-features`；不强制语言，也不额外加
  `AutomationControlled`；没有 UA 伪装和 JS 规避插件）。传入 `stealth=true` 时
  服务端会打一条 warning 说明。patchright 客户端自带的隐身补丁在
  headed 与 headless（服务端修补 headless 特征后）两种模式下均实测可过
  Turnstile / nodeseek 整页盾。

```js
import { chromium } from 'patchright';

const launch = encodeURIComponent(JSON.stringify({ headless: false }));
const browser = await chromium.connect(
  `wss://<host>/chrome/playwright?launch=${launch}`,
  { headers: { Authorization: `Bearer ${TOKEN}` } },
);
const page = await browser.newPage();
await page.goto('https://example.com');
await browser.close();
```

### 3.3 其他 WS 路由

| 路径                  | 说明                                                                    |
| :-------------------- | :---------------------------------------------------------------------- |
| `/chrome/bql`         | BrowserQL over WebSocket，见 [bql.md](./bql.md)                         |
| `/devtools/browser/*` | 浏览器级 CDP 端点（`/json/version` 返回的 `webSocketDebuggerUrl`），供 `connectOverCDP` 内部使用 |
| `/devtools/page/*`    | 页面级 CDP 端点，`auth=false`                                          |
| `/function/connect/*` | `POST /chrome/function` 内部建立客户端连接用，不供直接调用              |

> 本 fork 未注册的路径（如 `/chromium`、`/playwright/chromium`、`/edge/*`、
> `/firefox/*`、根路径 `/`）一律 404。开源版 README 中的根路径连接示例
> （`ws://localhost:3000`）在本 fork 不可用，必须带 `/chrome` 或
> `/chrome/playwright` 后缀。

## 4. HTTP 浏览器接口

均为 POST + JSON 请求体（下表另有标注的除外），需要鉴权，走并发限制
（`CONCURRENT` / `QUEUED`）。精确字段以 `/docs/` 的 OpenAPI schema 为准。

| 路径                     | 用途                                                                 |
| :----------------------- | :------------------------------------------------------------------- |
| `POST /chrome/content`   | 给定 `url` 或 `html`，返回页面加载并执行 JS 后的 HTML                |
| `POST /chrome/screenshot`| 给定 `url` 或 `html`，返回截图（PNG/JPEG）                          |
| `POST /chrome/pdf`       | 给定 `url` 或 `html`，返回 PDF                                       |
| `POST /chrome/function`  | 在浏览器上下文运行 puppeteer 代码（请求体 JSON 或 JS；`?timeout=` 映射为 `protocolTimeout`） |
| `POST /chrome/scrape`    | 按选择器抓取页面内容，返回 JSON                                      |
| `POST /chrome/download`  | 跑一段 puppeteer 代码并把浏览器下载的文件返回（无下载 30s 后 404，失败 502） |
| `POST /chrome/performance` | 对 `url` 跑 Lighthouse 审计                                        |
| `POST /chrome/bql`       | 执行 BrowserQL 操作，见 [bql.md](./bql.md)                           |
| `GET  /json/version`     | DevTools 协议版本信息（含 `webSocketDebuggerUrl`）                   |
| `GET  /json/list`        | 当前页面 target 列表                                                 |
| `PUT  /json/new`         | 新建一个页面 target                                                  |
| `GET  /json/protocol`    | DevTools 协议描述                                                    |

注意：这些 HTTP 接口的浏览器由**服务端**驱动（CDP/puppeteer 路径），
其中 `stealthArgs()` 旗标恒生效；`?stealth=true` 对它们同样有效
（走 stealth 插件的 launch 路径）。

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}' https://<host>/chrome/content | head -c 300

curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","options":{"type":"png"}}' \
  https://<host>/chrome/screenshot -o shot.png
```

## 5. 管理接口

均需要鉴权，不占并发名额。

| 路径              | 说明                                                                 |
| :---------------- | :------------------------------------------------------------------- |
| `GET /pressure`   | 当前压力：`running` / `queued` / `maxConcurrent` / `maxQueued`，容器健康检查就用它 |
| `GET /sessions`   | 正在运行的会话列表（含 `trackingId`、`browserId`、连接数、启动参数） |
| `GET /config`     | 当前服务端配置（`concurrent`、`queued`、`timeout`、`debug` 等；**会回显 token，不要公开转发**） |
| `GET /meta`       | 版本信息：API 版本、浏览器版本、Node 版本等                          |
| `GET /metrics`    | 分时窗口的指标列表                                                   |
| `GET /metrics/total` | 服务启动以来的累计指标                                            |
| `GET /active`     | 纯探活，返回 **204** 无响应体                                        |
| `GET /kill/<id>`  | 按 `browserId` 或 `trackingId` 强制关闭会话                          |
| `GET /` (静态)    | 静态文件； Swagger UI 在 `/docs/`，调试器在 `/debugger/`（构建含调试器时） |

```bash
curl -H "Authorization: Bearer $TOKEN" https://<host>/pressure
curl -H "Authorization: Bearer $TOKEN" https://<host>/sessions
curl -H "Authorization: Bearer $TOKEN" "https://<host>/kill/<trackingId>"
```

## 6. 超时、并发与错误语义

- `TIMEOUT`（环境变量，毫秒）：单个 job 从**开始执行**起算的硬上限，
  不是空闲超时，也不会因客户端还连着而暂停。超时后 HTTP 返回 408，
  WebSocket 收到 close `1013` 后 socket 被销毁，浏览器被回收，
  半开连接同样会被清掉（最迟 `TIMEOUT` 时）。
- `?timeout=<ms>`（每请求覆盖）：不足服务端值才生效，不能放大也不能关掉；
  非法值（0、负数、非数字）直接忽略回落服务端值。见 `parseClientTimeout`。
- 并发：排队满时返回 **429**；`CONCURRENT` 个会话在跑、新请求进 `QUEUED`
  队列排队。客户端结束后必须主动断开（`browser.close()`），否则会话要等
  `TIMEOUT` 才释放名额——多个泄漏会话能把服务卡到不可用。
- **没有应用层心跳**：服务端不主动发 WS ping。经 Cloudflare 代理时，
  连接完全空闲约 100 秒会被 CF 以 1006 切断；长时间会话需客户端自己
  发无害 CDP 命令（如 `browser.version()`）保活。
- 常见错误码：400（参数/launch JSON 不合法）、401（鉴权）、404（路由不存在）、
  408（超时）、429（队列满）、500（内部错误）、502（下载接口的上游失败）、
  503（服务尚不可用，如调试器未就绪）。

## 7. 相关环境变量

| 变量                  | 默认 | 说明                                                    |
| :-------------------- | :--- | :------------------------------------------------------ |
| `TOKEN`               | 空   | 鉴权 token；为空 = 不鉴权                              |
| `TOKEN_HEADER`        | `authorization` | 自定义 token 请求头名（值是原始 token）          |
| `STRICT_TOKEN_USE`    | 关   | 开启后无 `TOKEN` 拒绝启动                              |
| `CONCURRENT`          | 10   | 最大并发会话数                                          |
| `QUEUED`（或 `QUEUE_LENGTH`） | 10 | 最大排队数                                     |
| `TIMEOUT`（或 `CONNECTION_TIMEOUT`） | 30000 | job 硬超时（毫秒），`<=0` 表示禁用（仅运维侧） |
| `HEALTH` + `MAX_MEMORY_PERCENT` / `MAX_CPU_PERCENT` | — | 开启后按资源水位拒绝新会话；不设 `HEALTH=true` 这两项不生效 |
| `DEBUG`               | 信息级 | 日志命名空间；未设时默认 `browserless*:info,browserless*:warn,browserless*:error,browserless*:fatal`，排查可临时开 trace |
| `HOST` / `PORT`       | `0.0.0.0` / `3000` | 监听地址                                                |
| `CHROME_SANDBOX`      | 关   | 是否启用 Chrome 沙箱（容器内默认关，用 `--no-sandbox`） |
| `BLESS_HEADLESS_TELLS` | 全开 | 无头特征修补分量：`ua,screen,gpu,pointer,scrollbars,audio`；`0` 关闭（原始 headless，仅作对照） |
| `AUTO_TIMEZONE` | `1` | 启动时按当前出口（WARP / 默认代理 / 直连）自动探测并设置浏览器时区；`0` 关闭 |
| `DEVICE_TIMEZONE` | 空 | 固定 IANA 时区（如 `Asia/Hong_Kong`），设置后跳过自动探测 |
| `GEO_TIMEOUT_MS` | `5000` | 自动时区查询每个 provider 的超时（1000–30000 ms） |
| `GPU_SPOOF` | `1` | 默认开启：页面执行前伪装 WebGL `UNMASKED_VENDOR/RENDERER` 与 WebGPU adapter info；`0` 关闭 |
| `GPU_PROFILE` | `random` | 启动时选择 GPU 配置；支持 `intel-uhd-620`、`intel-uhd-630`、`intel-iris-xe-tgl`、`intel-iris-xe-adl`、`amd-radeon-780m`、`amd-radeon-renoir`、`nvidia-rtx-4060-laptop` |
| `WEBRTC_LEAK_PROTECTION` | `1` | 默认给 Chrome 加两条 webrtc-ip-handling-policy，禁用非代理 UDP；`0` 关闭 |
| `WARP` | 镜像内 `1` | 启动 usque 本地 WARP 代理，浏览器默认走它；设 `0` 关闭 |
| `WARP_PORT` | `33283` | usque 本地 HTTP 代理端口 |
| `WARP_CONFIG` | `/home/blessuser/.config/usque/warp.json` | usque 配置文件（首次自动匿名注册） |
| `WARP_DEVICE_NAME` | `browserless` | 注册 WARP 设备名 |
| `WARP_IPV6` / `WARP_CONNECT_PORT` | 关 / `443` | 可选：IPv6 MASQUE 线路 / 改连接端口 |

更完整的部署配置与日志轮转见 [fork-image.md](./fork-image.md)。

## 8. 与上游的差异速记

- 只注册了 chrome 一套路由（`/chrome/*`），chromium/edge/firefox/webkit
  及 `/playwright/chromium` 等别名均 404。
- 浏览器自动化：CDP 通道 puppeteer(-core) + stealth 插件；
  Playwright 通道 patchright-core（单版本）。
- 过盾建议：无头即可用（服务端默认修补 headless 特征），`/chrome?stealth=true`
  或 `/chrome/playwright` + patchright 客户端均可；`BLESS_HEADLESS_TELLS=0` 关闭修补后
  `/chrome` 无 stealth 是 headless Linux 指纹，会被 CF fail-closed
  （挂件不渲染），不要用。
- GPU 指纹、时区和 WebRTC 防泄漏参数在 `/chrome`、`/chrome/playwright` 两条通道上都生效；
  `/chrome` 的 GPU 脚本会同步注入页面的跨域 OOPIF iframe（如 Turnstile 挂件）。
