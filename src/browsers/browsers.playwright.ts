import {
  BrowserLauncherOptions,
  BrowserServerOptions,
  Config,
  Logger,
  Request,
  ServerError,
  chromeExecutablePath,
  edgeExecutablePath,
  findBlockedNavigationInMessage,
  findBlockedUrlInMessage,
  markSocketAsProxied,
  wsFrameToString,
} from '@browserless.io/browserless';
import {
  HEADLESS_GL_ARGS,
  POINTER_BLINK_SETTINGS,
  hasExplicitGlArgs,
  headlessTells,
  headlessUserAgent,
  isHeadlessPlaywrightLaunch,
  mergeIgnoreDefaultArgs,
  withMergedBlinkSettings,
} from './headless-tells.js';
import { WebSocket, WebSocketServer } from 'ws';
import playwright, { Page } from 'patchright-core';
import {
  stealthArgs,
  withMergedBlinkFeatures,
  withWebrtcLeakProtection,
} from './stealth-args.js';
import { Duplex } from 'stream';
import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import { browserlessChromiumDisabledFeatures } from '../config.js';
import {
  SOLVER_ENABLED_FEATURES_FLAG,
  withDefaultWindowSize,
} from '../chrome-flags.js';
import { makeDefaultScreenInfoArg } from '../utils.js';
import { withDefaultWarpProxy } from './warp.js';
import { buildGpuSpoofScript } from './gpu-spoof.js';
import path from 'path';

import { applySandboxPolicy } from './sandbox.js';

enum PlaywrightBrowserTypes {
  chromium = 'chromium',
  firefox = 'firefox',
  webkit = 'webkit',
}

const DISABLE_FEATURES_FLAG = '--disable-features';

/**
 * Extract every comma-joined value across all `--disable-features=` tokens in
 * `args` (e.g. `['--disable-features=A,B', '--disable-features=C']` -> `['A','B','C']`).
 */
export const parseDisableFeatures = (args: readonly string[]): string[] =>
  args
    .filter((arg) => arg.startsWith(`${DISABLE_FEATURES_FLAG}=`))
    .flatMap((arg) => arg.slice(arg.indexOf('=') + 1).split(','))
    .map((feature) => feature.trim())
    .filter(Boolean);

/**
 * Collapse every `--disable-features` token in `args` into a single trailing
 * flag holding the union of the launched Playwright version's disabled features
 * (resolved via `Config#getChromiumDisabledFeatures`), browserless's additions,
 * and any caller-supplied features.
 *
 * `--disable-features` is single-valued on Chromium's command line: when it
 * appears more than once Chrome keeps ONLY the last occurrence (values are not
 * unioned). Playwright emits its own list first and appends caller args after
 * it, so this merged flag — appended last — is the one Chromium keeps, and must
 * therefore carry Playwright's list or those features are silently re-enabled
 * (e.g. RenderDocument). See https://github.com/browserless/browserless/issues/5450
 */
export const withMergedChromiumDisableFeatures = (
  args: readonly string[],
  playwrightDisabledFeatures: readonly string[],
  browserlessDisabledFeatures: readonly string[] = browserlessChromiumDisabledFeatures,
): string[] => {
  const merged = [
    ...new Set([
      ...playwrightDisabledFeatures,
      ...browserlessDisabledFeatures,
      ...parseDisableFeatures(args),
    ]),
  ];
  return [
    ...args.filter((arg) => !arg.startsWith(`${DISABLE_FEATURES_FLAG}=`)),
    `${DISABLE_FEATURES_FLAG}=${merged.join(',')}`,
  ];
};

class BasePlaywright extends EventEmitter {
  protected config: Config;
  protected userDataDir: string | null;
  protected running = false;
  protected logger: Logger;
  protected socket: Duplex | null = null;
  protected browser: playwright.BrowserServer | null = null;
  protected browserWSEndpoint: string | null = null;
  protected playwrightBrowserType: PlaywrightBrowserTypes =
    PlaywrightBrowserTypes.chromium;
  protected executablePath = () =>
    playwright[this.playwrightBrowserType].executablePath();
  protected async resolveExecutablePath(pwVersion: string): Promise<string> {
    return this.config.resolveExecutablePath(
      this.playwrightBrowserType,
      pwVersion,
    );
  }
  protected keepUntilMS = 0;

  // One shared WebSocketServer for upgrade handling. `noServer: true` means
  // it never owns an HTTP server — it only does the upgrade dance when we
  // call `handleUpgrade` from `proxyWebSocket`.
  private static wsServer = new WebSocketServer({ noServer: true });

  constructor({
    config,
    userDataDir,
    logger,
  }: {
    config: Config;
    logger: Logger;
    userDataDir: BasePlaywright['userDataDir'];
  }) {
    super();

    this.userDataDir = userDataDir;
    this.config = config;
    this.logger = logger;

    this.logger.debug(`Starting new ${this.constructor.name} instance`);
  }

  protected cleanListeners() {
    this.removeAllListeners();
  }

  protected makeLaunchOptions(opts: BrowserServerOptions, pwVersion?: string) {
    // Strip headless=old as it'll cause issues with newer Chromium
    const args = (opts.args ?? []).filter((a) => !a.includes('--headless=old'));
    const hasExplicitHeadlessArg = args.some((a) =>
      a.startsWith('--headless'),
    );
    if (!hasExplicitHeadlessArg && opts.headless !== false) {
      // Match solver's `--headless=new`; Playwright alone would emit
      // `--headless` for launchServer when headless is true.
      args.push('--headless=new');
    }
    const screenInfo = makeDefaultScreenInfoArg({ ...opts, args });
    const isChromium =
      this.playwrightBrowserType === PlaywrightBrowserTypes.chromium;
    const headless = isHeadlessPlaywrightLaunch({
      args,
      headless: opts.headless,
    });
    const tells = headlessTells();
    const ignoreDefaultArgs = mergeIgnoreDefaultArgs(opts.ignoreDefaultArgs, [
      ...(isChromium && headless && tells.scrollbars
        ? ['--hide-scrollbars']
        : []),
      ...(isChromium && headless && tells.audio ? ['--mute-audio'] : []),
      // Playwright/patchright adds this by default; solver's clean_profile does
      // not. It changes Chrome's GL fallback list and was observed on the
      // browserless launch command line even after stealthArgs() stopped adding it.
      ...(isChromium ? ['--enable-unsafe-swiftshader'] : []),
    ]);
    const solverStealthArgs = isChromium ? stealthArgs() : [];
    const headlessGlArgs =
      isChromium &&
      headless &&
      tells.gpu &&
      !hasExplicitGlArgs([...args, ...solverStealthArgs])
        ? HEADLESS_GL_ARGS
        : [];

    let baseArgs = withMergedBlinkFeatures(
      [
        // Merge browserless's required toggles into a single --disable-features
        // flag. Chromium keeps only the LAST --disable-features on the command
        // line, so a standalone flag would clobber the list the launched
        // Playwright version passes, re-enabling features it disables (e.g.
        // RenderDocument). The list is version-specific, resolved via Config.
        // See https://github.com/browserless/browserless/issues/5450
        ...withMergedChromiumDisableFeatures(
          args,
          this.config.getChromiumDisabledFeatures(pwVersion),
          this.config.getBrowserlessChromiumDisabledFeatures(),
        ),
        ...(isChromium ? [SOLVER_ENABLED_FEATURES_FLAG] : []),
        // 过盾参数：与 solver 一致的 GL / 指针 / headless 修补。
        ...solverStealthArgs,
        // Playwright adds --no-sandbox itself when chromiumSandbox is off; keep
        // solver's --no-zygote companion only when the caller did not request
        // sandboxing explicitly.
        ...(isChromium &&
        !this.config.getChromeSandbox() &&
        opts.chromiumSandbox !== true
          ? ['--no-zygote']
          : []),
        ...(isChromium ? ['--disable-extensions'] : []),
        ...(screenInfo ? [screenInfo] : []),
        ...headlessGlArgs,
        this.userDataDir ? `--user-data-dir=${this.userDataDir}` : '',
      ].filter((arg): arg is string => !!arg),
      [],
    );
    baseArgs = withWebrtcLeakProtection(
      baseArgs,
      isChromium && this.config.getWebrtcLeakProtection(),
    );
    baseArgs = withDefaultWindowSize(baseArgs);
    baseArgs = withDefaultWarpProxy(baseArgs, { proxy: opts.proxy });

    return {
      ...opts,
      // 把 `--disable-blink-features` 也并成一条：它和 `--disable-features` 一样是
      // 单值开关，Playwright 客户端默认会自己发一条
      // `--disable-blink-features=AutomationControlled`，直接 push 我们自己那条会让
      // 先出现的那条整条失效。合并后两条的值都在。
      //
      // 与 solver 对齐：本 fork 不再由服务端补
      // `--disable-blink-features=AutomationControlled`；patchright 客户端仍可能
      // 自己追加，那是客户端行为，服务端不额外制造重复开关。
      args:
        isChromium && headless && tells.pointer
          ? withMergedBlinkSettings(baseArgs, POINTER_BLINK_SETTINGS)
          : baseArgs,
      // Playwright 在 headless 时默认会加 --hide-scrollbars / --mute-audio，
      // 修补 headless 特征时用 ignoreDefaultArgs 把它们从默认参数里剔掉。
      ...(ignoreDefaultArgs !== undefined ? { ignoreDefaultArgs } : {}),
      executablePath: this.executablePath(),
    };
  }

  public keepUntil() {
    return this.keepUntilMS;
  }

  public setKeepUntil(timeout: number) {
    this.keepUntilMS = timeout;
    return this.keepUntilMS;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getConfig(): Config {
    return this.config;
  }

  public async close(): Promise<void> {
    if (this.browser) {
      this.logger.debug(
        `Closing ${this.constructor.name} process and all listeners`,
      );
      this.socket?.destroy();
      this.emit('close');
      this.cleanListeners();
      const browser = this.browser;
      this.running = false;
      this.browser = null;
      this.browserWSEndpoint = null;
      await browser.close().catch(() => undefined);
    }
  }

  public async pages(): Promise<[]> {
    return [];
  }

  public process() {
    return this.browser?.process() || null;
  }

  public getPageId(): string {
    throw new ServerError(
      `#getPageId is not yet supported with ${this.constructor.name}.`,
    );
  }

  public makeLiveURL(): void {
    throw new ServerError(
      `Live URLs are not yet supported with ${this.constructor.name}. In the future this will be at "${this.config.getExternalAddress()}"`,
    );
  }

  public async newPage(): Promise<Page> {
    if (!this.browser || !this.browserWSEndpoint) {
      throw new ServerError(
        `${this.constructor.name} hasn't been launched yet!`,
      );
    }
    const browser = await playwright[this.playwrightBrowserType].connect(
      this.browserWSEndpoint,
    );
    return await browser.newPage();
  }

  public async launch(
    launcherOpts: BrowserLauncherOptions,
  ): Promise<playwright.BrowserServer> {
    const { options, pwVersion, stealth } = launcherOpts;
    if (stealth) {
      this.logger.warn(
        'The stealth launch option is not supported on the Playwright route ' +
          `(${this.constructor.name}): only the shared stealthArgs() Chromium ` +
          'flags apply (no UA/JS evasion plugin). Use the /chrome route with ' +
          '?stealth=true or a patchright client instead.',
      );
    }
    this.logger.debug(`Launching ${this.constructor.name} Handler`);

    const versionedPw = await this.config.loadPwVersion(pwVersion!);
    const opts = this.makeLaunchOptions(options, pwVersion);
    const executablePath = await this.resolveExecutablePath(pwVersion!);
    const headless = isHeadlessPlaywrightLaunch({
      args: opts.args,
      headless: opts.headless,
    });
    const tells = headlessTells();
    if (
      headless &&
      tells.ua &&
      this.playwrightBrowserType === PlaywrightBrowserTypes.chromium &&
      !(opts.args ?? []).some((arg) => arg.startsWith('--user-agent='))
    ) {
      const ua = await headlessUserAgent(executablePath);
      if (ua) {
        opts.args = [...(opts.args ?? []), `--user-agent=${ua}`];
      } else {
        this.logger.warn(
          `Unable to determine the headless User-Agent for ${executablePath}; headless sessions will keep HeadlessChrome in their UA`,
        );
      }
    }
    const sandbox =
      this.playwrightBrowserType === PlaywrightBrowserTypes.chromium &&
      this.config.getChromeSandbox();
    const browser = await versionedPw[this.playwrightBrowserType].launchServer({
      ...opts,
      ...(sandbox ? { chromiumSandbox: true } : {}),
      executablePath,
      args: applySandboxPolicy(
        opts.args.filter((_) => !!_),
        sandbox,
      ),
    });
    const browserWSEndpoint = browser.wsEndpoint();

    this.logger.debug(
      `${this.constructor.name} is running on ${browserWSEndpoint}`,
    );
    this.running = true;
    this.browserWSEndpoint = browserWSEndpoint;
    this.browser = browser;

    // Mirror ChromiumCDP: propagate unexpected playwright server exit
    // as a wrapper-level `close` so BrowserManager can clean up the
    // session and its user-data-dir. Guard against re-entry from the
    // normal close() path.
    browser.once('close', () => {
      if (this.running) {
        this.logger.warn(
          `${this.constructor.name} closed unexpectedly, emitting close`,
        );
        this.socket?.destroy();
        this.emit('close');
        this.cleanListeners();
        this.running = false;
        this.browser = null;
        this.browserWSEndpoint = null;
      }
    });

    return browser;
  }

  public wsEndpoint(): string | null {
    return this.browserWSEndpoint;
  }

  public publicWSEndpoint(token: string | null): string | null {
    if (!this.browserWSEndpoint) {
      return null;
    }

    const externalURL = new URL(this.config.getExternalWebSocketAddress());
    const { pathname } = new URL(this.browserWSEndpoint);

    externalURL.pathname = path.join(externalURL.pathname, pathname);

    if (token) {
      externalURL.searchParams.set('token', token);
    }

    return externalURL.href;
  }

  public async proxyPageWebSocket() {
    this.logger.error(`Not yet implemented in ${this.constructor.name}`);
  }

  /**
   * Frame-aware bidirectional WS forwarder. Inspects every Playwright
   * JSON-RPC frame and rejects messages — in either direction — whose
   * navigation URL matches `Config.getBlockedURLPatterns()`. Playwright's
   * `launchServer()` exposes only a raw WS pipe, so unlike CDP there's
   * no `Page` object to attach `request`/`response` listeners to.
   */
  public async proxyWebSocket(
    req: Request,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    this.socket = socket;
    return new Promise((resolve, reject) => {
      if (!this.browserWSEndpoint) {
        throw new ServerError(
          `No browserWSEndpoint found, did you launch first?`,
        );
      }
      this.logger.debug(
        `Proxying ${req.parsed.href} to ${this.constructor.name} ${this.browserWSEndpoint}`,
      );

      const safeClose = (ws?: { close: () => void }) => {
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
      };

      // `ws.handleUpgrade` silently drops the callback on a malformed
      // upgrade (e.g. bad `Sec-WebSocket-Key`). Without a socket-level
      // backstop the Promise would hang, pinning the concurrency slot.
      let settled = false;
      let clientWS: WebSocket | undefined;
      let upstreamWS: WebSocket | undefined;
      // Drops the bridge listeners (and the frame buffers their closures
      // retain) at teardown instead of waiting for GC — under reconnect
      // churn that retention adds up. A noop 'error' listener stays on so
      // a late ECONNRESET during the closing handshake can't become an
      // uncaught exception.
      const detachBridgeListeners = (ws?: WebSocket) => {
        if (!ws) return;
        ws.removeAllListeners('message');
        ws.removeAllListeners('open');
        ws.removeAllListeners('close');
        ws.removeAllListeners('error');
        ws.on('error', () => {});
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        safeClose(clientWS);
        safeClose(upstreamWS);
        detachBridgeListeners(clientWS);
        detachBridgeListeners(upstreamWS);
        if (err) reject(err);
        else resolve();
      };
      // Routine TCP RSTs from clients land here as `'error'` ahead of
      // the upstream-handler chain. Resolve rather than reject so a
      // disconnected client isn't treated as a server fault. Aborted
      // upgrades still surface via the paired `'close'` backstop.
      socket.once('close', () => finish());
      socket.once('error', () => finish());

      BasePlaywright.wsServer.handleUpgrade(
        req as unknown as IncomingMessage,
        socket,
        head,
        (ws) => {
          clientWS = ws;
          markSocketAsProxied(socket);
          try {
            // Do not forward client headers to launchServer. Keep the incoming
            // request intact for context policies, including deferred checks.
            upstreamWS = new WebSocket(this.browserWSEndpoint!);
          } catch (err) {
            this.logger.error(
              {
                err: (err as Error).message,
                browserWSEndpoint: this.browserWSEndpoint,
                href: req.parsed.href,
              },
              `${this.constructor.name} bridge setup failed`,
            );
            safeClose(ws);
            finish(err as Error);
            return;
          }

          // Let the close frame flush before destroying the socket. The
          // synchronous `this.close()` would otherwise abort TCP before
          // `ws.close(code, reason)` finished writing, leaving the client
          // with a `1006` instead of the policy code + reason.
          const DRAIN_TIMEOUT_MS = 500;
          let blocked = false;
          const blockAndTerminate = (
            reason: string,
            closeCode = 1008,
            severity: 'error' | 'warn' = 'error',
            closeBrowser = true,
          ) => {
            if (blocked || settled) return;
            blocked = true;
            this.logger[severity](reason);
            let drained = false;
            const drain = () => {
              if (drained) return;
              drained = true;
              safeClose(upstreamWS);
              if (closeBrowser) this.close();
              finish();
            };
            ws.once('close', drain);
            try {
              ws.close(closeCode, reason.slice(0, 123));
            } catch {
              drain();
              return;
            }
            setTimeout(drain, DRAIN_TIMEOUT_MS).unref?.();
          };

          // Bound frames waiting for connection or asynchronous context policy;
          // 256 is well above any legitimate handshake burst.
          const MAX_PENDING_FRAMES = 256;
          const MAX_PENDING_BYTES = 100 * 1024 * 1024;
          let pendingBytes = 0;
          const pending: {
            data: Buffer | ArrayBuffer | Buffer[];
            isBinary: boolean;
            bytes: number;
            parsed?: unknown;
          }[] = [];
          let upstreamReady = false;
          let processing = false;
          // Apply default context options (timezone) or subclass overrides
          // before forwarding context creation commands.
          const contextPolicy =
            this.config.hasPlaywrightContextDefaults() ||
            this.config.preparePlaywrightContextOptions !==
              Config.prototype.preparePlaywrightContextOptions;
          const cdpPolicy = this.config.getCDPContextPolicy(req);
          const gpuScript =
            this.config.getGpuSpoof() && this.config.getGpuProfile()
              ? buildGpuSpoofScript(this.config.getGpuProfile())
              : null;
          const contextRequestIds = new Set<string | number>();
          const injectedContexts = new Set<string>();
          const pendingInjections = new Map<
            string | number,
            {
              data: Buffer | ArrayBuffer | Buffer[];
              isBinary: boolean;
              contextGuid: string;
            }
          >();
          let nextSyntheticId = 0;

          const forwardToClient = (
            data: Buffer | ArrayBuffer | Buffer[],
            isBinary: boolean,
          ) => {
            try {
              ws.send(data, { binary: isBinary });
            } catch (err) {
              // Surface a dead-client pipe instead of pumping upstream
              // into a black hole until some other event tears down.
              this.logger.error(
                `${this.constructor.name} client WS send failed: ${(err as Error).message}`,
              );
              finish();
            }
          };

          const recordContextRequest = (value: unknown) => {
            if (!gpuScript || !value || typeof value !== 'object') return;
            const frame = value as { id?: unknown; method?: unknown };
            if (
              (typeof frame.id === 'string' || typeof frame.id === 'number') &&
              (frame.method === 'newContext' ||
                frame.method === 'newContextForReuse')
            ) {
              contextRequestIds.add(frame.id);
              this.logger.debug(
                `Recorded Playwright context request id=${frame.id} method=${frame.method}`,
              );
            }
          };

          const flushPending = async () => {
            if (processing || !upstreamReady || blocked || settled) return;
            processing = true;
            try {
              while (pending.length && !blocked && !settled) {
                const message = pending[0];
                let parsed: ReturnType<typeof JSON.parse> = message.parsed;
                try {
                  if ((contextPolicy || cdpPolicy) && parsed === undefined)
                    parsed = JSON.parse(wsFrameToString(message.data));
                } catch {
                  // Preserve non-JSON frames; navigation inspection runs first.
                }
                if (
                  contextPolicy &&
                  (parsed?.method === 'newContext' ||
                    parsed?.method === 'newContextForReuse') &&
                  parsed.params &&
                  typeof parsed.params === 'object' &&
                  !Array.isArray(parsed.params)
                ) {
                  const before = JSON.stringify(parsed);
                  await this.config.preparePlaywrightContextOptions(
                    parsed.params,
                    req,
                  );
                  if (JSON.stringify(parsed) !== before) {
                    message.data = Buffer.from(JSON.stringify(parsed));
                  }
                }
                // Chromium also exposes raw CDP through a Playwright CDPSession.
                // Its send envelope must not bypass context admission.
                if (cdpPolicy && parsed?.method === 'send') {
                  let command = parsed.params;
                  while (command?.method === 'Target.sendMessageToTarget') {
                    command = JSON.parse(command.params.message);
                  }
                  // Page bindings would issue browser commands outside this policy.
                  if (command?.method === 'Target.exposeDevToolsProtocol') {
                    throw new Error(
                      'DevTools bindings are unavailable with a context policy',
                    );
                  }
                  if (command?.method === 'Target.createBrowserContext') {
                    await cdpPolicy(command.params ?? {});
                  }
                }
                if (blocked || settled) return;
                recordContextRequest(parsed);
                upstreamWS!.send(message.data, { binary: message.isBinary });
                pendingBytes -= message.bytes;
                pending.shift();
              }
            } catch {
              blockAndTerminate(
                'Playwright context policy or forwarding failed',
                1008,
                'error',
                false,
              );
            } finally {
              processing = false;
              if (blocked || settled) pending.length = 0;
            }
          };
          upstreamWS.once('open', () => {
            upstreamReady = true;
            void flushPending();
          });

          // Snapshot patterns at upgrade time — mid-session reconfig
          // isn't a goal and re-evaluating per frame would churn the GC
          // on hot paths (DOM snapshots, base64 payloads).
          const blockPatterns = this.config.getBlockedURLPatterns();
          const stems = blockPatterns
            .map((p) => p.split(':')[0].toLowerCase())
            .filter((s) => s.length > 0);
          // Opt-in private-network ranges (null = disabled). Scheme blocking
          // stays in `blockPatterns` above. Unlike the CDP page-event guard —
          // which sees every request/response URL — the range check here is
          // scoped to explicit navigation frames (see findBlockedNavigationInMessage)
          // so it cannot over-block non-navigation frames that carry a `url`
          // (cookies, routes). The trade-off: a server-initiated redirect to a
          // private host (a request event, not a `goto`) is not caught on this
          // path; explicit navigations are.
          const blockRanges = this.config.getBlockedNetworkRanges();
          // The server's own origin is exempt (same as the CDP guard) so a
          // navigation to browserless's own pages is never blocked.
          const selfHosts = this.config.getSelfNavigationHosts();

          // Parse before matching — a raw-substring fast-path would miss
          // JSON Unicode escapes (`"file://..."` has no literal
          // `file` byte) that the upstream Playwright server's
          // `JSON.parse` would decode and act on.
          const inspectInner = (
            data: Buffer | ArrayBuffer | Buffer[],
            direction: 'client→upstream' | 'upstream→client',
            isBinary: boolean,
            captureParsed?: (parsed: unknown) => void,
          ): string | null => {
            if (blockPatterns.length === 0 && !blockRanges) return null;
            const str = wsFrameToString(data);
            let parsed: unknown;
            try {
              parsed = JSON.parse(str);
            } catch {
              // Fail closed on unparseable *text* frames that bear a
              // blocked stem — strict-JSON divergence between bridge
              // and upstream would be a bypass. Binary frames are
              // exempt so a benign blob containing a `file` byte run
              // (e.g. a profile filename) doesn't tear down the
              // session. The exemption assumes the upstream parses
              // frames with `JSON.parse` like ours does — a future
              // upstream that acts on unparseable binary frames would
              // re-open this hole.
              if (isBinary) return null;
              const lower = str.toLowerCase();
              if (stems.some((s) => lower.includes(s))) {
                return `unparseable frame containing blocked stem in ${this.constructor.name} ${direction}`;
              }
              return null;
            }
            const hit = findBlockedUrlInMessage(parsed, blockPatterns);
            if (hit) {
              return `Blocked URL pattern "${hit}" in ${this.constructor.name} ${direction} message`;
            }
            const navHit = findBlockedNavigationInMessage(
              parsed,
              blockRanges,
              selfHosts,
            );
            if (navHit) {
              return `Blocked navigation to "${navHit}" in ${this.constructor.name} ${direction} message`;
            }
            captureParsed?.(parsed);
            return null;
          };

          // Wrap the inspector so any unexpected throw (e.g. a malformed
          // payload that breaks `wsFrameToString` on a future ws version)
          // becomes a block reason instead of escaping through the
          // emitter and forwarding an uninspected frame.
          const inspect = (
            data: Buffer | ArrayBuffer | Buffer[],
            direction: 'client→upstream' | 'upstream→client',
            isBinary: boolean,
            captureParsed?: (parsed: unknown) => void,
          ): string | null => {
            try {
              return inspectInner(data, direction, isBinary, captureParsed);
            } catch (err) {
              return `inspect failed in ${this.constructor.name} ${direction}, failing closed: ${(err as Error).message}`;
            }
          };

          ws.on('message', (data, isBinary) => {
            if (blocked || settled) return;
            let parsed: unknown;
            const hit = inspect(data, 'client→upstream', isBinary, (value) => {
              parsed = value;
            });
            if (hit) {
              blockAndTerminate(hit);
              return;
            }
            this.logger.debug(
              `bridge client frame method=${(parsed as { method?: unknown } | undefined)?.method ?? ''} id=${(parsed as { id?: unknown } | undefined)?.id ?? ''} contextPolicy=${contextPolicy} cdpPolicy=${!!cdpPolicy} gpuScript=${!!gpuScript}`,
            );
            if (upstreamReady && !contextPolicy && !cdpPolicy) {
              if (
                gpuScript &&
                parsed === undefined &&
                !isBinary &&
                wsFrameToString(data).includes('newContext')
              ) {
                try {
                  parsed = JSON.parse(wsFrameToString(data));
                } catch {
                  // Ignore non-JSON or binary frames here.
                }
              }
              recordContextRequest(parsed);
              upstreamWS!.send(data, { binary: isBinary });
              return;
            }
            const bytes = Array.isArray(data)
              ? data.reduce((sum, buffer) => sum + buffer.byteLength, 0)
              : data.byteLength;
            if (
              pending.length >= MAX_PENDING_FRAMES ||
              pendingBytes + bytes > MAX_PENDING_BYTES
            ) {
              // Close-code 1009 = flow-control overflow (not a
              // policy block); warn keeps it distinct from the
              // security-block error stream.
              blockAndTerminate(
                `Pending buffer limit exceeded in ${this.constructor.name}`,
                1009,
                'warn',
                false,
              );
              return;
            }
            pendingBytes += bytes;
            // Reuse only for immediate processing. Queued frames retain bytes,
            // not an additional parsed object graph.
            pending.push({
              data,
              isBinary,
              bytes,
              parsed:
                upstreamReady && !processing && !pending.length
                  ? parsed
                  : undefined,
            });
            void flushPending();
          });

          // Catches indirect navigations the renderer made on its own —
          // e.g. JS-side `fetch('file://...')` after a legitimate goto.
          upstreamWS.on('message', (data, isBinary) => {
            if (blocked || settled) return;
            let parsed: unknown;
            const hit = inspect(data, 'upstream→client', isBinary, (value) => {
              parsed = value;
            });
            if (hit) {
              blockAndTerminate(hit);
              return;
            }
            if (
              gpuScript &&
              parsed === undefined &&
              !isBinary &&
              (contextRequestIds.size > 0 || pendingInjections.size > 0)
            ) {
              try {
                parsed = JSON.parse(wsFrameToString(data));
              } catch {
                // Ignore non-JSON frames.
              }
            }
            if (gpuScript && parsed && typeof parsed === 'object') {
              const frame = parsed as {
                id?: unknown;
                result?: { context?: { guid?: unknown } };
                error?: unknown;
              };
              const frameId =
                typeof frame.id === 'string' || typeof frame.id === 'number'
                  ? frame.id
                  : undefined;
              if (
                frameId !== undefined &&
                (contextRequestIds.size > 0 || pendingInjections.size > 0)
              ) {
                this.logger.debug(
                  `Playwright bridge upstream frame id=${frameId} hasContext=${contextRequestIds.has(frameId)} hasInjection=${pendingInjections.has(frameId)} hasGuid=${typeof (frame.result as { context?: { guid?: unknown } } | undefined)?.context?.guid === 'string'}`,
                );
              }
              if (frameId !== undefined && pendingInjections.has(frameId)) {
                const held = pendingInjections.get(frameId)!;
                pendingInjections.delete(frameId);
                if (frame.error) {
                  this.logger.warn(
                    `Failed to inject GPU script into Playwright context ${held.contextGuid}: ${JSON.stringify(frame.error)}`,
                  );
                } else {
                  injectedContexts.add(held.contextGuid);
                  this.logger.debug(
                    `Injected GPU init script into Playwright context ${held.contextGuid}`,
                  );
                }
                forwardToClient(held.data, held.isBinary);
                return;
              }
              if (
                frameId !== undefined &&
                contextRequestIds.has(frameId)
              ) {
                contextRequestIds.delete(frameId);
                const contextGuid = frame.result?.context?.guid;
                if (
                  typeof contextGuid === 'string' &&
                  !injectedContexts.has(contextGuid)
                ) {
                  const syntheticId = `browserless-gpu-${++nextSyntheticId}`;
                  pendingInjections.set(syntheticId, {
                    data,
                    isBinary,
                    contextGuid,
                  });
                  this.logger.debug(
                    `Sending GPU addInitScript for Playwright context ${contextGuid}`,
                  );
                  try {
                    upstreamWS!.send(
                      JSON.stringify({
                        id: syntheticId,
                        guid: contextGuid,
                        method: 'addInitScript',
                        params: { source: gpuScript },
                        metadata: {
                          stack: [],
                          apiName: '',
                          internal: true,
                          timeout: 0,
                        },
                      }),
                    );
                    return;
                  } catch (err) {
                    pendingInjections.delete(syntheticId);
                    this.logger.warn(
                      `Failed to send GPU init script for Playwright context ${contextGuid}: ${(err as Error).message}`,
                    );
                  }
                }
              }
            }
            forwardToClient(data, isBinary);
          });

          ws.on('close', () => finish());
          upstreamWS.on('close', () => finish());
          ws.on('error', (err) => {
            // Routine client disconnects (TCP RST) emit `'error'` here;
            // resolve so they don't surface as server faults.
            this.logger.debug(
              `${this.constructor.name} client WS error (treating as disconnect): ${err}`,
            );
            finish();
          });
          upstreamWS.on('error', (err) => {
            const e = err as NodeJS.ErrnoException;
            this.logger.error(
              {
                err: e.message,
                code: e.code,
                browserWSEndpoint: this.browserWSEndpoint,
                href: req.parsed.href,
              },
              `${this.constructor.name} upstream WS error`,
            );
            this.close();
            finish(err as Error);
          });
        },
      );
    });
  }
}

export class ChromiumPlaywright extends BasePlaywright {
  protected playwrightBrowserType = PlaywrightBrowserTypes.chromium;
}

export class ChromePlaywright extends ChromiumPlaywright {
  protected playwrightBrowserType = PlaywrightBrowserTypes.chromium;

  protected async resolveExecutablePath(): Promise<string> {
    return chromeExecutablePath();
  }
}

export class EdgePlaywright extends ChromiumPlaywright {
  protected playwrightBrowserType = PlaywrightBrowserTypes.chromium;

  protected async resolveExecutablePath(): Promise<string> {
    return edgeExecutablePath();
  }
}

export class FirefoxPlaywright extends BasePlaywright {
  protected playwrightBrowserType = PlaywrightBrowserTypes.firefox;

  protected makeLaunchOptions(opts: BrowserServerOptions) {
    return {
      ...opts,
      args: [
        ...(opts.args || []),
        this.userDataDir ? `-profile=${this.userDataDir}` : '',
      ],
      executablePath: this.executablePath(),
    };
  }
}

export class WebKitPlaywright extends BasePlaywright {
  protected playwrightBrowserType = PlaywrightBrowserTypes.webkit;

  protected makeLaunchOptions(opts: BrowserServerOptions) {
    return {
      ...opts,
      args: [
        ...(opts.args || []),
        this.userDataDir ? `-profile=${this.userDataDir}` : '',
      ],
      executablePath: this.executablePath(),
    };
  }
}
