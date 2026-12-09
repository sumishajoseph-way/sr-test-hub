import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from './config.js';
import { loadSuites, saveCase, deleteCase, listRuns, loadRun, runDir, summaryOf, markInterruptedRuns } from './store.js';
import { catalog, startRun, cancelRun, activeRun, events, light, firstFailure, recordDbCheck, syncSheet } from './runner.js';
import { toJUnit } from './junit.js';
import { parseUpload, templateXlsx } from './import-cases.js';
import { sheetConfigured } from './gsheet.js';
import { listFixes, applyHere, openPr } from './fixes.js';
import { pickDevice, listDevices, avdInfo, freeDiskGb, startEmulator, stopEmulator, input, watchScreen, streamVideo } from './android.js';

const PUBLIC = path.join(ROOT, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.log': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
};

const send = (res, status, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

async function readRaw(req, max) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Object.assign(new Error(`file is over ${Math.round(max / 1048576)} MB`), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Blocks cross-site form posts / DNS rebinding against the local server. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function serveFile(res, base, rel) {
  const file = path.resolve(base, rel);
  if (!file.startsWith(path.resolve(base) + path.sep) && file !== path.resolve(base)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => (err ? send(res, 404, { error: 'not found' }) : send(res, 200, buf, TYPES[path.extname(file)] || 'application/octet-stream')));
}

const user = (req) => String(req.headers['x-forwarded-user'] || req.headers['x-auth-request-email'] || '').slice(0, 80);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'cross-origin request refused' });

    if (p === '/api/meta' && req.method === 'GET') {
      return send(res, 200, {
        environments: Object.fromEntries(Object.entries(config.environments).map(([k, v]) => [k, { label: v.label, kind: v.kind, baseUrl: v.baseUrl, allowWrites: v.allowWrites }])),
        clients: Object.fromEntries(Object.entries(config.clients).map(([k, v]) => [k, { label: v.label }])),
        tokens: Object.keys(process.env).filter((k) => k.startsWith('SR_TOKEN_') && process.env[k]).map((k) => k.replace('SR_TOKEN_', '').toLowerCase()),
        user: user(req) || null,
      });
    }
    if (p === '/api/catalog' && req.method === 'GET') {
      const suites = loadSuites();
      return send(res, 200, { suites: suites.map(({ cases, ...s }) => ({ ...s, count: cases.length })), items: catalog() });
    }
    if (p === '/api/cases' && req.method === 'POST') {
      const body = await readJson(req);
      const r = saveCase(body.case, body.previousId);
      return send(res, r.errors ? 400 : 200, r);
    }
    // Excel / CSV upload of test cases: preview first (save=0), then save=1 writes the valid ones
    if (p === '/api/cases/template.xlsx' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="sr-test-cases-template.xlsx"', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      return res.end(templateXlsx());
    }
    if (p === '/api/cases/import' && req.method === 'POST') {
      const buf = await readRaw(req, 5 * 1024 * 1024);
      const parsed = parseUpload(buf, String(req.headers['x-file-name'] || ''));
      if (url.searchParams.get('save') !== '1') return send(res, 200, parsed);
      const saved = [];
      const failed = [];
      for (const c of parsed.cases) {
        if (c.errors.length) { failed.push({ id: c.case.id, errors: c.errors }); continue; }
        const r = saveCase(c.case, c.exists ? c.case.id : undefined);
        if (r.errors) failed.push({ id: c.case.id, errors: r.errors }); else saved.push(c.case.id);
      }
      return send(res, failed.length && !saved.length ? 400 : 200, { saved, failed, errors: parsed.errors });
    }
    const caseMatch = p.match(/^\/api\/cases\/([\w.-]+)$/);
    if (caseMatch && req.method === 'DELETE') return send(res, deleteCase(caseMatch[1]) ? 200 : 404, {});

    // Suggested fixes (written by Claude into fixes/): show, apply to this hub, or open a draft PR with the local gh login
    if (p === '/api/fixes' && req.method === 'GET') return send(res, 200, listFixes(url.searchParams.get('case') || undefined));
    const fixMatch = p.match(/^\/api\/fixes\/([\w.-]+)\/(pr|apply)$/);
    if (fixMatch && req.method === 'POST') {
      if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) return send(res, 403, { error: 'fixes can only be applied or raised from a hub running on your own machine' });
      const body = await readJson(req);
      return send(res, 200, fixMatch[2] === 'pr' ? await openPr(fixMatch[1], { jira: body.jira, by: user(req) || undefined }) : await applyHere(fixMatch[1]));
    }

    // DB checks waiting for the Way Test Station (run by Claude through the read-only connector)
    if (p === '/api/db-checks' && req.method === 'GET') {
      const out = [];
      for (const s of listRuns(20)) {
        const run = activeRun(s.id) || loadRun(s.id);
        for (const i of run?.items || []) if (i.db?.status === 'pending') out.push({ runId: run.id, key: i.key, name: i.name, platform: i.platform, env: i.db.env, sql: i.db.sql, expect: i.db.expect });
      }
      return send(res, 200, out);
    }
    if (p === '/api/runs' && req.method === 'GET') return send(res, 200, listRuns(Number(url.searchParams.get('limit')) || 50));
    if (p === '/api/runs' && req.method === 'POST') {
      const body = await readJson(req);
      const run = startRun({ ...body, triggeredBy: user(req) || body.triggeredBy || 'local' });
      return send(res, 201, summaryOf(run));
    }
    const runMatch = p.match(/^\/api\/runs\/([\w-]+)(\/.*)?$/);
    if (runMatch) {
      const [, id, rest = ''] = runMatch;
      const run = activeRun(id) || loadRun(id);
      if (!run) return send(res, 404, { error: 'run not found' });
      if (rest === '' && req.method === 'GET') return send(res, 200, { ...summaryOf(run), headed: run.headed, readOnly: run.readOnly, items: run.items.map(light) });
      if (rest === '/cancel' && req.method === 'POST') return send(res, cancelRun(id) ? 200 : 409, {});
      if (rest === '/sheet' && req.method === 'POST') {
        if (!sheetConfigured()) return send(res, 400, { error: 'Google Sheet not set up: add SR_RESULTS_SHEET_ID and GOOGLE_SA_KEY_FILE to .env (see README)' });
        if (run.status === 'running') return send(res, 409, { error: 'wait for the run to finish' });
        return send(res, 200, await syncSheet(run));
      }
      const itemMatch = rest.match(/^\/items\/(.+)$/);
      if (itemMatch && req.method === 'GET') {
        const item = run.items.find((i) => i.key === decodeURIComponent(itemMatch[1]));
        return item ? send(res, 200, item) : send(res, 404, { error: 'item not found' });
      }
      const dbMatch = rest.match(/^\/items\/(.+)\/db$/);
      if (dbMatch && req.method === 'POST') {
        const item = run.items.find((i) => i.key === decodeURIComponent(dbMatch[1]));
        if (!item) return send(res, 404, { error: 'item not found' });
        const r = recordDbCheck(run, item, (await readJson(req)).rows);
        return send(res, r.error ? 400 : 200, r);
      }
      if (rest === '/junit.xml') return send(res, 200, toJUnit(run, firstFailure), 'application/xml; charset=utf-8');
      if (rest === '/report.json') return send(res, 200, run);
      const fileMatch = rest.match(/^\/files\/(.+)$/);
      if (fileMatch) return serveFile(res, runDir(id), decodeURIComponent(fileMatch[1]));
    }

    // Android device: status, live screen (an <img> keeps it as a stream), taps and keys from the dashboard
    if (p === '/api/android' && req.method === 'GET') {
      const [{ device, reason }, list] = await Promise.all([pickDevice(), listDevices()]);
      return send(res, 200, { device, reason: reason || null, devices: list.devices, adb: list.adb, avd: avdInfo(), freeDiskGb: freeDiskGb() });
    }
    if (p === '/api/android/emulator' && req.method === 'POST') return send(res, 200, await startEmulator());
    if (p === '/api/android/emulator' && req.method === 'DELETE') { await stopEmulator(); return send(res, 200, {}); }
    if (p === '/api/android/input' && req.method === 'POST') {
      const b = await readJson(req);
      await input(b.kind, b);
      return send(res, 200, {});
    }
    if (p === '/api/android/video' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'video/h264', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      return streamVideo(req, res);
    }
    if (p === '/api/android/screen' && req.method === 'GET') {
      const B = 'srhubframe';
      res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${B}`, 'Cache-Control': 'no-store', Connection: 'keep-alive', ...SECURITY_HEADERS });
      const stop = watchScreen(({ png }) => {
        if (res.writableLength > 4_000_000) return; // slow viewer: skip frames
        res.write(`--${B}\r\nContent-Type: image/png\r\nContent-Length: ${png.length}\r\n\r\n`);
        res.write(png);
        res.write('\r\n');
      });
      req.on('close', stop);
      return;
    }

    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...SECURITY_HEADERS });
      res.write('retry: 2000\n\n');
      const onRun = (r) => res.write(`event: run\ndata: ${JSON.stringify(r)}\n\n`);
      const onItem = (r) => res.write(`event: item\ndata: ${JSON.stringify(r)}\n\n`);
      // live frames are dropped for a slow client instead of queueing up in memory
      const onLive = (r) => { if (r.kind !== 'frame' || res.writableLength < 2_000_000) res.write(`event: live\ndata: ${JSON.stringify(r)}\n\n`); };
      events.on('run', onRun);
      events.on('item', onItem);
      events.on('live', onLive);
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      req.on('close', () => { clearInterval(ping); events.off('run', onRun); events.off('item', onItem); events.off('live', onLive); });
      return;
    }

    if (req.method === 'GET') return serveFile(res, PUBLIC, p === '/' ? 'index.html' : p.slice(1));
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e.status || 500, { error: String(e.message || e) });
  }
});

markInterruptedRuns();
server.listen(config.port, config.host, () => {
  console.log(`SR Test Hub on http://${config.host}:${config.port}`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) {
    console.warn('WARNING: listening beyond localhost. Put this behind SSO (oauth2-proxy / Cloudflare Access) before sharing it.');
  }
});
