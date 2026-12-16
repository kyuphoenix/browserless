#!/usr/bin/env node
/**
 * 成功率压测 + clearance 真伪校验。
 *
 *   ATTEMPTS=3 BL_BASE=wss://browserless-headed.example.org BL_TOKEN=xxx \
 *     node tools/test/suite.mjs https://ts-a.kyuhou.org/ https://ts-b.kyuhou.org/
 *
 * 每个站点跑 ATTEMPTS 次，每次都新建 context（等价于一次干净会话）。
 * 拿到 cf_clearance 后做两件事：
 *   ① /api/clearance-check 反查：Worker 带 cookie 请求外部 CF 站，看 CF 放不放行；
 *   ② replay：新 context 只带 cookie + 同 UA，能直接进站才算真过。
 */
import {
  checkClearance,
  connect,
  fmtTable,
  isChallenged,
  replayClearance,
  solveTurnstile,
} from './lib.mjs';

const attempts = Number(process.env.ATTEMPTS || 3);
const sites = (process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['https://ts-a.kyuhou.org/', 'https://ts-b.kyuhou.org/']
).map((u) => (u.endsWith('/') ? u : `${u}/`));

const browser = await connect();
console.log(`connected: ${browser.version()}  attempts=${attempts}\n`);

const rows = [];
for (const site of sites) {
  for (let i = 1; i <= attempts; i++) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const row = { site, run: i, solved: false, s: '-', clicks: 0, len: 0, check: '-', replay: '-' };
    try {
      const res = await solveTurnstile(page, { url: site });
      const cookies = await ctx.cookies();
      const clearance = cookies.find((c) => c.name === 'cf_clearance');
      const ua = await page.evaluate(() => navigator.userAgent);

      Object.assign(row, {
        solved: res.solved,
        s: res.elapsed_s,
        clicks: res.clicks,
        len: clearance ? clearance.value.length : 0,
      });

      if (clearance) {
        const chk = await checkClearance(page, site, clearance.value).catch((e) => ({
          raw: String(e.message || e),
        }));
        row.check = chk.json
          ? `ok=${chk.json.ok} status=${chk.json.status} mitigated=${chk.json.cf_mitigated ?? 'null'}`
          : `n/a (${chk.http ?? '?'})`;

        const rp = await replayClearance(browser, {
          cookie: clearance,
          userAgent: ua,
          site,
        }).catch((e) => ({ challenged: true, ms: 0, title: String(e.message || e) }));
        row.replay = rp.challenged ? `challenged "${rp.title}"` : `pass ${rp.ms}ms`;
      }
    } catch (e) {
      row.check = `ERR ${String(e.message || e).split('\n')[0].slice(0, 50)}`;
    } finally {
      await ctx.close().catch(() => {});
    }
    rows.push(row);
    console.log(
      `[${site}] #${row.run} solved=${row.solved} ${row.s}s clicks=${row.clicks} ` +
        `clearance=${row.len} check=${row.check} replay=${row.replay}`,
    );
  }
}

const pass = rows.filter((r) => r.solved && r.len && r.replay.startsWith('pass')).length;
console.log(
  '\n' +
    fmtTable(rows, [
      { title: 'site', get: (r) => r.site },
      { title: '#', get: (r) => r.run },
      { title: 'solved', get: (r) => r.solved },
      { title: 'sec', get: (r) => r.s },
      { title: 'clicks', get: (r) => r.clicks },
      { title: 'len', get: (r) => r.len },
      { title: 'replay', get: (r) => r.replay },
    ]),
);
console.log(`\n通过 ${pass}/${rows.length}`);

await browser.close().catch(() => {});
process.exit(pass === rows.length ? 0 : 1);
