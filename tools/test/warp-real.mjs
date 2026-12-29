#!/usr/bin/env node
/**
 * Real-page smoke test: open srnky in the fork image through the default WARP
 * egress and read the real Turnstile token / widget error.
 *
 *   BL_BASE=ws://127.0.0.1:3000 BL_TOKEN=test123 BL_MODE=chrome node tools/test/warp-real.mjs
 */
import { chromium } from 'patchright-core';

const base = (process.env.BL_BASE || 'ws://127.0.0.1:3000').replace(/\/$/, '');
const token = process.env.BL_TOKEN || '';
const mode = process.env.BL_MODE || 'chrome';
const siteUrl = process.env.SRNKY_URL || 'https://srnky.com/znA5fe';
const launch = { headless: process.env.HEADLESS === '1' };
const launchParam = encodeURIComponent(JSON.stringify(launch));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser;
if (mode === 'chrome') {
  browser = await chromium.connectOverCDP(
    `${base}/chrome?token=${encodeURIComponent(token)}&launch=${launchParam}`,
    { timeout: 180000 },
  );
} else {
  browser = await chromium.connect(
    `${base}/chrome/playwright?launch=${launchParam}`,
    { timeout: 180000, headers: token ? { Authorization: `Bearer ${token}` } : {} },
  );
}
const ctx =
  mode === 'chrome'
    ? browser.contexts()[0] || (await browser.newContext())
    : await browser.newContext();
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(String(e.message || e).slice(0, 150)));
page.on('response', (r) => {
  if (/cloudflare\.com|srnky\.com/.test(r.url())) console.log('resp', r.status(), r.url().slice(0, 100));
});

console.log('mode', mode, 'launch', JSON.stringify(launch));
await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => errs.push('goto:' + e.message.slice(0, 100)));
await sleep(10000);

const read = () =>
  page.evaluate(() => {
    const input = document.querySelector('input[name="cf-turnstile-response"]');
    const w = document.querySelector('#captchaShortlink, .cf-turnstile, #turnstile-container');
    const r = w && w.getBoundingClientRect();
    return {
      tokenLen: input ? input.value.length : -1,
      box: r ? [r.x, r.y, r.width, r.height] : null,
      bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
      ua: navigator.userAgent,
      lang: navigator.language,
      wd: String(navigator.webdriver),
    };
  });

const before = await read();
console.log('before', JSON.stringify(before));
if (before.box && before.tokenLen <= 20) {
  const x = Math.round(before.box[0] + 30);
  const y = Math.round(before.box[1] + before.box[3] / 2);
  await page.mouse.move(x, y);
  await sleep(80);
  await page.mouse.down();
  await sleep(50 + Math.random() * 40);
  await page.mouse.up();
  console.log('clicked', x, y);
}
for (let i = 0; i < 10; i++) {
  await sleep(3000);
  const st = await read().catch(() => ({}));
  console.log('after', (i + 1) * 3, 's', JSON.stringify(st), 'errs', errs.slice(-1));
  if (st.tokenLen > 20) break;
}
await browser.close().catch(() => {});
