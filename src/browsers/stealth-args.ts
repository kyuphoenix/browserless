/**
 * 过盾相关的浏览器启动参数（CDP / Playwright 两条 launch 路径共用）。
 *
 * 为什么要有这个文件：fork 之前只在 `browsers.cdp.ts` 里加了
 * `--disable-blink-features=AutomationControlled` 和 `--lang=zh-CN`，
 * 走 `/playwright/*` 路由的会话（playwright launch 路径）一条都拿不到。
 *
 * 注意两条路径并不完全等价：
 * - `stealthArgs()` 两条路径都会加（仅 Chromium 系；Firefox/WebKit 不加）；
 * - 更关键的 UA 伪装（Linux x86_64 → Windows NT 10.0）和 JS 规避来自
 *   `browsers.cdp.ts` 挂载的 `@zorilla/puppeteer-extra-plugin-stealth`
 *   的 `user-agent-override` evasion（`maskLinux` 默认 true），不在启动参数里；
 * - `/chrome/playwright` 不挂这个插件，`?stealth=true` 会被忽略（launch 时告警）。
 */

/**
 * 浏览器语言，同时决定 `navigator.language(s)`、`Accept-Language` 和
 * `navigator.userAgentData` 的语言取值。默认 zh-CN，可用环境变量覆盖。
 *
 * 注意：它必须和镜像的 TZ（docker/base/Dockerfile 的 ARG TZ）对得上，
 * 否则 `Intl.DateTimeFormat().resolvedOptions().timeZone` 会和语言互相矛盾。
 */
export const browserLanguage = (): string =>
  process.env.BLESS_BROWSER_LANG?.trim() || 'zh-CN';

/**
 * `--accept-lang` 的取值：`zh-CN` → `zh-CN,zh`。
 *
 * 不要写 q 值（`zh-CN,zh;q=0.9`）：q 会原样留在
 * `navigator.languages`（`["zh-CN", "zh;q=0.9"]`），而真实 Chrome 报的是
 * `["zh-CN", "zh"]`。不写 q 时 Chrome 自己会发出
 * `Accept-Language: zh-CN,zh;q=0.9`，两头都对。
 */
export const acceptLanguage = (lang: string = browserLanguage()): string => {
  const base = lang.split('-')[0];
  return base && base !== lang ? `${lang},${base}` : lang;
};

const DISABLE_BLINK_FEATURES_FLAG = '--disable-blink-features';

/**
 * 把调用方传进来的 `--disable-blink-features=` 与 browserless 自己的条目并成
 * 一条。和 `--disable-features` 一样，这是**单值**开关：命令行上出现多次时
 * Chromium 只保留最后一个，直接 push 会把用户/Playwright 传的条目整条顶掉。
 */
export const withMergedBlinkFeatures = (
  args: readonly string[],
  extra: readonly string[],
): string[] => {
  const merged = new Set<string>(extra);
  const rest: string[] = [];
  for (const arg of args) {
    if (arg.startsWith(`${DISABLE_BLINK_FEATURES_FLAG}=`)) {
      arg
        .slice(arg.indexOf('=') + 1)
        .split(',')
        .map((feature) => feature.trim())
        .filter(Boolean)
        .forEach((feature) => merged.add(feature));
    } else {
      rest.push(arg);
    }
  }
  return merged.size
    ? [...rest, `${DISABLE_BLINK_FEATURES_FLAG}=${[...merged].join(',')}`]
    : rest;
};

/**
 * 每次 launch 都追加的过盾参数。
 *
 * 逐条理由（都能在本仓库 docs/fork-image.md 里找到实测记录）：
 *
 * - `--disable-blink-features=AutomationControlled`
 *   puppeteer 默认给的是 `--enable-automation`，它让 `navigator.webdriver === true`。
 *   这个开关是浏览器**原生**行为（不是 JS 补丁），`Function.prototype.toString`
 *   完整性探针查不出来，比注入脚本干净。
 *
 * - `--ignore-gpu-blocklist`
 *   Xvfb + Mesa 时 WebGL 会被 Chromium 判定成软件渲染然后整条 blocklist 掉：
 *   `ContextResult::kFatalFailure: WebGL1 blocklisted`，于是
 *   `canvas.getContext('webgl')` 返回 **null**。真实用户机器上 WebGL 为 null
 *   是极罕见状态，比任何一个 renderer 字符串都显眼。加上这条之后 renderer
 *   变成 `ANGLE (Mesa, llvmpipe (LLVM ...), OpenGL 4.5)`。
 *
 * - `--enable-unsafe-swiftshader`
 *   兜底：镜像里没有 Mesa（或者 DRI/EGL 起不来）时，Chrome 137+ 会拒绝
 *   软件 WebGL，结果同样是 null。这个开关让它在 SwiftShader 上也能出上下文，
 *   至少有 WebGL，而不是「声称支持 WebGL 的 Chrome 却拿不到上下文」。
 *
 * - `--lang=<browserLanguage()>` + `--accept-lang=<acceptLanguage()>`
 *   容器默认 `LANG=C.UTF-8`，不指定时 Chrome 会报 `en-US` + 只有 `en`，
 *   和 `Accept-Language: en-US,en` 一起构成「非中文环境」的画像。
 *   实测（CfT 158 + Xvfb）：
 *     --lang=zh-CN                                → navigator.language 仍是 en-US
 *     --lang=zh-CN --accept-lang=zh-CN,zh          → zh-CN / ['zh-CN','zh']
 *   只靠 `--lang` 号是**不够**的，`navigator.language` 跟的是 accept-lang。
 */
export const stealthArgs = (): string[] => [
  '--ignore-gpu-blocklist',
  '--enable-unsafe-swiftshader',
  `--lang=${browserLanguage()}`,
  `--accept-lang=${acceptLanguage()}`,
];

/** 需要并进 `--disable-blink-features` 的条目。 */
export const STEALTH_BLINK_FEATURES: readonly string[] = [
  'AutomationControlled',
];
