#!/usr/bin/env node
/**
 * 单次过盾：打开一个站点，遇到交互式挂件就点，打印逐步日志。
 *
 *   BL_BASE=wss://browserless-headed.example.org BL_TOKEN=xxx \
 *     node tools/test/solve.mjs https://ts-a.kyuhou.org/ https://ts-b.kyuhou.org/
 *
 * 默认连 ws://127.0.0.1:3000，headless=0（交互式挂件必须有头）。
 */
import { checkClearance, connect, fmtTable, solveTurnstile } from './lib.mjs';

const urls = process.argv.slice(2);
if (!urls.length) {
  console.error('用法: node tools/test/solve.mjs <url> [url...]');
  process.exit(2);
}

const browser = await connect();
console.log(`connected: ${browser.version()}`);

const rows = [];
for (const url of urls) {
  const t0 = Date.now();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const steps = [];

  const res = await solveTurnstile(page, {
    url,
    onLog: (e) => {
      const at = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
      if (e.done) steps.push(`${at} done  ${e.title}`);
      else if (e.iframe) steps.push(`${at} frame ${e.iframe}`);
      else if (e.click) steps.push(`${at} click (${e.click.x},${e.click.y})`);
      else steps.push(`${at} ${JSON.stringify(e)}`);
    },
  });

  const cookies = await ctx.cookies();
  const clearance = cookies.find((c) => c.name === 'cf_clearance');
  const ua = await page.evaluate(() => navigator.userAgent);

  let proof = null;
  if (clearance) {
    const check = await checkClearance(page, url, clearance.value).catch((e) => ({
      raw: String(e.message || e),
    }));
    proof = check.json ? `ok=${check.json.ok} status=${check.json.status}` : check.raw.slice(0, 60);
  }

  console.log(`\n=== ${url} ===`);
  console.log(steps.join('\n'));
  console.log(
    `solved=${res.solved} ${res.elapsed_s}s clicks=${res.clicks} ` +
      `clearance=${clearance ? clearance.value.length : 0} ${proof ? `proof: ${proof}` : ''}`,
  );
  console.log(`ua: ${ua}`);

  rows.push({
    url,
    solved: res.solved,
    s: res.elapsed_s,
    clicks: res.clicks,
    len: clearance ? clearance.value.length : 0,
    proof: proof || '-',
  });
  await ctx.close().catch(() => {});
}

console.log(
  '\n' +
    fmtTable(rows, [
      { title: 'url', get: (r) => r.url },
      { title: 'solved', get: (r) => r.solved },
      { title: 'sec', get: (r) => r.s },
      { title: 'clicks', get: (r) => r.clicks },
      { title: 'len', get: (r) => r.len },
      { title: 'proof', get: (r) => r.proof },
    ]),
);

await browser.close().catch(() => {});
process.exit(rows.every((r) => r.solved && r.len) ? 0 : 1);
