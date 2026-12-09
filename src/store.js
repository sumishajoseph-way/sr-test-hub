import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/** Test cases live in cases/<suite>.json as { suite, description, cases: [...] }: reviewable in git like code. */

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/;
const PLATFORMS = ['web', 'ios', 'android'];
const safeFile = (suite) => suite.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();

export function loadSuites() {
  fs.mkdirSync(config.casesDir, { recursive: true });
  const suites = [];
  for (const f of fs.readdirSync(config.casesDir).filter((x) => x.endsWith('.json')).sort()) {
    const file = path.join(config.casesDir, f);
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      suites.push({ file: f, suite: doc.suite || f.replace(/\.json$/, ''), description: doc.description || '', cases: (doc.cases || []).map((c) => ({ ...c, suite: doc.suite || f.replace(/\.json$/, '') })) });
    } catch (e) {
      suites.push({ file: f, suite: f.replace(/\.json$/, ''), description: '', cases: [], error: `invalid JSON: ${e.message}` });
    }
  }
  return suites;
}

export const allCases = () => loadSuites().flatMap((s) => s.cases);

export function validateCase(c) {
  const errs = [];
  if (!c || typeof c !== 'object') return ['case must be an object'];
  if (!ID_RE.test(c.id || '')) errs.push('id: lowercase letters, digits, . _ - (2-80 chars)');
  if (!c.name) errs.push('name is required');
  if (!c.suite) errs.push('suite is required');
  const type = c.type || 'api';
  if (!['api', 'web', 'app', 'manual'].includes(type)) errs.push('type must be "api", "web", "app" or "manual"');
  if (type === 'manual') {
    // imported from a manual test-case sheet (TestRail): kept for tracking until it is automated
    if (!Array.isArray(c.manualSteps)) errs.push('manual cases need manualSteps');
    return errs;
  }
  const APP_ACTIONS = ['launch', 'tap', 'type', 'back', 'enter', 'swipe', 'wait', 'expectScreen', 'expectCall', 'handoff', 'saveAmount', 'expectAmounts', 'saveText'];
  if (type === 'app') (c.steps || []).forEach((s, i) => { if (!APP_ACTIONS.includes(s.action)) errs.push(`step ${i + 1}: app action must be one of ${APP_ACTIONS.join(', ')}`); });
  (c.steps || []).forEach((s, i) => {
    if (s?.secret && !/^SR_TEST_[A-Z0-9_]+$/.test(s.secret)) errs.push(`step ${i + 1}: secret must be an SR_TEST_* name from .env`);
    if (s?.secret && s.value !== undefined) errs.push(`step ${i + 1}: use "secret" or "value", not both`);
  });
  if (c.dbCheck) {
    // the Way Test Station is read-only anyway; this keeps case files to one plain SELECT
    const sql = String(c.dbCheck.sql || '');
    if (!/^\s*select\b/i.test(sql) || /;\s*\S/.test(sql)) errs.push('dbCheck.sql: one SELECT statement');
    if (c.dbCheck.expect && !Array.isArray(c.dbCheck.expect)) errs.push('dbCheck.expect: a list of { path, op, value } checks on the first row');
  }
  if (c.platforms && (!Array.isArray(c.platforms) || c.platforms.some((p) => !PLATFORMS.includes(p)))) errs.push(`platforms: any of ${PLATFORMS.join(', ')}`);
  if (type === 'api') {
    const steps = c.steps || [{ request: c.request }];
    steps.forEach((s, i) => {
      if (!s.request?.path || !String(s.request.path).startsWith('/')) errs.push(`step ${i + 1}: request.path must start with "/"`);
      if (s.request?.headers && Object.keys(s.request.headers).some((h) => /^authorization$/i.test(h))) errs.push(`step ${i + 1}: don't put Authorization in a case; use "auth": "consumer" | "admin" (tokens come from the secret store)`);
    });
  } else if (!Array.isArray(c.steps) || !c.steps.length) errs.push(`${type} cases need steps`);
  if (JSON.stringify(c).match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/)) errs.push('looks like a JWT in the case: remove it, tokens never go in case files');
  return errs;
}

export function saveCase(c, previousId) {
  const errs = validateCase(c);
  if (errs.length) return { errors: errs };
  const suites = loadSuites();
  const clash = suites.flatMap((s) => s.cases).find((x) => x.id === c.id && x.id !== previousId);
  if (clash) return { errors: [`id "${c.id}" already exists in suite ${clash.suite}`] };

  // remove the old copy (it may move suite)
  const oldId = previousId || c.id;
  for (const s of suites) {
    if (s.cases.some((x) => x.id === oldId)) {
      s.cases = s.cases.filter((x) => x.id !== oldId);
      writeSuite(s);
    }
  }
  const target = suites.find((s) => s.suite === c.suite) || { file: `${safeFile(c.suite)}.json`, suite: c.suite, description: '', cases: [] };
  const fresh = loadSuites().find((s) => s.suite === c.suite) || target;
  fresh.cases.push(c);
  writeSuite(fresh);
  return { ok: true, case: c };
}

export function deleteCase(id) {
  for (const s of loadSuites()) {
    if (s.cases.some((x) => x.id === id)) {
      s.cases = s.cases.filter((x) => x.id !== id);
      writeSuite(s);
      return true;
    }
  }
  return false;
}

function writeSuite(s) {
  const cases = s.cases.map(({ suite, ...rest }) => rest);
  const doc = { suite: s.suite, description: s.description || '', cases };
  const file = path.join(config.casesDir, s.file || `${safeFile(s.suite)}.json`);
  fs.writeFileSync(file + '.tmp', JSON.stringify(doc, null, 2) + '\n');
  fs.renameSync(file + '.tmp', file);
}

/* ---------- runs ---------- */

const runsDir = () => path.join(config.dataDir, 'runs');
export const runDir = (id) => path.join(runsDir(), id.replace(/[^\w-]/g, ''));

export function saveRun(run) {
  const dir = runDir(run.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json.tmp'), JSON.stringify(run));
  fs.renameSync(path.join(dir, 'run.json.tmp'), path.join(dir, 'run.json'));
}

export function loadRun(id) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir(id), 'run.json'), 'utf8')); } catch { return null; }
}

/** At start-up: a run still "running" on disk was cut off by a restart. Mark it, so it doesn't look live forever. */
export function markInterruptedRuns() {
  let ids = [];
  try { ids = fs.readdirSync(runsDir()); } catch { return 0; }
  let n = 0;
  for (const id of ids) {
    const run = loadRun(id);
    if (run?.status !== 'running') continue;
    run.status = 'interrupted';
    run.finishedAt ||= new Date().toISOString();
    for (const i of run.items || []) if (i.status !== 'done') { i.status = 'done'; i.outcome = 'skipped'; i.reason = 'the hub restarted during this run'; }
    saveRun(run);
    n++;
  }
  return n;
}

export function listRuns(limit = 50) {
  let ids = [];
  try { ids = fs.readdirSync(runsDir()).sort().reverse().slice(0, limit); } catch { return []; }
  return ids.map((id) => loadRun(id)).filter(Boolean).map(summaryOf);
}

export const summaryOf = (r) => ({
  id: r.id, status: r.status, env: r.env, legacyEnv: r.legacyEnv, parity: r.parity, platforms: r.platforms, label: r.label,
  triggeredBy: r.triggeredBy, startedAt: r.startedAt, finishedAt: r.finishedAt, counts: r.counts, total: r.items?.length ?? r.total, sheet: r.sheet,
});
