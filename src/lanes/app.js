import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { interpolate } from '../jsonpath.js';
import { stepValue, testVars, newRunTag, bookingSlot, stepSkipped } from '../redact.js';
import { adbPath, pickDevice, adbRun, wake } from '../android.js';

/**
 * App cases ("type": "app"): drive the real Way Android app on the connected phone (adb: taps, typing, keys) and
 * check the API calls the app itself makes. The calls come from the app's OkHttp log (debug builds such as
 * dev.way.com log every request and response), so they are exactly what the app sent and got back.
 *
 * Privacy: only method, path, query keys (not values: they hold the user's location), status and time are kept.
 * Headers (the user's token) and bodies are never read or stored.
 */

const SPACE = /\s+/;

/** Streams the OkHttp log of the device and pairs "--> GET url" with "<-- 200 url (Nms)". */
function captureCalls(serial, live) {
  const calls = [];
  const pending = new Map(); // tid|path -> call
  let id = 0;
  const proc = spawn(adbPath(), ['-s', serial, 'logcat', '-v', 'threadtime', '-T', '1', 'OkHttp:I', '*:S'], { windowsHide: true });
  let buf = '';
  const lastByTid = new Map();
  const short = (u) => {
    try {
      const x = new URL(u);
      const keys = [...new Set([...x.searchParams.keys()])];
      // the signed-in user's id is in some paths (/users/123/…, User_123_img): masked before anything is kept
      const p = x.pathname.replace(/\/users\/\d+/gi, '/users/{userId}').replace(/User_\d+/g, 'User_{userId}');
      return { host: x.host, path: p, query: keys.length ? `?${keys.join('&')}` : '' };
    } catch { return { host: '', path: u, query: '' }; }
  };
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const m = line.indexOf(' OkHttp');
      if (m < 0) continue;
      const tid = line.split(SPACE)[3];
      const msg = line.slice(line.indexOf(':', m) + 1).trim();
      // with OkHttp header logging on, the response's trace id follows its "<--" line on the same thread
      const th = msg.match(/^(?:x-)?(?:b3-)?(?:trace|request|correlation)[-_]?id:\s*(\S+)$|^traceparent:\s*(\S+)$/i);
      if (th) { const c = lastByTid.get(tid); if (c && !c.traceId) c.traceId = (th[1] || th[2]).slice(0, 120); continue; }
      let r = msg.match(/^--> (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (https?:\/\/\S+)/);
      if (r) {
        const s = short(r[2]);
        const call = { id: ++id, method: r[1], host: s.host, path: s.path, query: s.query, status: 'pending', at: Date.now() };
        calls.push(call);
        pending.set(`${tid}|${s.path}`, call);
        live({ kind: 'call', id: call.id, step: '', method: call.method, path: call.path, env: s.host, status: 'pending' });
        continue;
      }
      r = msg.match(/^<-- (\d{3}) .*?(https?:\/\/\S+) \((\d+)ms/);
      const failed = !r && msg.match(/^<-- HTTP FAILED: (.*)/);
      if (r || failed) {
        let call;
        if (r) {
          const s = short(r[2]);
          call = pending.get(`${tid}|${s.path}`) || calls.find((c) => c.status === 'pending' && c.path === s.path);
          if (call) { call.status = Number(r[1]); call.ms = Number(r[3]); call.respHost = s.host; pending.delete(`${tid}|${s.path}`); lastByTid.set(tid, call); }
        } else {
          call = [...calls].reverse().find((c) => c.status === 'pending');
          if (call) { call.status = 'FAILED'; call.error = failed[1].slice(0, 200); }
        }
        if (call) {
          const bad = call.status === 'FAILED' || call.status >= 500;
          live({ kind: 'call', id: call.id, step: '', method: call.method, path: call.path, env: call.respHost || call.host, status: call.status === 'FAILED' ? 'ERR' : call.status, ms: call.ms, outcome: bad ? 'fail' : call.status >= 400 ? 'parity' : 'pass', preview: call.error });
        }
      }
    }
  });
  proc.on('error', () => {});
  return { calls, stop: () => proc.kill() };
}

/** The app's screen as a list of { text, desc, id, cx, cy } (uiautomator). */
// The last screen read. Each read costs ~2.2 s (Android's uiautomator), so a step may reuse the previous one when nothing
// was sent to the phone since (no tap, typing, key or launch) and it is under 4 s old.
const lastRead = { serial: '', at: 0, nodes: null, dirty: true };
const markDirty = () => { lastRead.dirty = true; };

async function screenNodes(serial, { reuse = false } = {}) {
  if (reuse && !lastRead.dirty && lastRead.serial === serial && Date.now() - lastRead.at < 4000 && lastRead.nodes) return lastRead.nodes;
  const read = await readScreen(serial);
  Object.assign(lastRead, { serial, at: Date.now(), nodes: read, dirty: false });
  return read;
}

/** A 4xx the case asks for on purpose (expectCall with "status": 400, e.g. an invalid promo) is not an error. */
const expectedStatus = (tc, c) => (tc.steps || []).some((s) => s.action === 'expectCall' && typeof s.status === 'number' && s.status === c.status && new RegExp(s.url).test(c.path));

async function readScreen(serial) {
  for (let i = 0; i < 6; i++) {
    const out = await adbRun(serial, ['exec-out', 'uiautomator', 'dump', '--compressed', '/dev/tty'], { timeout: 15_000 }).catch(() => '');
    const xml = String(out);
    if (!xml.includes('<hierarchy')) { await sleep(400 + i * 300); continue; } // 'Killed' / idle-state timeout: read again
    const nodes = [];
    for (const m of xml.matchAll(/<node [^>]*>/g)) {
      const a = (k) => (m[0].match(new RegExp(`${k}="([^"]*)"`)) || [])[1] || '';
      const b = a('bounds').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (!b) continue;
      const [x1, y1, x2, y2] = b.slice(1).map(Number);
      nodes.push({ text: unxml(a('text')), desc: unxml(a('content-desc')), id: a('resource-id'), cls: a('class'), checked: a('checked') === 'true', pkg: a('package'), cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2), w: x2 - x1, h: y2 - y1 });
    }
    return nodes;
  }
  return [];
}

const unxml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function find(nodes, s) {
  const want = String(s.text ?? s.desc ?? s.id ?? '');
  const hit = (n) => {
    if (s.idMatch) return new RegExp(s.idMatch).test(n.id);
    // match: a pattern for text that changes run to run, e.g. a time "\\d\\d:\\d\\d [AP]M" or a rating "^\\d\\.\\d\\(\\d+\\)$"
    if (s.match) return new RegExp(s.match).test(n.text || n.desc);
    // cls: the widget type, e.g. "EditText" for a text box whose hint text keeps changing
    if (s.cls) return n.cls.endsWith(s.cls) && (s.text === undefined || n.text.includes(s.text));
    const v = s.id ? n.id : s.desc ? n.desc : n.text || n.desc;
    return s.exact === false ? v.toLowerCase().includes(want.toLowerCase()) : v === want;
  };
  // maxY: only the upper part of the screen (e.g. calendar days, not the hour list below that reuses 5-9)
  // under: "Cancellation policy" → only text within ~2 lines below that label (not a sticky bar elsewhere on screen)
  const anchor = s.under ? nodes.find((n) => n.text === s.under || n.desc === s.under) : null;
  if (s.under && !anchor) return undefined;
  // row: "Check-out" → only the same line as that label (e.g. the check-out time next to it)
  const rowOf = s.row ? nodes.find((n) => n.text === s.row || n.desc === s.row) : null;
  if (s.row && !rowOf) return undefined;
  const all = nodes.filter((n) => n.w > 0 && n.h > 0 && (!s.maxY || n.cy <= s.maxY) && (!s.minY || n.cy >= s.minY)
    && (!anchor || (n.cy > anchor.cy && n.cy - anchor.cy < 220)) && (!rowOf || (n !== rowOf && Math.abs(n.cy - rowOf.cy) < 45))
    // checked: true / false → a switch, radio or checkbox in that state
    && (s.checked === undefined || n.checked === s.checked) && hit(n));
  return all.at(s.index || 0); // index -1 = the last match (e.g. the bottom "Checkout" button)
}

export async function runAppCase(tc, { env, shotDir, signal, live = () => {} }) {
  const started = Date.now();
  const pkg = tc.app?.[env] || config.environments[env]?.androidApp;
  const skip = (reason) => ({ outcome: 'skipped', ms: 0, steps: [{ name: 'app', outcome: 'skipped', reason, assertions: [] }] });
  if (!pkg) return skip(`no Android app build is set for ${env}: add "androidApp" (package name) to config/environments.json`);
  const { device, reason } = await pickDevice();
  if (!device) return skip(`no Android phone: ${reason}`);
  const serial = device.serial;
  const installed = await adbRun(serial, ['shell', 'pm', 'list', 'packages', pkg]).catch(() => '');
  if (!String(installed).split('\n').some((l) => l.trim() === `package:${pkg}`)) return skip(`${pkg} is not installed on ${device.model || serial}`);

  const envHosts = new Set([new URL(config.environments[env].baseUrl).host, ...(tc.appHosts || [])]);
  const otherEnvHosts = new Set(Object.entries(config.environments).filter(([k, v]) => k !== env && v.kind === 'rewrite').map(([, v]) => new URL(v.baseUrl).host).filter((h) => !envHosts.has(h)));
  let currentStep = '';
  const cap = captureCalls(serial, (ev) => live({ ...ev, step: ev.step || currentStep }));
  const steps = [];
  let outcome = 'pass';
  let actionSince = 0;
  const shots = [];
  // keep the screen on: a sleeping phone shows black and drops taps (KEYCODE_WAKEUP does nothing when it is on)
  await wake(serial);
  const keepAwake = setInterval(() => wake(serial), 15_000);
  // opt-in: with animations off the screen settles at once, so each screen read takes ~0.3 s instead of up to 10 s.
  // The phone's own values are put back when the case ends.
  const restoreAnimations = process.env.ANDROID_FAST_UI === '1' ? await animationsOff(serial) : async () => {};
  let vars = { ...testVars(newRunTag()), ...bookingSlot(), ...(tc.vars || {}) };
  fs.mkdirSync(shotDir, { recursive: true });
  await sleep(300); // let logcat attach before the first action

  const shot = async (label) => {
    const file = `${tc.id}-android-${String(steps.length).padStart(2, '0')}-${label}`.replace(/[^\w.-]+/g, '_').slice(0, 120) + '.png';
    const png = await adbRun(serial, ['exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 10_000 }).catch(() => null);
    if (png?.length > 100) { fs.writeFileSync(path.join(shotDir, file), png); return file; }
    return null;
  };

  // "retry": { "when": "already have an active booking", "times": 3 } runs the case again with new dates when the failure says so
  const retry = tc.retry || {};
  try {
   for (let attempt = 1; ; attempt++) {
    for (const raw of tc.steps || []) {
      if (signal?.aborted) { outcome = 'skipped'; break; }
      const s = interpolate(raw, vars);
      if (stepSkipped(s)) continue;
      const rec = { name: s.name || describe(s), assertions: [] };
      steps.push(rec);
      currentStep = rec.name;
      live({ kind: 'step', step: rec.name, index: steps.length, total: tc.steps.length, url: pkg, device: `${device.model || serial} · ${pkg}`, handoff: s.action === 'handoff' ? s.text : undefined });
      const since = cap.calls.length;
      // checks look at the calls made since the last action (launch/tap/…): that action is what made them
      const isCheck = s.action.startsWith('expect');
      if (!isCheck) actionSince = since;
      const t0 = Date.now();
      try {
        const r = await act(serial, pkg, s, cap.calls, isCheck ? actionSince : since, vars);
        rec.assertions.push({ ok: true, message: r?.note ? `Note: ${r.note}` : describe(s) });
        if (r?.note) rec.note = r.note;
      } catch (e) {
        if (s.optional) { rec.assertions.push({ ok: true, message: `${describe(s)} (optional, not there)` }); rec.ms = Date.now() - t0; rec.outcome = 'pass'; continue; }
        rec.assertions.push({ ok: false, message: String(e?.message || e).split('\n')[0].slice(0, 400) });
      }
      // give the calls this step started a moment to answer, then fail on the app's own failed calls
      await settle(cap.calls, since, 1200);
      if (tc.failOnApiErrors !== false) {
        for (const c of cap.calls.slice(since)) {
          const ours = envHosts.has(c.respHost || c.host) || /(^|\.)way\.com$/.test(c.host);
          // a request the app canceled itself (it moved on to another screen) is not a server failure
          const canceled = c.status === 'FAILED' && /\bCanceled\b/i.test(c.error || '');
          if (ours && !canceled && (c.status === 'FAILED' || (c.status >= 400 && !expectedStatus(tc, c)))) rec.assertions.push({ ok: false, message: `API ${c.method} ${c.path} → ${c.status}${c.error ? ' ' + c.error : ''}${c.traceId ? ' · trace ' + c.traceId : ''}` });
        }
      }
      // one build can serve several environments (dev.way.com → newdev or newqa): a run must test the one chosen
      const wrong = cap.calls.slice(since).map((c) => c.respHost || c.host).find((h) => otherEnvHosts.has(h));
      if (wrong) rec.assertions.push({ ok: false, message: `the app is calling ${wrong}, not ${[...envHosts][0]}: switch ${pkg}'s server to ${env} in the app, then run again` });
      rec.ms = Date.now() - t0;
      rec.calls = cap.calls.slice(since).slice(0, 80).map((c) => ({ method: c.method, url: c.path + c.query, host: c.respHost || c.host, status: c.status, ms: c.ms, traceId: c.traceId }));
      // screenshots are taken in the background so they don't slow the next step down
      const shotP = shot(rec.name).then((f) => { rec.shot = f; });
      shots.push(shotP);
      rec.outcome = rec.assertions.every((a) => a.ok) ? 'pass' : 'fail';
      if (rec.outcome === 'fail') { outcome = 'fail'; break; }
    }
    const why = steps.at(-1)?.assertions?.find((a) => !a.ok)?.message || '';
    if (outcome !== 'fail' || !retry.when || attempt >= (retry.times || 3) || !new RegExp(retry.when, 'i').test(why) || signal?.aborted) break;
    vars = { ...testVars(newRunTag()), ...bookingSlot(), ...(tc.vars || {}) };
    steps.push({ name: `Try ${attempt + 1}: new dates (${vars.inDay} → ${vars.outDay})`, outcome: 'pass', ms: 0, assertions: [{ ok: true, message: `attempt ${attempt} failed: ${why.slice(0, 200)}` }] });
    live({ kind: 'step', step: steps.at(-1).name, index: steps.length, total: tc.steps.length, url: pkg });
    outcome = 'pass';
   }
  } catch (e) {
    outcome = 'error';
    steps.push({ name: 'device', outcome: 'error', reason: String(e?.message || e).split('\n')[0], assertions: [] });
  } finally {
    clearInterval(keepAwake);
    await restoreAnimations();
    await Promise.all(shots);
    cap.stop();
  }
  return { outcome, ms: Date.now() - started, steps, device: `${device.model || serial} · ${pkg}` };
}

const ANIM_KEYS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'];
async function animationsOff(serial) {
  const before = {};
  for (const k of ANIM_KEYS) before[k] = String(await adbRun(serial, ['shell', 'settings', 'get', 'global', k]).catch(() => 'null')).trim();
  for (const k of ANIM_KEYS) await adbRun(serial, ['shell', 'settings', 'put', 'global', k, '0']).catch(() => {});
  return async () => {
    for (const k of ANIM_KEYS) {
      const v = before[k];
      await adbRun(serial, v && v !== 'null' ? ['shell', 'settings', 'put', 'global', k, v] : ['shell', 'settings', 'delete', 'global', k]).catch(() => {});
    }
  };
}

async function settle(calls, since, maxMs) {
  const end = Date.now() + maxMs;
  while (Date.now() < end && calls.slice(since).some((c) => c.status === 'pending')) await sleep(200);
}

function describe(s) {
  const target = s.cls && !s.text ? s.cls : s.secret ? `${s.secret} (hidden)` : s.text ?? s.desc ?? s.id ?? s.url ?? s.value ?? s.direction ?? '';
  return `${s.action} ${typeof target === 'string' && target ? `"${target}"` : target}`.trim();
}

// "$1,234.50" → 1234.5 ; "-$3.00" → -3 ; anything else → null
const amountOf = (t) => { const m = String(t || '').trim().match(/^(-)?\s*\$\s?([\d,]+(?:\.\d+)?)$/); return m ? (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, '')) : null; };
const near = (a, b) => Math.abs(a - b) < 0.005;

async function act(serial, pkg, s, calls, since, vars = {}) {
  // a call that does not show up is only a note now, so it is not worth a long wait; optional popups are quick to rule out
  const timeout = s.timeoutMs || (s.optional ? 2500 : s.action === 'expectCall' ? 8000 : 20_000);
  // anything sent to the phone changes the screen: the next read must be fresh
  const sh = (...a) => { markDirty(); return adbRun(serial, ['shell', ...a]); };
  switch (s.action) {
    case 'launch': {
      // The app is opened once and reused: if it is already open, go back to its Home screen (s.text) instead of
      // closing and restarting it. A restart happens only when Home can't be reached, when the case asks for it
      // ("fresh": true), or when APP_RELAUNCH=1 is set.
      const restart = s.fresh === true || process.env.APP_RELAUNCH === '1' || !s.text;
      const reused = !restart && await backToHome(serial, pkg, s.text, sh);
      if (!reused) {
        await sh('am', 'force-stop', pkg);
        await sh('monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1');
      }
      if (s.text) return act(serial, pkg, { ...s, action: 'expectScreen' }, calls, since);
      return sleep(s.ms || 1500);
    }
    case 'tap': {
      // an optional tap (a one-off popup) looks once; a normal tap keeps looking until the element shows up
      const end = Date.now() + (s.optional ? 0 : timeout);
      let first = true;
      let swipes = 0;
      do {
        const nodes = await screenNodes(serial, { reuse: first });
        // unlessScreen: "Total" → leave a toggle alone when it is already on (its state is kept between runs)
        if (s.unlessScreen && find(nodes, { text: s.unlessScreen })) return;
        const n = find(nodes, s);
        first = false;
        // scroll: n → swipe up (at most n times) until the element comes into view
        if (!n && swipes < (s.scroll || 0)) { swipes++; await sh('input', 'swipe', '540', '1700', '540', '900', '300'); await sleep(700); continue; }
        if (n) {
          // xAt: tap on the label's line but at this x (e.g. an unlabeled switch at the end of the row)
          await sh('input', 'tap', String(s.xAt ?? n.cx), String(n.cy));
          if (s.pays) return checkPayment(serial, calls, since);
          return sleep(s.after ?? 350);
        }
        // the debug build's network inspector (Chucker) can open on top of the app: step out of it
        if (/chucker/i.test(await topActivity(serial))) await sh('input', 'keyevent', 'KEYCODE_BACK');
        if (Date.now() < end) await sleep(250);
      } while (Date.now() < end);
      throw new Error(`nothing on screen matches ${describe(s).replace(/^tap /, '')}; the screen shows: ${await screenShows(serial)}`);
    }
    case 'type': {
      // clear: true → press the field's own clear (x) button first, if it shows: the app keeps the last search text
      // between launches. (Keyboard deletes are not used: the Samsung keyboard puts its pending word back.)
      if (s.clear) {
        const x = find(await screenNodes(serial), { desc: 'clear', exact: true });
        if (x) { await sh('input', 'tap', String(x.cx), String(x.cy)); await sleep(500); }
      }
      // clearAll: true → empty a field that has no clear button (e.g. a prefilled email): cursor to the end, then deletes
      if (s.clearAll) { await sh('input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(60).fill('KEYCODE_DEL')); await sleep(400); }
      return sh('input', 'text', stepValue(s).replace(/ /g, '%s').replace(/([()<>|;&*\\~"'$`])/g, '\\$1'));
    }
    case 'back': return sh('input', 'keyevent', 'KEYCODE_BACK').then(() => sleep(400));
    case 'enter': return sh('input', 'keyevent', 'KEYCODE_ENTER').then(() => sleep(800));
    case 'swipe': {
      // from/to: an exact, slow swipe, e.g. one notch of a wheel picker: { from: [621, 1680], to: [621, 1589] }
      if (s.from && s.to) return sh('input', 'swipe', ...[...s.from, ...s.to].map(String), String(s.ms || 600)).then(() => sleep(900));
      const up = (s.direction || 'up') === 'up';
      return sh('input', 'swipe', '540', up ? '1700' : '600', '540', up ? '600' : '1700', '300').then(() => sleep(800));
    }
    // a pause is for the screen to settle: the next read after it must be a fresh one, not the cached read from before
    case 'wait': markDirty(); return sleep(Math.min(s.ms || 500, 15_000));
    // saveAmount { near: "Total", var: "cardTotal" }: the $ amount on the same line as the label, kept as {{cardTotal}}
    case 'saveAmount': {
      const end = Date.now() + timeout;
      let first = true;
      while (Date.now() < end) {
        const nodes = await screenNodes(serial, { reuse: first });
        first = false;
        const label = find(nodes, { text: s.near, maxY: s.maxY, index: s.index });
        const amt = label && nodes.filter((n) => amountOf(n.text) !== null && Math.abs(n.cy - label.cy) < 60)
          .sort((a, b) => Math.abs(a.cx - label.cx) - Math.abs(b.cx - label.cx))[0];
        if (amt) { vars[s.var] = amountOf(amt.text); return; }
        await sleep(400);
      }
      throw new Error(`no $ amount next to "${s.near}" on screen`);
    }
    // expectAmounts { minY, maxY, check: "sum", equals: "{{cardTotal}}", min: 2 }: the $ amounts in that band, top to bottom.
    // check "sum": every amount but the last adds up to the last (subtotal + fees = total). equals: the last one is that amount.
    // exclude: row labels whose amounts are left out.
    case 'expectAmounts': {
      const end = Date.now() + timeout;
      let first = true;
      let why = '';
      while (Date.now() < end) {
        const all = await screenNodes(serial, { reuse: first });
        // to: "Total Payable" → the band is the 600 px above that label down to it, wherever the page is scrolled
        const toNode = s.to ? all.find((n) => n.text === s.to) : null;
        const lo = toNode ? toNode.cy - (s.span || 600) : s.minY, hi = toNode ? toNode.cy + 30 : s.maxY;
        const nodes = all.filter((n) => (!lo || n.cy >= lo) && (!hi || n.cy <= hi));
        first = false;
        if (s.to && !toNode) { why = `"${s.to}" is not on screen`; await sleep(500); continue; }
        // exclude: ["Pay at parking lot", …] drops the amounts on those rows (e.g. the split of a partly prepaid total)
        const skipY = (s.exclude || []).flatMap((t) => nodes.filter((n) => n.text === t).map((n) => n.cy));
        const amts = nodes.filter((n) => !skipY.some((y) => Math.abs(n.cy - y) < 60)).map((n) => ({ v: amountOf(n.text), y: n.cy })).filter((a) => a.v !== null).sort((a, b) => a.y - b.y).map((a) => a.v);
        const last = amts.at(-1);
        const parts = amts.slice(0, -1);
        if (amts.length < (s.min || 1)) why = `found ${amts.length} amount(s), expected at least ${s.min || 1}`;
        else if (s.check === 'sum' && !near(parts.reduce((a, b) => a + b, 0), last)) why = `${parts.map((v) => '$' + v.toFixed(2)).join(' + ')} = $${parts.reduce((a, b) => a + b, 0).toFixed(2)}, but the total shows $${last.toFixed(2)}`;
        else if (s.check === 'ascending' && amts.some((v, i) => i && v < amts[i - 1])) why = `not in ascending order: ${amts.map((v) => '$' + v.toFixed(2)).join(', ')}`;
        else if (s.equals !== undefined && s.equals !== '' && !near(last, Number(String(s.equals).replace(/[$,]/g, '')))) why = `shows $${last.toFixed(2)}, expected $${Number(String(s.equals).replace(/[$,]/g, '')).toFixed(2)}`;
        else if (s.lessThan !== undefined && s.lessThan !== '' && !(last < Number(String(s.lessThan).replace(/[$,]/g, '')) - 0.005)) why = `shows $${last.toFixed(2)}, expected less than $${Number(String(s.lessThan).replace(/[$,]/g, '')).toFixed(2)}`;
        else if (s.greaterThan !== undefined && !(last > Number(String(s.greaterThan).replace(/[$,]/g, '')) + 0.005)) why = `shows $${last.toFixed(2)}, expected more than $${Number(String(s.greaterThan).replace(/[$,]/g, '')).toFixed(2)}`;
        else return;
        await sleep(500);
      }
      throw new Error(why || 'no $ amounts on screen');
    }
    // saveText { idMatch | text | match …, var: "lotA" }: the text of the first match, kept as {{lotA}}
    case 'saveText': {
      const end = Date.now() + timeout;
      let first = true;
      while (Date.now() < end) {
        const n = find(await screenNodes(serial, { reuse: first }), s);
        first = false;
        // with a group in match (e.g. "^XXX-(\\d{4})$") only the group is kept
        if (n?.text) { vars[s.var] = (s.match && new RegExp(s.match).exec(n.text)?.[1]) || n.text; return; }
        await sleep(400);
      }
      throw new Error(`nothing on screen matches ${describe(s).replace(/^saveText /, '')}`);
    }
    case 'expectScreen': {
      const end = Date.now() + timeout;
      let first = true;
      let swipes = 0;
      // absent: true → passes once the text is not (or no longer) on screen
      if (s.absent) {
        while (Date.now() < end) {
          if (!find(await screenNodes(serial, { reuse: first }), { ...s, exact: s.exact ?? false })) return;
          first = false;
          await sleep(500);
        }
        throw new Error(`"${s.text ?? s.desc ?? s.match ?? s.idMatch ?? s.id}" is still on screen; the screen shows: ${await screenShows(serial)}`);
      }
      while (Date.now() < end) {
        if (find(await screenNodes(serial, { reuse: first }), { ...s, exact: s.exact ?? false })) return;
        first = false;
        if (swipes < (s.scroll || 0)) { swipes++; await sh('input', 'swipe', '540', '1700', '540', '900', '300'); await sleep(700); continue; }
        await sleep(500);
      }
      throw new Error(`"${s.text ?? s.desc ?? s.match ?? s.idMatch}" never appeared; the screen shows: ${await screenShows(serial)}`);
    }
    case 'handoff': {
      // a person does this part on the phone (e.g. adds a test card and taps Checkout): wait until `untilGone` leaves the screen
      const end = Date.now() + (s.timeoutMs || 10 * 60_000);
      while (Date.now() < end) {
        await sleep(1500);
        if (!find(await screenNodes(serial), { text: s.untilGone, exact: false })) return sleep(3000);
      }
      throw new Error(`waited ${Math.round((s.timeoutMs || 600_000) / 60000)} min: nobody finished "${s.text || 'the manual step'}"`);
    }
    case 'expectCall': {
      const re = new RegExp(s.url);
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const hit = calls.slice(s.anyTime ? 0 : since).find((c) => re.test(c.path) && (!s.method || c.method === s.method.toUpperCase()) && c.status !== 'pending');
        if (hit) {
          const want = s.status ?? 'ok';
          const good = want === 'ok' ? typeof hit.status === 'number' && hit.status < 400 : hit.status === want;
          if (!good) throw new Error(`${hit.method} ${hit.path} → ${hit.status} (expected ${want})`);
          if (s.maxMs && hit.ms > s.maxMs) throw new Error(`${hit.method} ${hit.path} took ${hit.ms} ms (max ${s.maxMs})`);
          return;
        }
        await sleep(250);
      }
      // not seeing a call is not a failure: the app may cache, batch or name it differently. Only errors fail.
      return { note: `the app did not call ${s.url}${s.method ? ' (' + s.method.toUpperCase() + ')' : ''} here: not checked` };
    }
    default: throw new Error(`unknown action "${s.action}"`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Bring the running app back to its Home screen (the screen that shows `homeText`) without restarting it:
 * open it if it is not in front (a normal start, not a restart), tap the Home tab when there is one, else press back
 * (closes sheets, dialogs and pages). Never presses back on Home itself, which would leave the app.
 * Returns false when Home was not reached, so the caller restarts the app.
 */
async function backToHome(serial, pkg, homeText, sh) {
  for (let i = 0; i < 10; i++) {
    const nodes = await screenNodes(serial);
    if (!nodes.some((n) => n.pkg === pkg)) {
      if (i > 0 && i % 3 === 0) return false; // it keeps leaving the app: restart instead
      await sh('monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1');
      await sleep(2000);
      continue;
    }
    if (find(nodes, { text: homeText, exact: false })) return true;
    const homeTab = nodes.find((n) => n.pkg === pkg && n.desc === 'Home' && n.cy > 1800);
    if (homeTab) { await sh('input', 'tap', String(homeTab.cx), String(homeTab.cy)); await sleep(1200); continue; }
    await sh('input', 'keyevent', 'KEYCODE_BACK');
    await sleep(800);
  }
  return false;
}

/** What the phone is showing, for failure messages: the first few texts from the top of the screen (title, search box, tabs). */
async function screenShows(serial) {
  const nodes = await screenNodes(serial).catch(() => []);
  // only the Way app's own screen: never quote another app (an incoming call, the notification shade) into results
  const own = nodes.filter((n) => /^(dev|staging|qa)?.?way.com$|.way.com$|^com.way./.test(n.pkg));
  if (!own.length) return 'another app is in front of the Way app (a call, the notification shade or a system dialog)';
  const texts = own.filter((n) => n.text && n.text.trim() && n.cy > 90 && n.w > 0 && n.h > 0).sort((a, b) => a.cy - b.cy).map((n) => n.text.trim().slice(0, 40));
  return [...new Set(texts)].slice(0, 4).join(' · ') || 'no text';
}

/** The activity in front, e.g. "dev.way.com/com.way.app.dashboard.view.activity.DashboardActivity". */
async function topActivity(serial) {
  const out = String(await adbRun(serial, ['shell', 'dumpsys', 'activity', 'activities']).catch(() => ''));
  return (out.match(/topResumedActivity=ActivityRecord\{\S+ \S+ (\S+)/) || [])[1] || '';
}

/** After a pay tap: wait for the checkout call; if the server refuses it, fail with what the app shows (its popup). */
async function checkPayment(serial, calls, since) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const c = calls.slice(since).find((x) => x.method === 'POST' && /\/ms-(orders|payments)\/.*checkout/.test(x.path) && x.status !== 'pending');
    if (c) {
      if (typeof c.status === 'number' && c.status < 400) return;
      await sleep(800);
      const texts = (await screenNodes(serial)).map((n) => n.text).filter((x) => x && x.length > 12).slice(0, 4).join(' · ');
      throw new Error(`payment refused: POST ${c.path} → ${c.status}${texts ? ' — ' + texts.slice(0, 220) : ''}`);
    }
    await sleep(250);
  }
  throw new Error('no checkout call within 20 s of pressing Checkout');
}
