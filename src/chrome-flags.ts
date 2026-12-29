/**
 * Chrome 启动基线：与 cloudflare-solver 的默认（极简）启动参数保持一致。
 *
 * 这些值来自 cloudflare-solver `src/browser.rs` 的 clean_profile 分支：
 * - 不关闭 GPU / 站点隔离，不额外加 `--disable-blink-features=AutomationControlled`
 * - 显式固定 window-size / screen-info / pointer blink-settings
 * - 强制 ANGLE 使用 Mesa EGL（llvmpipe）后端
 *
 * 任何一项变化都会改变 Chrome 的指纹；修改前先在 solver 侧做对照测试。
 */
export const SOLVER_DISABLED_FEATURES = [
  'Translate',
  'BackForwardCache',
  'AcceptCHFrame',
  'MediaRouter',
  'OptimizationHints',
  'RenderDocument',
  'PartitionAllocSchedulerLoopQuarantineTaskControlledPurge',
  'ProcessPerSiteUpToMainFrameThreshold',
  'IsolateSandboxedIframes',
  'IsolateOrigins',
  'site-per-process',
] as const;

export const SOLVER_ENABLED_FEATURES = [
  'PdfOopif',
  'NetworkService',
  'NetworkServiceInProcess',
  'WebRtcHideLocalIpsWithMdns',
] as const;

export const SOLVER_GL_ARGS = [
  '--use-gl=angle',
  '--use-angle=gl-egl',
] as const;

export const SOLVER_WINDOW_SIZE = '1380,1000';

export const SOLVER_DISABLED_FEATURES_FLAG = `--disable-features=${SOLVER_DISABLED_FEATURES.join(',')}`;
export const SOLVER_ENABLED_FEATURES_FLAG = `--enable-features=${SOLVER_ENABLED_FEATURES.join(',')}`;

/** 调用方没指定窗口尺寸时补上 solver 的固定窗口，避免 Chrome 跟显示服务器漂移。 */
export const withDefaultWindowSize = (args: readonly string[]): string[] => {
  if (args.some((arg) => arg.startsWith('--window-size='))) {
    return [...args];
  }
  return [...args, `--window-size=${SOLVER_WINDOW_SIZE}`];
};
