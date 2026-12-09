import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { interpolate } from '../jsonpath.js';
import { stepValue, testVars, newRunTag, bookingSlot, stepSkipped } from '../redact.js';

/**
 * Declarative browser cases ("type": "web"): open pages of the web apps on an environment, click/fill, and check
 * text, the API calls the page makes, failed calls and console errors. Platform ios/android = mobile emulation.
 * Uses the installed Google Chrome (channel "chrome"), like the web-ui manual scripts.
 */

let pw;
async function playwright() {
  pw ??= await import('playwright-core');
  return pw;
}

const DEVICE = { web: null, ios: 'iPhone 15', android: 'Pixel 7' };
const API_RE = /\/(ms-[a-z-]+|way-[a-z-]+|svc-[a-z-]+|api)\//;
// third-party widgets, ads and trackers: their errors are not the app's (chrome-error:// = a refused third-party frame)
const THIRD_PARTY = /(google|gstatic|doubleclick|facebook|clarity|amplitude|klaviyo|radar|paypal|bing|hotjar|sentry|newrelic|cloudflareinsights|tangooserver|chrome-error:\/\/)/i;

export async function openBrowser({ headed = false } = {}) {
  const { chromium } = await playwright();
  try {
    return await chromium.launch({ channel: 'chrome', headless: !headed });
  } catch (e) {
    throw new Error(`Could not start Google Chrome for web cases (${String(e.message).split('\n')[0]}). Install Chrome, or run API/App cases only.`);
  }
}

/** Live view: Chrome's screencast, throttled to ~4 frames a second per page. */
async function startScreencast(ctx, page, deviceName, live) {
  try {
    const cdp = await ctx.newCDPSession(page);
    let last = 0;
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      const now = Date.now();
      if (now - last < 90) return; // ~10 frames a second
      last = now;
      live({ kind: 'frame', data, url: page.url() });
    });
    // full size and good quality: the Watch page shows it large, so a small frame looks blurred
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: deviceName ? 860 : 1920, maxHeight: deviceName ? 1864 : 1200, everyNthFrame: 1 });
    return async () => { await cdp.send('Page.stopScreencast').catch(() => {}); await cdp.detach().catch(() => {}); };
  } catch {
    return async () => {};
  }
}

export async function runWebCase(tc, { browser, env, platform, shotDir, signal, live = () => {} }) {
  const { devices } = await playwright();
  const envCfg = config.environments[env];
  const base = tc.baseUrl?.[env] || envCfg.webBaseUrl || envCfg.baseUrl;
  // android on a real device/emulator (adb): its own Chrome, so the device screen shows the test as it runs
  const deviceName = DEVICE[platform];
  // lower environments sit behind nginx Basic auth: SR_HTTP_USER_<ENV> / SR_HTTP_PASSWORD_<ENV> (or E2E_HTTP_*), from the secret store
  const user = process.env[`SR_HTTP_USER_${env.toUpperCase()}`] || process.env.E2E_HTTP_USER;
  const pass = process.env[`SR_HTTP_PASSWORD_${env.toUpperCase()}`] || process.env.E2E_HTTP_PASSWORD;
  const creds = user && pass ? { httpCredentials: { username: user, password: pass } } : {};
  const ctx = await browser.newContext({ ...(deviceName ? devices[deviceName] : { viewport: { width: 1366, height: 860 }, deviceScaleFactor: 1.5 }), ...creds });
  const page = await ctx.newPage();
  const calls = [];
  const consoleErrors = [];
  const baseHost = new URL(base).host;

  page.on('response', (res) => {
    const url = res.url();
    if (!API_RE.test(url)) return;
    // the backend's trace / request id, so a failure can be looked up in the logs
    const h = res.headers();
    const traceId = Object.entries(h).find(([k]) => /^(x-)?(b3-)?(trace|request|correlation)[-_]?id$|^traceparent$/i.test(k))?.[1] || undefined;
    calls.push({ method: res.request().method(), url: maskQuery(url), host: new URL(url).host, status: res.status(), traceId });
  });
  page.on('requestfailed', (req) => {
    if (API_RE.test(req.url())) calls.push({ method: req.method(), url: maskQuery(req.url()), host: new URL(req.url()).host, status: 'FAILED', error: req.failure()?.errorText });
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const src = m.location()?.url || '';
    if (THIRD_PARTY.test(src || m.text())) return;
    // "Failed to load resource" doesn't name the resource: add its URL so the error can be traced
    const where = /Failed to load resource/.test(m.text()) && src ? ` — ${src.replace(/^https?:\/\/[^/]+/, (h) => (h.includes(baseHost) ? '' : h)).slice(0, 200)}` : '';
    consoleErrors.push((m.text() + where).slice(0, 400));
  });
  page.on('pageerror', (e) => consoleErrors.push(('Uncaught ' + (e?.message || e)).slice(0, 300)));

  const steps = [];
  let outcome = 'pass';
  const started = Date.now();
  const runTag = newRunTag();
  const vars = { ...testVars(runTag), runTag, ...bookingSlot(), ...(tc.vars || {}) };
  let actionSince = 0;
  const shots = [];
  const shot = (label) => {
    const file = `${tc.id}-${platform}-${String(steps.length).padStart(2, '0')}-${label}`.replace(/[^\w.-]+/g, '_').slice(0, 120) + '.png';
    // not awaited: the next step starts while the screenshot is written (all are awaited before the context closes)
    shots.push(page.screenshot({ path: path.join(shotDir, file) }).catch(() => {}));
    return file;
  };

  const stopCast = await startScreencast(ctx, page, deviceName, live);
  try {
    fs.mkdirSync(shotDir, { recursive: true });
    for (const raw of tc.steps || []) {
      if (signal?.aborted) { outcome = 'skipped'; break; }
      const s = interpolate(raw, vars);
      if (stepSkipped(s)) continue;
      const since = calls.length;
      const errSince = consoleErrors.length;
      const rec = { name: s.name || describe(s), assertions: [] };
      steps.push(rec);
      live({ kind: 'step', step: rec.name, index: steps.length, total: tc.steps.length, url: page.url(), device: deviceName || 'Desktop Chrome', handoff: s.action === 'handoff' ? s.text : undefined });
      const t0 = Date.now();
      // checks look at the calls since the last action, so "click Checkout" then "expectCall …" sees the click's calls
      const isCheck = /^expect/.test(s.action);
      if (!isCheck) actionSince = since;
      try {
        await act(page, s, base, calls, isCheck ? actionSince : since);
        rec.assertions.push({ ok: true, message: describe(s) });
      } catch (e) {
        if (s.optional) { rec.assertions.push({ ok: true, message: `${describe(s)} (optional, not there)` }); rec.ms = Date.now() - t0; rec.outcome = 'pass'; continue; }
        if (e.code === 'BASIC_AUTH') {
          rec.outcome = 'skipped';
          rec.reason = user
            ? `${new URL(base).host} rejected the Basic auth credentials (SR_HTTP_USER_${env.toUpperCase()} / E2E_HTTP_USER)`
            : `${new URL(base).host} needs Basic auth: set SR_HTTP_USER_${env.toUpperCase()} / SR_HTTP_PASSWORD_${env.toUpperCase()} in the server's environment`;
          outcome = 'skipped';
          break;
        }
        rec.assertions.push({ ok: false, message: String(e?.message || e).split('\n')[0].slice(0, 400) });
      }
      // calls to the app's own services that failed during this step
      if (tc.failOnApiErrors !== false) {
        const bad = calls.slice(since).filter((c) => c.host === baseHost && (c.status === 'FAILED' || c.status >= 500 || (c.status >= 400 && !s.allowApiStatus?.includes(c.status))));
        for (const c of bad) rec.assertions.push({ ok: false, message: `API ${c.method} ${c.url.split('?')[0]} → ${c.status}${c.error ? ' ' + c.error : ''}` });
      }
      if (tc.failOnConsoleErrors !== false) {
        for (const err of consoleErrors.slice(errSince)) rec.assertions.push({ ok: false, message: `console: ${err}` });
      }
      rec.ms = Date.now() - t0;
      rec.calls = calls.slice(since).slice(0, 60);
      rec.shot = shot(rec.name);
      rec.outcome = rec.assertions.every((a) => a.ok) ? 'pass' : 'fail';
      if (rec.outcome === 'fail') { outcome = 'fail'; break; }
    }
  } catch (e) {
    outcome = 'error';
    steps.push({ name: 'browser', outcome: 'error', reason: String(e?.message || e).split('\n')[0], assertions: [] });
  } finally {
    // the throttle can drop the last screencast frame: send the end state so the live screen freezes on it
    const end = await page.screenshot({ type: 'jpeg', quality: 50 }).catch(() => null);
    if (end) live({ kind: 'frame', data: end.toString('base64'), url: page.url(), final: true });
    await Promise.all(shots);
    await stopCast();
    await ctx.close().catch(() => {});
  }
  return { outcome, ms: Date.now() - started, steps, device: deviceName || 'Desktop Chrome' };
}

/** Visible validation messages on the page ("Invalid address", "Required", …). */
async function formErrors(page) {
  return page.evaluate(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    const out = [...document.querySelectorAll('body *')]
      .filter((e) => e.childElementCount === 0 && vis(e) && /^(invalid\b|.*\brequired\b|please (enter|select)|.*\bis not valid)/i.test(e.textContent.trim()) && e.textContent.trim().length < 80)
      .map((e) => e.textContent.trim());
    return [...new Set(out)].slice(0, 5);
  }).catch(() => []);
}

/** Path plus query keys. Values are dropped (they can hold emails or tracking payloads) except plain numbers such as orderId. */
function maskQuery(full) {
  const u = new URL(full);
  const q = [...u.searchParams].map(([k, v]) => `${k}=${/^\d{1,12}$/.test(v) ? v : '*'}`).join('&');
  return u.pathname + (q ? '?' + q : '');
}

function describe(s) {
  const target = s.text ? `"${s.text}"` : s.selector || s.path || s.url || '';
  return `${s.action} ${target}`.trim();
}

// rame reaches into an iframe, e.g. the Braintree card fields: { frame: 'iframe[name=braintree-hosted-field-number]', selector: 'input' }
const locate = (page, s) => {
  const root = s.frame ? page.frameLocator(s.frame) : page;
  return (s.selector ? root.locator(s.selector) : root.getByText(s.text, { exact: !!s.exact })).first();
};

async function act(page, s, base, calls, since) {
  const timeout = s.timeoutMs || 20_000;
  switch (s.action) {
    case 'goto': {
      let res;
      try {
        res = await page.goto(new URL(s.path || '/', base).toString(), { waitUntil: s.waitUntil || 'domcontentloaded', timeout: timeout * 2 });
      } catch (e) {
        if (/ERR_INVALID_AUTH_CREDENTIALS/.test(e.message)) throw Object.assign(new Error('basic auth'), { code: 'BASIC_AUTH' });
        throw e;
      }
      if (res?.status() === 401 && /authorization required/i.test(await res.text().catch(() => ''))) throw Object.assign(new Error('basic auth'), { code: 'BASIC_AUTH' });
      if (res && res.status() >= 400) throw new Error(`page answered HTTP ${res.status()}`);
      return;
    }
    case 'waitFor':
    case 'expectVisible': return locate(page, s).waitFor({ state: 'visible', timeout });
    case 'expectHidden': return locate(page, s).waitFor({ state: 'hidden', timeout });
    case 'expectText': {
      const loc = s.selector ? page.locator(s.selector).first() : page.locator('body');
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if ((await loc.innerText().catch(() => '')).includes(s.text)) return;
        await page.waitForTimeout(250);
      }
      throw new Error(`text "${s.text}" not found${s.selector ? ' in ' + s.selector : ''}`);
    }
    case 'expectCount': {
      const n = await page.locator(s.selector).count();
      if (n < (s.min ?? 1)) throw new Error(`${s.selector}: ${n} found, expected at least ${s.min ?? 1}`);
      return;
    }
    case 'click': {
      await locate(page, s).click({ timeout });
      if (!s.pays) return;
      // a pay button that the form blocks makes no call: report the form's own messages at once instead of timing out later
      // and a pay call the server refuses (e.g. 400 "already have an active booking") fails here with the popup's text
      const end = Date.now() + 2500;
      let call;
      while (Date.now() < end && !call) {
        call = calls.slice(since).find((c) => c.method === 'POST' && /\/ms-(orders|payments)\//.test(c.url));
        if (!call) await page.waitForTimeout(150);
      }
      if (!call) {
        const errs = await formErrors(page);
        if (errs.length) throw new Error(`the form blocked payment: ${errs.join(' · ')}`);
        return;
      }
      if (typeof call.status === 'number' && call.status >= 400) {
        await page.waitForTimeout(600);
        const popup = await page.locator('.modal.show, [role=dialog]').first().innerText({ timeout: 1500 }).catch(() => '');
        throw new Error(`payment refused: ${call.method} ${call.url.split('?')[0]} → ${call.status}${popup ? ' — ' + popup.replace(/\s+/g, ' ').trim().slice(0, 200) : ''}`);
      }
      return;
    }
    // inside a frame, type key by key: hosted card fields format as you type and ignore a pasted value
    case 'fill': return s.frame ? locate(page, s).pressSequentially(stepValue(s), { timeout, delay: 30 }) : locate(page, s).fill(stepValue(s), { timeout });
    case 'press': return page.keyboard.press(s.key);
    case 'wait': return page.waitForTimeout(Math.min(s.ms || 500, 10_000));
    case 'expectCall': {
      const re = new RegExp(s.url);
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const hit = calls.slice(s.anyTime ? 0 : since).find((c) => re.test(c.url) && (!s.method || c.method === s.method.toUpperCase()));
        if (hit) {
          const want = s.status ?? 'ok';
          const good = want === 'ok' ? typeof hit.status === 'number' && hit.status < 400 : hit.status === want;
          if (!good) throw new Error(`${hit.method} ${hit.url.split('?')[0]} → ${hit.status} (expected ${want})`);
          return;
        }
        await page.waitForTimeout(200);
      }
      throw new Error(`expected a call matching ${s.url} — never made`);
    }
    case 'expectUrl': {
      const re = new RegExp(s.url);
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (re.test(page.url())) return; await page.waitForTimeout(250); }
      throw new Error(`page is ${page.url()}, expected ${s.url}`);
    }
    case 'handoff': {
      // a person does this part (e.g. enters a test card and pays): wait until the page leaves the URL it is on
      const leave = new RegExp(s.untilUrlNot || escapeRe(new URL(page.url()).pathname));
      const end = Date.now() + (s.timeoutMs || 10 * 60_000);
      while (Date.now() < end) { if (!leave.test(page.url())) return page.waitForTimeout(3000); await page.waitForTimeout(500); }
      throw new Error(`waited ${Math.round((s.timeoutMs || 600_000) / 60000)} min: nobody finished "${s.text || 'the manual step'}"`);
    }
    default: throw new Error(`unknown action "${s.action}"`);
  }
}

const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
