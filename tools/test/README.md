# tools/test — 过盾验收脚本

用来验收本 fork 镜像「能不能真的过 Cloudflare」：不是看页面标题变了，而是看
`cf_clearance` 拿到之后 **CF 是否认**。

三个文件：

| 文件 | 作用 |
| :--- | :--- |
| `lib.mjs` | 连远端 browserless、点挂件、反查 cookie、重放校验 |
| `solve.mjs` | 单次过盾，打印逐步日志（排障用） |
| `suite.mjs` | N 次 × M 站的成功率统计 + 真伪校验 |
| `warp-e2e.mjs` | 验证镜像默认 WARP 出口 + solver 对齐 Chrome 基线的 Turnstile 桩页冒烟 |
| `warp-real.mjs` | 验证真实 srnky 页面（`#captchaShortlink`）经默认 WARP 出口取得 Turnstile token |

脚本用的是仓库里的 `patchright-core`，不需要额外装依赖：

```bash
npm ci          # 如果还没装
node tools/test/solve.mjs https://ts-a.kyuhou.org/
```

## 环境变量

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `BL_BASE` | `ws://127.0.0.1:3000` | browserless 地址，远端用 `wss://域名` |
| `BL_TOKEN` | 空 | 走 `Authorization: Bearer`，不放 query |
| `HEADLESS` | `0` | `1` = 无头（服务端已修补 headless 特征，同样可过盾）；默认有头 |
| `ATTEMPTS` | `3` | `suite.mjs` 每站跑几次 |

## 用法

远端（有头镜像，token 认证）：

```bash
BL_BASE=wss://browserless-headed.example.org BL_TOKEN=xxx \
  node tools/test/solve.mjs https://ts-a.kyuhou.org/ https://ts-b.kyuhou.org/

ATTEMPTS=3 BL_BASE=wss://browserless-headed.example.org BL_TOKEN=xxx \
  node tools/test/suite.mjs https://ts-a.kyuhou.org/ https://ts-b.kyuhou.org/
```

本机容器：

```bash
docker run --rm -p 3000:3000 ghcr.io/kyuphoenix/browserless:gl
BL_TOKEN=$(docker logs ... ) node tools/test/solve.mjs https://ts-a.kyuhou.org/
```

退出码：全过 `0`，有失败 `1`（可以直接挂 CI / 定时巡检）。

## 两个校验各自证明什么

`cf_clearance` 存在不等于过盾 —— 挑战页自己也会给你一个空值或无效值。
所以脚本做两步：

**① `/api/clearance-check` 反查**（需要被测站点提供这个端点，见
[test-sites](https://github.com/kyuphoenix/cloudflare-solver/tree/main/test-sites)）：
Worker 拿着这个 cookie 去请求一个**外部** CF 保护地址，报告 CF 放不放行。

```json
{ "ok": true, "probed_url": "https://nowsecure.nl/", "status": 200, "cf_mitigated": null }
```

`cf_mitigated: null` 就是 CF 没拦。`target` 必填且不能是本域（Worker 自请求会 1042）。

**② 重放**：新 context 只塞这一个 cookie + 同 UA、同出口 IP，直接进站。
612 ms 打开、无挑战 ⇒ cookie 真有效；如果又回到「请稍候…」，说明 cookie 是假的。

## 实测（`ghcr.io/kyuphoenix/browserless:gl`，有头，Mesa/llvmpipe）

| 站点 | # | 耗时 | 点击次数 | clearance | 反查 | 重放 |
| :--- | :-: | ---: | ---: | ---: | :--- | :--- |
| ts-a | 1 | 41.3 s | 2 | 1315 | `ok=true 200` | pass |
| ts-a | 2 | 25.8 s | 2 | 1224 | `ok=true 200` | pass |
| ts-a | 3 | 24.5 s | 2 | 1218 | `ok=true 200` | pass |
| ts-b | 1 | 16.6 s | 1 | 1218 | `ok=true 200` | pass |
| ts-b | 2 | 20.3 s | 2 | 1218 | `ok=true 200` | pass |
| ts-b | 3 | 14.1 s | 1 | 1218 | `ok=true 200` | pass |

耗时几乎全花在 CF 的重画节奏上（两次点击之间 10–20 s），不是操作慢。

## 实现上两个坑

**1. 挂件 iframe 必须持续轮询，不能只抓一次。**
页面从「Just a moment」切到「请稍候…」时整页重渲染，之前抓到的 frame 句柄全部失效。
只在开头抓一次，拿到的 `frames()` 是空的，于是一次都点不到，然后一直等到超时。
`lib.mjs` 每 2 s 重新枚举 `page.frames()`，取最后一个（最新）的那个。

**2. 点 iframe 里的复选框要用坐标，不能用 `locator.click()`。**
挂件在跨域 iframe 里，元素的可点区域拿不稳；改成取 `frame.locator('body').boundingBox()`，
点「左侧 24px、垂直居中」，并用 `mouse.move` 分段移动 + 按下停留 45–60 ms。
CF 经常会重画一次要求再点，所以点击次数是 1–2 次，脚本允许最多 5 次。

**交互式挂件（`.../turnstile/.../normal`）本来就必须点**，patchright 的隐身补丁解决的是
「被判定成机器人」，替代不了这一步交互。
