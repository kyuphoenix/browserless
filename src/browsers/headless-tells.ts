/**
 * headless 可检测特征修补（CDP / Playwright 两条 launch 路径共用）。
 *
 * 移植自 cloudflare-solver 的 headless 模式（见该仓库 docs/turnstile-investigation.md §26）：
 * 裸 headless 的 UA 带 `HeadlessChrome`、屏幕 800x600、`--hide-scrollbars`、
 * `--mute-audio`、`(pointer: none)/(hover: none)`，Turnstile 会直接 fail-closed
 * （不给挑战适配器，挂件 iframe 不渲染）。修补必须落在**进程级启动参数**上：
 * CDP 的 `Network.setUserAgentOverride` 只改得到当前页面会话，到不了跨域的
 * OOPIF iframe（Turnstile 的检测代码就跑在那里）。
 *
 * 本模块只负责计算要加的启动参数 / 要忽略的默认参数；UA 需要启动一次
 * 临时 headless Chrome 从 `/json/version` 读出来（Chrome 自己才知道完整 UA），
 * 结果按可执行文件路径缓存。
 */
import { mkdtemp, rm } from 'fs/promises';
import getPort from 'get-port';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

/**
 * 修补分量开关，环境变量 `BLESS_HEADLESS_TELLS`：
 * - 不设 / 空 / `1` / `all` / `true`：**全开**（默认；headless 修补后才与 headed 等价）
 * - `0` / `off` / `false`：全关（原始 headless，留作对照）
 * - 逗号列表（`ua,screen,gpu,pointer,scrollbars,audio`）：只开其中几项
 */
export interface HeadlessTells {
  audio: boolean;
  gpu: boolean;
  pointer: boolean;
  screen: boolean;
  scrollbars: boolean;
  ua: boolean;
}

const TELLS_OFF: HeadlessTells = {
  audio: false,
  gpu: false,
  pointer: false,
  screen: false,
  scrollbars: false,
  ua: false,
};

const TELLS_ALL: HeadlessTells = {
  audio: true,
  gpu: true,
  pointer: true,
  screen: true,
  scrollbars: true,
  ua: true,
};

export const parseHeadlessTells = (
  raw: string | undefined,
): HeadlessTells => {
  const value = (raw ?? '').trim().toLowerCase();
  if (
    value === '' ||
    ['1', 'all', 'true', 'on', 'yes'].includes(value)
  ) {
    return TELLS_ALL;
  }
  if (['0', 'off', 'false', 'no'].includes(value)) {
    return TELLS_OFF;
  }
  const tells = { ...TELLS_OFF };
  for (const item of value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    switch (item) {
      case 'audio':
      case 'mute':
        tells.audio = true;
        break;
      case 'gpu':
      case 'gl':
      case 'webgl':
        tells.gpu = true;
        break;
      case 'pointer':
        tells.pointer = true;
        break;
      case 'screen':
        tells.screen = true;
        break;
      case 'scrollbar':
      case 'scrollbars':
        tells.scrollbars = true;
        break;
      case 'ua':
        tells.ua = true;
        break;
      default:
        break;
    }
  }
  return tells;
};

export const headlessTells = (): HeadlessTells =>
  parseHeadlessTells(process.env.BLESS_HEADLESS_TELLS);

/**
 * headless Chrome 默认 WebGL 走 SwiftShader（`ANGLE (Google, Vulkan ...
 * SwiftShader Device ...)`）。同一个镜像里有头模式走 Mesa/llvmpipe，
 * 两者渲染器字符串不同，是比 UA 更显眼的自动化信号。强制 ANGLE 用系统 GL
 * （镜像里 `LIBGL_ALWAYS_SOFTWARE=1` + `GALLIUM_DRIVER=llvmpipe`）后，
 * headless 与 headed 的 WebGL 指纹一致。
 */
export const HEADLESS_GL_ARGS: readonly string[] = [
  '--use-gl=angle',
  '--use-angle=gl',
];

/**
 * 是否已经由调用方指定了 GL/ANGLE 后端（调用方的选择优先，不覆盖）。
 */
export const hasExplicitGlArgs = (args: readonly string[]): boolean =>
  args.some(
    (arg) => arg.startsWith('--use-gl=') || arg.startsWith('--use-angle='),
  );

/**
 * headless 默认对外报 `(pointer: coarse)` / `(hover: none)`，和真实桌面不符。
 * Blink 枚举：PointerType none=1 coarse=2 fine=4；HoverType none=1 hover=2。
 */
export const POINTER_BLINK_SETTINGS: readonly string[] = [
  'primaryPointerType=4',
  'primaryHoverType=2',
  'availablePointerTypes=4',
  'availableHoverTypes=2',
];

const BLINK_SETTINGS_FLAG = '--blink-settings';

/**
 * `--blink-settings` 是单值开关（命令行多次出现只有最后一条生效），
 * 把调用方/默认参数里的键值与我们的合并成一条，我们的键覆盖同名键。
 */
export const withMergedBlinkSettings = (
  args: readonly string[],
  extra: readonly string[],
): string[] => {
  const merged = new Map<string, string>();
  const rest: string[] = [];
  const addPairs = (pairs: readonly string[]) => {
    for (const pair of pairs) {
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      merged.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  for (const arg of args) {
    if (!arg.startsWith(`${BLINK_SETTINGS_FLAG}=`)) {
      rest.push(arg);
      continue;
    }
    addPairs(arg.slice(BLINK_SETTINGS_FLAG.length + 1).split(','));
  }
  addPairs(extra);
  if (merged.size === 0) return rest;
  return [
    ...rest,
    `${BLINK_SETTINGS_FLAG}=${[...merged.entries()]
      .map(([key, value]) => `${key}=${value}`)
      .join(',')}`,
  ];
};

const UA_PROBE_TIMEOUT_MS = 15000;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const headlessUserAgentCache = new Map<string, Promise<string | null>>();

/**
 * 读出无头 Chrome 自己的 UA，并把产品名里的 `HeadlessChrome` 换成 `Chrome`。
 *
 * 需要先起一个临时 Chrome 才能拿到完整 UA（版本号、平台字段因二进制而异）。
 * 结果按可执行文件路径缓存；探测失败返回 null（调用方回落到不修补 UA）。
 */
export const headlessUserAgent = (
  executablePath: string,
): Promise<string | null> => {
  let pending = headlessUserAgentCache.get(executablePath);
  if (!pending) {
    pending = probeHeadlessUserAgent(executablePath).then((ua) => {
      // 失败不缓存，下一次 launch 还可以重试；成功才按二进制路径缓存。
      if (!ua) headlessUserAgentCache.delete(executablePath);
      return ua;
    });
    headlessUserAgentCache.set(executablePath, pending);
  }
  return pending;
};

const probeHeadlessUserAgent = async (
  executablePath: string,
): Promise<string | null> => {
  const port = await getPort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'bless-ua-'));
  const child = spawn(
    executablePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--no-first-run',
      '--disable-extensions',
      '--disable-component-update',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${dataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  child.on('error', () => undefined);
  try {
    const deadline = Date.now() + UA_PROBE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.pid === undefined || child.exitCode !== null) return null;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          const payload = (await response.json()) as {
            'User-Agent'?: string;
          };
          const ua = payload['User-Agent'];
          if (typeof ua === 'string' && ua) {
            return ua.replace('HeadlessChrome', 'Chrome');
          }
          return null;
        }
      } catch {
        // Chrome 还没开始监听，再等一会
      }
      await sleep(100);
    }
    return null;
  } finally {
    child.kill('SIGKILL');
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
};

/**
 * Puppeteer 的 headless 判定：`headless` 显式为 true / `'shell'`，或 args 带
 * `--headless*`；省略时默认 headless（devtools / ignoreDefaultArgs=true 除外）。
 */
export const isHeadlessPuppeteerLaunch = (options: {
  args?: string[];
  devtools?: boolean;
  headless?: boolean | 'shell';
  ignoreDefaultArgs?: boolean | string[];
}): boolean => {
  if ((options.args ?? []).some((arg) => arg.startsWith('--headless'))) {
    return true;
  }
  if (options.headless === 'shell' || options.headless === true) {
    return true;
  }
  if (options.headless === false) {
    return false;
  }
  return !options.devtools && options.ignoreDefaultArgs !== true;
};

/**
 * Playwright 的 headless 判定：`makeLaunchOptions` 会把省略的 headless 补成
 * `--headless=new` 放进 args，所以只看 `opts.headless === true` 或 args 里的
 * `--headless*` 即可。
 */
export const isHeadlessPlaywrightLaunch = (options: {
  args?: string[];
  headless?: boolean;
}): boolean =>
  options.headless === true ||
  (options.args ?? []).some((arg) => arg.startsWith('--headless'));

/**
 * 合并 `ignoreDefaultArgs`：调用方传 `true`（忽略全部默认参数）时不改写；
 * 数组则并上 `extra`；未设时如果 `extra` 非空就变成数组。
 */
export const mergeIgnoreDefaultArgs = (
  current: boolean | string[] | undefined,
  extra: readonly string[],
): boolean | string[] | undefined => {
  if (current === true || extra.length === 0) return current;
  const merged = [
    ...new Set([...(Array.isArray(current) ? current : []), ...extra]),
  ];
  return merged.length ? merged : undefined;
};
