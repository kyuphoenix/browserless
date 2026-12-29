#!/usr/bin/env node
/**
 * E2E smoke test for the fork image: browserless + default WARP egress +
 * solver-aligned Chrome flags, using the same synthetic Turnstile stub as the
 * solver.
 *
 *   BL_BASE=ws://127.0.0.1:3999 BL_TOKEN=test123 node tools/test/warp-e2e.mjs
 *   BL_MODE=chrome ...    # /chrome via patchright connectOverCDP
 *   BL_MODE=playwright ...# /chrome/playwright via patchright connect()
 */
import { chromium } from 'patchright-core';

const base = (process.env.BL_BASE || 'ws://127.0.0.1:3999').replace(/\/$/, '');
const token = process.env.BL_TOKEN || '';
const mode = process.env.BL_MODE || 'playwright';
const sitekey = process.env.SRNKY_SITEKEY || '0x4AAAAAABpMIvjgfpDTfgEj';
const siteUrl = process.env.SRNKY_URL || 'https://srnky.com/znA5fe';
const launch = { headless: process.env.HEADLESS === '1' };
const launchParam = encodeURIComponent(JSON.stringify(launch));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('mode', mode, 'base', base, 'launch', JSON.stringify(launch));

let browser;
if (mode === 'chrome') {
  const endpoint = `${base}/chrome?token=${encodeURIComponent(token)}&launch=${launchParam}`;
  browser = await chromium.connectOverCDP(endpoint, { timeout: 180000 });
} else {
  const endpoint = `${base}/chrome/playwright?launch=${launchParam}`;
  browser = await chromium.connect(endpoint, {
    timeout: 180000,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}
console.log('connected', browser.version());

const ctx =
  mode === 'chrome'
    ? browser.contexts()[0] || (await browser.newContext())
    : await browser.newContext();
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(String(e.message || e).slice(0, 160)));
page.on('requestfailed', (r) => { if (/cloudflare|srnky/.test(r.url())) console.log('failed', r.url().slice(0, 110), r.failure()?.errorText || ''); });
page.on('response', (r) => { if (/cloudflare\.com|srnky\.com/.test(r.url())) console.log('resp', r.status(), r.url().slice(0, 120)); });

let exitIp = null;
try {
  await page.goto('https://api.ipify.org?format=json', { waitUntil: 'domcontentloaded', timeout: 60000 });
  exitIp = (await page.locator('body').innerText()).trim();
  console.log('exit_ip', exitIp);
} catch (e) {
  console.log('exit_ip_error', String(e.message || e).split('\n')[0]);
}

const html = `<!DOCTYPE html>
<html><head><title>Challenge</title><script>
window.__tsExpected = 1;
window.__tsTokens = new Array(window.__tsExpected).fill(null);
window.__tsWidgetIds = new Array(window.__tsExpected).fill(null).map(function() { return []; });
window.__tsRemoveWidgets = function(index) { var ids = window.__tsWidgetIds[index] || []; for (var i = 0; i < ids.length; i++) { try { window.turnstile.remove(ids[i]); } catch (e) {} } window.__tsWidgetIds[index] = []; };
window.__tsSetToken = function(index, token) { if (window.__tsTokens[index]) return; window.__tsTokens[index] = token; window.__tsRemoveWidgets(index); var input = document.querySelector('input[name="ts-response"][data-index="' + index + '"]'); if (!input) { input = document.createElement('input'); input.type = 'hidden'; input.name = 'ts-response'; input.setAttribute('data-index', index); document.body.appendChild(input); } input.value = token; };
window.__tsRenderTurnstile = function() { if (!window.turnstile || typeof window.turnstile.render !== 'function') { setTimeout(window.__tsRenderTurnstile, 0); return; } window.__tsWidgetIds[0].push(window.turnstile.render('#cf-turnstile-0-0', {sitekey: '${sitekey}', callback: function(token) { window.__tsSetToken(0, token); }})); };
</script></head><body>
<div id="cf-turnstile-0-0" class="cf-turnstile" style="width:300px;height:65px"></div>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__tsRenderTurnstile&render=explicit" async defer></script>
</body></html>`;

await page.route(siteUrl, (route) => route.fulfill({ contentType: 'text/html', body: html }));
await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => errs.push('goto:' + String(e.message || e).slice(0, 120)));
await sleep(10000);

const read = () =>
  page.evaluate(() => {
    const input = document.querySelector('input[name="ts-response"]');
    const err = document.getElementById('err');
    const widget = document.querySelector('#cf-turnstile-0-0');
    const r = widget && widget.getBoundingClientRect();
    const gl = (() => {
      try {
        const c = document.createElement('canvas');
        const g = c.getContext('webgl');
        if (!g) return null;
        const ex = g.getExtension('WEBGL_debug_renderer_info');
        return ex ? g.getParameter(ex.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER);
      } catch { return null; }
    })();
    return {
      t: input ? input.value.length : -1,
      err: err ? err.textContent : null,
      box: r ? [r.x, r.y, r.width, r.height] : null,
      gl,
      ua: navigator.userAgent,
      lang: navigator.language,
      wd: String(navigator.webdriver),
      inputs: [...document.querySelectorAll('input')].map((i) => ({ name: i.name, id: i.id, len: i.value.length })),
    };
  });

const before = await read();
console.log('before', JSON.stringify(before));
if (before.box) {
  const x = Math.round(before.box[0] + 30), y = Math.round(before.box[1] + before.box[3] / 2);
  const sx = x - 150, sy = y + 80;
  for (let step = 1; step <= 16; step++) {
    const r = step / 16;
    await page.mouse.move(sx + (x - sx) * r, sy + (y - sy) * r);
    await sleep(18 + (step % 3) * 6);
  }
  await sleep(100);
  await page.mouse.down();
  await sleep(50 + Math.random() * 40);
  await page.mouse.up();
  console.log('clicked', x, y);
  await sleep(4000);
  await page.screenshot({ path: '/tmp/warp-e2e-after.png' }).catch(() => {});
  console.log('after_click_4s', JSON.stringify(await read().catch(() => ({}))));
}

for (let i = 0; i < 10; i++) {
  await sleep(3000);
  const st = await read().catch(() => ({}));
  console.log('after', (i + 1) * 3, 's', JSON.stringify(st), 'errs', errs.slice(-1));
  if (st.t > 20 || (st.err && st.err.includes('600010'))) break;
}

await browser.close().catch(() => {});
