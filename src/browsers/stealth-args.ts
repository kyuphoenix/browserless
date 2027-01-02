/**
 * 过盾相关的浏览器启动参数（CDP / Playwright 两条 launch 路径共用）。
 *
 * 现在与 cloudflare-solver 的默认启动基线对齐：
 * - 强制 ANGLE 使用 Mesa EGL（`--use-angle=gl-egl`），headed / headless 一致
 * - 使用 solver 的 `--disable-features` / `--enable-features`
 * - 不额外添加 `--enable-unsafe-swiftshader`、`--lang` / `--accept-lang`
 * - 不额外添加 `--disable-blink-features=AutomationControlled`
 *   （solver 默认不加；patchright 客户端/server 自己会追加）
 *
 * 语言交给容器 / Chrome 默认（en-US），不要再用 `--accept-lang` 把浏览器伪装成
 * 中文环境——实测本地化语言和出口/时区不一致时反而更容易失败。
 */
import { SOLVER_GL_ARGS } from '../chrome-flags.js';

const DISABLE_BLINK_FEATURES_FLAG = '--disable-blink-features';

/**
 * 把调用方传进来的 `--disable-blink-features=` 与额外条目并成一条。
 * 和 `--disable-features` 一样，这是单值开关：Chromium 只保留最后一条。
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

/** solver 默认不追加任何 AutomationControlled 规避；保留空数组给调用方合并。 */
export const STEALTH_BLINK_FEATURES: readonly string[] = [];

/** 每次 launch 都追加的 Chrome 基线参数。 */
export const stealthArgs = (): string[] => [
  '--ignore-gpu-blocklist',
  ...SOLVER_GL_ARGS,
];


/** 禁用非代理 UDP，避免通过代理时 WebRTC 泄漏真实 IP。 */
export const WEBRTC_LEAK_PROTECTION_ARGS: readonly string[] = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
];

export const withWebrtcLeakProtection = (
  args: readonly string[],
  enabled: boolean,
): string[] => {
  if (!enabled) return [...args];
  if (
    args.some(
      (arg) =>
        arg.startsWith('--webrtc-ip-handling-policy') ||
        arg.startsWith('--force-webrtc-ip-handling-policy'),
    )
  ) {
    return [...args];
  }
  return [...args, ...WEBRTC_LEAK_PROTECTION_ARGS];
};
