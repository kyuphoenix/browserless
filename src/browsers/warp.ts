/**
 * 默认 WARP 出口：镜像里的 `scripts/start.sh` 会启动 usque 本地 HTTP 代理，
 * 浏览器会话在调用方没有显式指定代理时自动走它。
 *
 * 环境变量：
 * - `WARP` / `WARP_EXIT`：1/true/yes/on 启用；镜像默认 `WARP=1`，设 0 关闭
 * - `WARP_PORT`：usque `l4-http-proxy` 本地监听端口，默认 33283
 *
 * 调用方显式传 `--proxy-server=...` 或 launch 的 `proxy` 时保持原样，不覆盖。
 */
export const DEFAULT_WARP_PORT = '33283';

const truthy = (value: string | undefined): boolean =>
  ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());

export const warpEnabled = (): boolean => {
  const value = process.env.WARP ?? process.env.WARP_EXIT;
  return truthy(value);
};

export const warpProxyServer = (): string => {
  const port = process.env.WARP_PORT?.trim() || DEFAULT_WARP_PORT;
  return `http://127.0.0.1:${port}`;
};

export const withDefaultWarpProxy = (
  args: readonly string[],
  options: { proxy?: unknown } = {},
): string[] => {
  const next = [...args];
  if (!warpEnabled() || options.proxy) return next;
  if (next.some((arg) => arg.startsWith('--proxy-server'))) return next;
  return [...next, `--proxy-server=${warpProxyServer()}`];
};
