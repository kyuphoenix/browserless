import { chromium } from 'patchright-core';

/** 挑战页的标题特征（IUAM / managed / 交互式挂件都覆盖） */
const CHALLENGE_RE =
  /just a moment|请稍候|attention required|正在进行安全验证|verifying you are human|checking your browser/i;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const isChallenged = (title) => CHALLENGE_RE.test(String(title || ''));

/**
 * 连远端 browserless 的 /chrome/playwright 端点。
 *
 * token 走 Authorization 头（query 里的 ?token= 会被 launch 参数挤掉，
 * 而且头里带 token 不会进访问日志）。
 */
export const connect = async (opts = {}) => {
  const base = (opts.base || process.env.BL_BASE || 'ws://127.0.0.1:3000').replace(/\/$/, '');
  const token = opts.token ?? process.env.BL_TOKEN ?? '';
  const headless = opts.headless ?? process.env.HEADLESS === '1';
  const launch = encodeURIComponent(JSON.stringify({ headless }));
  const endpoint = `${base}/chrome/playwright?launch=${launch}`;
  return chromium.connect(endpoint, {
    timeout: opts.timeout ?? 180000,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
};

/**
 * 在挂件 iframe 里点复选框。
 *
 * 不能用 locator.click()：挂件是跨域 iframe，元素句柄拿不到稳定的可点区域；
 * 用 iframe 的 body 尺寸算出「左侧 24px、垂直居中」这个坐标，
 * 再用 mouse 分段移动 + 按下停留，行为更接近真人。
 */
export const clickWidget = async (page, box, log = () => {}) => {
  const x = box.x + 24 + Math.random() * 6;
  const y = box.y + box.height / 2 + (Math.random() - 0.5) * 4;

  await page.mouse.move(x - 40, y - 20, { steps: 8 });
  await sleep(120 + Math.random() * 120);
  await page.mouse.move(x, y, { steps: 12 });
  await sleep(80 + Math.random() * 90);
  await page.mouse.down();
  await sleep(45 + Math.random() * 60);
  await page.mouse.up();

  const pos = { x: Math.round(x), y: Math.round(y) };
  log({ click: pos });
  return pos;
};

/**
 * 过整页挑战 + 交互式挂件。
 *
 * 关键点：挂件 iframe 会随页面重渲染反复出现/消失，必须**持续轮询**，
 * 只在开头抓一次 frame 大概率抓到空（那时页面已经切到「请稍候…」）。
 */
export const solveTurnstile = async (page, opts = {}) => {
  const timeoutMs = opts.timeoutMs ?? 150000;
  const maxClicks = opts.maxClicks ?? 5;
  const log = opts.onLog ?? (() => {});
  const t0 = Date.now();

  await page.goto(opts.url, {
    waitUntil: 'domcontentloaded',
    timeout: opts.gotoTimeoutMs ?? 90000,
  });

  let clicks = 0;
  let solved = false;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const title = await page.title().catch(() => '');
    if (!isChallenged(title)) {
      solved = true;
      log({ done: true, title });
      break;
    }

    const frames = page.frames().filter((f) => /challenges\.cloudflare\.com/.test(f.url()));
    if (frames.length && clicks < maxClicks) {
      // 取最后一个：页面重渲染后最新的那个才是活的
      const frame = frames[frames.length - 1];
      log({ iframe: frame.url().slice(0, 70) });

      let box = await frame.locator('body').boundingBox().catch(() => null);
      if (!box) {
        box = await page
          .locator('iframe[src*="challenges.cloudflare.com"]')
          .last()
          .boundingBox()
          .catch(() => null);
      }
      if (box) {
        await clickWidget(page, box, log).catch((e) =>
          log({ click_error: String(e.message || e).split('\n')[0] }),
        );
        clicks++;
      }
    }

    await sleep(2000);
  }

  return {
    solved,
    clicks,
    elapsed_s: Number(((Date.now() - t0) / 1000).toFixed(1)),
    title: await page.title().catch(() => ''),
  };
};

/**
 * 用站点自带的 /api/clearance-check 反查 cookie 真伪：
 * Worker 会带着这个 cookie 去请求一个外部 CF 保护地址，看 CF 放不放行。
 *
 * 注意 target 必填，且不能是本域（Worker 自请求会 1042）。
 */
export const checkClearance = async (page, site, cookie, target = 'https://nowsecure.nl/') => {
  const origin = site.endsWith('/') ? site : `${site}/`;
  const url = `${origin}api/clearance-check?cookie=${encodeURIComponent(
    cookie,
  )}&target=${encodeURIComponent(target)}`;
  const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const raw = (await page.locator('body').innerText().catch(() => ''))
    .replace(/\s+/g, ' ')
    .slice(0, 400);
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    /* 站点没这个端点时会返回 HTML */
  }
  return { http: resp ? resp.status() : null, json, raw };
};

/**
 * 重放校验：新 context 只带这个 cookie（同 UA、同出口 IP），
 * 能直接进站说明 clearance 是 CF 真认的，而不是「页面看着过了」。
 */
export const replayClearance = async (browser, { cookie, userAgent, site }) => {
  const ctx = await browser.newContext(userAgent ? { userAgent } : {});
  try {
    await ctx.addCookies([cookie]);
    const page = await ctx.newPage();
    const t0 = Date.now();
    await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const title = await page.title().catch(() => '');
    return {
      title,
      challenged: isChallenged(title),
      ms: Date.now() - t0,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
};

export const fmtTable = (rows, cols) => {
  const width = cols.map((c) =>
    Math.max(String(c.title).length, ...rows.map((r) => String(c.get(r)).length)),
  );
  const line = (cells) => cells.map((c, i) => String(c).padEnd(width[i])).join('  ');
  return [
    line(cols.map((c) => c.title)),
    line(width.map((w) => '-'.repeat(w))),
    ...rows.map((r) => line(cols.map((c) => c.get(r)))),
  ].join('\n');
};
