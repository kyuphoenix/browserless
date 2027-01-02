import net from 'net';
import tls from 'tls';

export const GEO_PROVIDERS = [
  { name: 'ipinfo', url: 'https://ipinfo.io/json' },
  { name: 'ipwho', url: 'https://ipwho.is/' },
  { name: 'ipapi', url: 'https://ipapi.co/json/' },
];

export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const timezone = value.trim();
  if (!timezone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function extractTimezoneFromGeo(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const candidates = [
    record.timezone,
    record.timezone && typeof record.timezone === 'object'
      ? (record.timezone as Record<string, unknown>).id
      : null,
    record.timeZone,
    record.tz,
  ];
  for (const candidate of candidates) {
    if (isValidTimezone(candidate)) return candidate.trim();
  }
  return null;
}

function decodeChunkedBody(body: string): string {
  let rest = body;
  const chunks: string[] = [];
  while (rest.length) {
    const lineEnd = rest.indexOf('\r\n');
    if (lineEnd < 0) throw new Error('invalid chunked response');
    const size = Number.parseInt(
      rest.slice(0, lineEnd).split(';')[0].trim(),
      16,
    );
    if (!Number.isFinite(size) || size < 0) throw new Error('invalid chunk size');
    rest = rest.slice(lineEnd + 2);
    if (size === 0) break;
    if (rest.length < size + 2) throw new Error('truncated chunked response');
    chunks.push(rest.slice(0, size));
    rest = rest.slice(size + 2);
  }
  return chunks.join('');
}

function readAll(socket: net.Socket, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onError);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer) => chunks.push(chunk);
    const onEnd = () => finish();
    const onClose = () => finish();
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

function connectTunnel(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname;
  const proxyPort = Number(proxy.port) || 80;
  return new Promise((resolve, reject) => {
    let done = false;
    const raw = net.connect({ host: proxyHost, port: proxyPort });
    const finish = (err?: Error, socket?: net.Socket) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      raw.removeListener('connect', onConnect);
      raw.removeListener('data', onData);
      raw.removeListener('error', onError);
      if (err) {
        raw.destroy();
        reject(err);
      } else if (socket) {
        resolve(socket);
      }
    };
    const onConnect = () => {
      raw.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: keep-alive\r\n\r\n`,
      );
    };
    let header = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf('\r\n\r\n');
      if (end < 0) return;
      const first = header.subarray(0, end).toString('utf8').split('\r\n')[0];
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(first || '');
      if (!match || match[1] !== '200') {
        finish(new Error(`proxy CONNECT failed: ${first || 'unknown response'}`));
        return;
      }
      raw.removeListener('data', onData);
      finish(undefined, raw);
    };
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
    raw.once('connect', onConnect);
    raw.on('data', onData);
    raw.once('error', onError);
  });
}

export async function fetchTextViaProxy(
  proxyUrl: string | null,
  url: string,
  timeoutMs = 5000,
): Promise<string> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`unsupported url protocol: ${parsed.protocol}`);
  }
  const timeout = Math.max(500, timeoutMs);
  if (!proxyUrl) {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeout),
      headers: { Accept: 'application/json', 'User-Agent': 'browserless' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  }

  const targetPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  const targetHost = parsed.hostname;
  let socket: net.Socket | undefined;
  let io: net.Socket | undefined;
  try {
    socket = await connectTunnel(proxyUrl, targetHost, targetPort, timeout);
    if (parsed.protocol === 'https:') {
      io = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const tlsSocket = tls.connect({
          socket: socket!,
          servername: net.isIP(targetHost) ? undefined : targetHost,
          rejectUnauthorized: true,
        });
        let done = false;
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (err) {
            tlsSocket.destroy();
            reject(err);
          } else {
            resolve(tlsSocket);
          }
        };
        tlsSocket.once('secureConnect', () => finish());
        tlsSocket.once('error', (err) => finish(err));
        const timer = setTimeout(() => finish(new Error('tls handshake timeout')), timeout);
      });
    } else {
      io = socket;
    }
    io.setTimeout?.(timeout);
    io.write(
      `GET ${parsed.pathname || '/'}${parsed.search || ''} HTTP/1.1\r\n` +
        `Host: ${parsed.host}\r\nAccept: application/json\r\nUser-Agent: browserless\r\nConnection: close\r\n\r\n`,
    );
    const buf = await readAll(io, timeout);
    const text = buf.toString('utf8');
    const idx = text.indexOf('\r\n\r\n');
    if (idx < 0) throw new Error('invalid HTTP response');
    const head = text.slice(0, idx);
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head);
    if (!match || Number(match[1]) < 200 || Number(match[1]) >= 300) {
      throw new Error(`HTTP ${match ? match[1] : '?'}`);
    }
    const body = text.slice(idx + 4);
    return /transfer-encoding:\s*chunked/i.test(head) ? decodeChunkedBody(body) : body;
  } finally {
    try {
      io?.destroy();
    } catch {}
    if (io !== socket) {
      try {
        socket?.destroy();
      } catch {}
    }
  }
}

export interface TimezoneDetection {
  timezone: string;
  provider: string;
  exitIp: string | null;
}

export async function detectTimezone({
  proxy = null,
  timeoutMs = 5000,
  fetchText = fetchTextViaProxy,
  logger = null,
}: {
  proxy?: string | null;
  timeoutMs?: number;
  fetchText?: (proxy: string | null, url: string, timeoutMs: number) => Promise<string>;
  logger?: { debug?: (...args: unknown[]) => void } | null;
} = {}): Promise<TimezoneDetection | null> {
  const timeout = Math.max(500, Number(timeoutMs) || 5000);
  for (const provider of GEO_PROVIDERS) {
    try {
      const text = await fetchText(proxy, provider.url, timeout);
      const data = JSON.parse(text) as Record<string, unknown>;
      const timezone = extractTimezoneFromGeo(data);
      if (timezone) {
        return {
          timezone,
          provider: provider.name,
          exitIp: (data.ip as string) || (data.query as string) || null,
        };
      }
      logger?.debug?.(`[Timezone] ${provider.name} 返回结果中没有有效时区`);
    } catch (err) {
      logger?.debug?.(
        `[Timezone] ${provider.name} 查询失败：${err && (err as Error).message ? (err as Error).message : err}`,
      );
    }
  }
  return null;
}

const timezoneCache = new Map<string, Promise<TimezoneDetection | null>>();

export function detectDefaultTimezoneCached(options: {
  proxy?: string | null;
  timeoutMs?: number;
  logger?: { debug?: (...args: unknown[]) => void } | null;
} = {}): Promise<TimezoneDetection | null> {
  const key = options.proxy || 'direct';
  let pending = timezoneCache.get(key);
  if (!pending) {
    pending = detectTimezone(options);
    timezoneCache.set(key, pending);
  }
  return pending;
}
