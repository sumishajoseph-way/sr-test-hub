import path from 'node:path';
import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { allCases, saveRun, runDir, summaryOf } from './store.js';
import { runApiCase } from './lanes/api.js';
import { openBrowser, runWebCase } from './lanes/web.js';
import { runAppCase } from './lanes/app.js';
import { interpolate } from './jsonpath.js';
import { checkAll } from './assert.js';
import { usesTestCard } from './redact.js';
import { sheetConfigured, writeRunToSheet } from './gsheet.js';

export const events = new EventEmitter();
events.setMaxListeners(200);
const active = new Map(); // runId -> { run, controller }

const OUTCOMES = ['pass', 'fail', 'parity', 'error', 'skipped'];

function newId() {
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Everything that can be run: the case files. */
export function catalog() {
  // browser cases run in desktop Chrome only; App cases run in the real app on the phone (android)
  const plats = (c) => (c.type === 'web' ? ['web'] : c.type === 'app' ? ['android'] : c.platforms || ['web', 'ios', 'android']);
  return [...allCases().map((c) => ({ ...c, type: c.type || 'api', platforms: plats(c) }))];
}

/**
 * opts: { ids?, suites?, tags?, types?, env, legacyEnv, parity, platforms, headed, readOnly, label, triggeredBy }
 */
export function startRun(opts) {
  if (!config.environments[opts.env]) throw new Error(`unknown environment "${opts.env}"`);
  if (opts.parity && opts.legacyEnv && !config.environments[opts.legacyEnv]) throw new Error(`unknown legacy environment "${opts.legacyEnv}"`);
  const platforms = (opts.platforms?.length ? opts.platforms : ['web', 'ios', 'android']).filter((p) => ['web', 'ios', 'android'].includes(p));

  const pool = catalog().filter((c) =>
    c.type !== 'manual' // imported manual cases are a backlog to automate, never run
    && (!opts.ids?.length || opts.ids.includes(c.id))
    && (!opts.suites?.length || opts.suites.includes(c.suite))
    && (!opts.types?.length || opts.types.includes(c.type))
    && (!opts.tags?.length || opts.tags.some((t) => c.tags?.includes(t))));

  const items = [];
  for (const c of pool) {
    const plats = c.platforms.filter((p) => platforms.includes(p));
    for (const p of plats) items.push({ key: `${c.id}@${p}`, caseId: c.id, name: c.name, suite: c.suite, type: c.type, platform: p, jira: c.jira || null, tags: c.tags || [], status: 'queued' });
  }
  if (!items.length) throw new Error('nothing matches that selection');

  const run = {
    id: newId(), status: 'running', env: opts.env, legacyEnv: opts.parity ? opts.legacyEnv || 'staging' : null, parity: !!opts.parity,
    platforms, headed: !!opts.headed, readOnly: opts.readOnly !== false, label: String(opts.label || '').slice(0, 120),
    triggeredBy: String(opts.triggeredBy || 'local').slice(0, 80), startedAt: new Date().toISOString(), finishedAt: null,
    counts: Object.fromEntries(OUTCOMES.map((o) => [o, 0])), items,
  };
  const controller = new AbortController();
  active.set(run.id, { run, controller });
  saveRun(run);
  events.emit('run', summaryOf(run));
  execute(run, pool, controller.signal).catch((e) => {
    run.status = 'error';
    run.error = String(e?.message || e);
    finish(run);
  });
  return run;
}

export function cancelRun(id) {
  const a = active.get(id);
  if (!a) return false;
  a.controller.abort();
  return true;
}

export const activeRun = (id) => active.get(id)?.run;

async function pooled(items, limit, worker) {
  let i = 0;
  const next = async () => { while (i < items.length) { const it = items[i++]; await worker(it); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
}

async function execute(run, pool, signal) {
  const byId = new Map(pool.map((c) => [c.id, c]));
  const apiItems = run.items.filter((i) => i.type === 'api');
  const webItems = run.items.filter((i) => i.type === 'web');
  const appItems = run.items.filter((i) => i.type === 'app');
  const shotDir = runDir(run.id);
  let lastSave = 0;
  const persist = (force) => { if (force || Date.now() - lastSave > 800) { lastSave = Date.now(); saveRun(run); } };

  const runItem = async (item, fn) => {
    if (signal.aborted) { item.status = 'done'; item.outcome = 'skipped'; item.reason = 'cancelled'; run.counts.skipped++; return; }
    item.status = 'running';
    item.startedAt = Date.now();
    events.emit('item', { runId: run.id, item: light(item) });
    const envCfg = config.environments[run.env] || {};
    if (usesTestCard(byId.get(item.caseId)) && (run.env === 'prod' || envCfg.allowWrites === false || envCfg.anonymousOnly)) {
      item.status = 'done'; item.outcome = 'skipped'; item.reason = `pays with a test card: not run on ${run.env}`; run.counts.skipped++;
      events.emit('item', { runId: run.id, item: light(item) });
      return;
    }
    try {
      Object.assign(item, await fn(byId.get(item.caseId)));
    } catch (e) {
      item.outcome = 'error';
      item.reason = String(e?.message || e).split('\n')[0];
    }
    // a lane that skips puts its reason on a step: lift it to the item so the list says why, not just "skipped"
    if (item.outcome === 'skipped' && !item.reason) item.reason = item.steps?.find((s) => s.reason)?.reason || '';
    const db =pendingDbCheck(byId.get(item.caseId), item, run.env);
    if (db) item.db = db;
    item.status = 'done';
    run.counts[item.outcome] = (run.counts[item.outcome] || 0) + 1;
    events.emit('item', { runId: run.id, item: light(item) });
    events.emit('run', summaryOf(run));
    persist();
  };

  let browser;
  const lanes = [
    pooled(apiItems, config.apiConcurrency, (item) => runItem(item, (tc) => runApiCase(tc, { env: run.env, legacyEnv: run.legacyEnv, platform: item.platform, parity: run.parity, signal, live: liveFor(run, item) }))),
    (async () => {
      if (!webItems.length) return;
      // a case with a "handoff" step needs a person to type into the page, so Chrome opens as a real window
      const needsPerson = webItems.some((i) => byId.get(i.caseId)?.steps?.some((s) => s.action === 'handoff'));
      try { browser = await openBrowser({ headed: run.headed || needsPerson }); } catch (e) {
        for (const item of webItems) { item.status = 'done'; item.outcome = 'error'; item.reason = e.message; run.counts.error++; }
        return;
      }
      await pooled(webItems, Math.max(2, config.webConcurrency * 3), (item) => runItem(item, (tc) => runWebCase(tc, { browser, env: run.env, platform: item.platform, shotDir, signal, live: liveFor(run, item) })));
    })(),
    // App cases drive the real app on the one connected phone: one at a time
    pooled(appItems, 1, (item) => runItem(item, (tc) => runAppCase(tc, { env: run.env, shotDir, signal, live: liveFor(run, item) }))),
  ];
  await Promise.all(lanes);
  await browser?.close().catch(() => {});
  run.status = signal.aborted ? 'cancelled' : 'done';
  finish(run);
}

/**
 * A case's "dbCheck" ({ sql, expect, env? }) is not run by the hub: the hub has no database access.
 * It is stored on the item as "pending" with the query filled in ({{since}} = case start, UTC, as the DB stores it),
 * and the Way Test Station (read-only) runs it; the rows are posted back to /api/runs/:id/items/:key/db and checked here.
 */
function pendingDbCheck(tc, item, env) {
  if (!tc?.dbCheck || item.outcome !== 'pass') return null;
  const utc = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const since = utc(item.startedAt - 60_000);
  const until = utc(item.startedAt + (item.ms || 0) + 60_000);
  return {
    status: 'pending',
    env: tc.dbCheck.env || config.environments[env]?.dbEnv || env,
    sql: interpolate(tc.dbCheck.sql, { ...(tc.vars || {}), since, until }),
    expect: tc.dbCheck.expect || [],
    note: tc.dbCheck.note,
  };
}

/** Takes the rows the Way Test Station returned for an item's DB check and records the verdict. */
export function recordDbCheck(run, item, rows) {
  if (!item.db) return { error: 'this item has no DB check' };
  if (!Array.isArray(rows)) return { error: 'rows must be an array' };
  const first = rows[0];
  const assertions = first ? checkAll(first, item.db.expect) : [{ ok: false, message: 'no row found' }];
  Object.assign(item.db, { status: assertions.every((a) => a.ok) ? 'pass' : 'fail', checkedAt: new Date().toISOString(), rows: rows.slice(0, 5), assertions });
  saveRun(run);
  events.emit('item', { runId: run.id, item: light(item) });
  return item.db;
}

/** Live screen events (browser frames, app calls). Not stored: only for whoever is watching the dashboard. */
const liveFor = (run, item) => (payload) => {
  if (events.listenerCount('live')) events.emit('live', { runId: run.id, key: item.key, name: item.name, platform: item.platform, type: item.type, ...payload });
};

function finish(run) {
  run.finishedAt = new Date().toISOString();
  saveRun(run);
  active.delete(run.id);
  events.emit('run', summaryOf(run));
  if (sheetConfigured()) syncSheet(run);
}

/** Writes the run's results to the team Google Sheet (Result, Trace ID, Root cause). Never fails the run itself. */
export async function syncSheet(run) {
  try {
    const caseById = new Map(allCases().map((c) => [c.id, c]));
    run.sheet = { status: 'ok', ...(await writeRunToSheet(run, caseById, firstFailure)), at: new Date().toISOString() };
  } catch (e) {
    run.sheet = { status: 'error', error: String(e?.message || e).slice(0, 300), at: new Date().toISOString() };
  }
  saveRun(run);
  events.emit('run', summaryOf(run));
  return run.sheet;
}

/** What the live view needs per item (full detail is fetched on click). */
export const light = (i) => ({ key: i.key, caseId: i.caseId, name: i.name, suite: i.suite, type: i.type, platform: i.platform, status: i.status, outcome: i.outcome, reason: i.reason || firstFailure(i), ms: i.ms, jira: i.jira, db: i.db?.status, parityVerdict: parityVerdict(i) });

export function firstFailure(i) {
  for (const s of i.steps || []) {
    if (s.reason) return `${s.name}: ${s.reason}`;
    const bad = s.assertions?.find((a) => !a.ok);
    if (bad) return `${s.name}: ${bad.message}`;
    if (s.parity?.verdict === 'diff') {
      const c = s.parity.counts || {};
      return `${s.name}: parity — ${s.parity.note || `${c.missing || 0} missing, ${c.nulled || 0} nulled, ${c.different || 0} type changes`}`;
    }
  }
  return '';
}

function parityVerdict(i) {
  const v = (i.steps || []).map((s) => s.parity?.verdict).filter(Boolean);
  if (!v.length) return null;
  return v.includes('diff') ? 'diff' : v.every((x) => x === 'match') ? 'match' : 'partial';
}
