// Builds the files behind the team results page (claude.ai "SR Test Hub — Team Results").
// Reads the stored runs and writes data/dashboard/results.json (one row per case per run) and
// data/dashboard/steps.json (one row per step, recent runs only). Nothing secret leaves this PC:
// no SQL, no request URLs, no screenshots, and every message goes through scrubText.
//   npm run export-dashboard            (last 100 runs, steps for the last 25)
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { loadRun } from './store.js';
import { scrubText, knownSecrets } from './redact.js';

const RUNS = Number(process.env.DASH_RUNS || 100);
const STEP_RUNS = Number(process.env.DASH_STEP_RUNS || 25);
const secrets = knownSecrets();
const clean = (s, max = 300) => (s == null || s === '' ? null : scrubText(String(s), secrets).replace(/\s+/g, ' ').trim().slice(0, max));

const runsDir = path.join(config.dataDir, 'runs');
let ids = [];
try { ids = fs.readdirSync(runsDir).sort().reverse().slice(0, RUNS); } catch { /* no runs yet */ }

const results = [];
const steps = [];
ids.forEach((id, n) => {
  const run = loadRun(id);
  if (!run) return;
  for (const it of run.items || []) {
    const st = it.steps || [];
    const failed = st.find((s) => s.outcome === 'fail' || s.outcome === 'error');
    const failedMsg = failed?.assertions?.find((a) => !a.ok)?.message;
    const started = typeof it.startedAt === 'number' ? new Date(it.startedAt).toISOString() : (it.startedAt || run.startedAt);
    results.push({
      run_id: run.id,
      started_at: started,
      day: String(started).slice(0, 10),
      env: run.env,
      case_id: it.caseId,
      case_name: clean(it.name, 120),
      suite: it.suite || null,
      platform: it.platform,
      device: it.device || null,
      outcome: it.outcome || it.status || 'unknown',
      seconds: it.ms != null ? Math.round(it.ms / 100) / 10 : null,
      steps_total: st.length,
      steps_passed: st.filter((s) => s.outcome === 'pass').length,
      failed_step: clean(failed?.name, 120),
      failure: clean(failedMsg || it.error || it.reason),
      db_check: it.db?.status || 'none',
      db_message: clean(it.db?.message || it.db?.error),
      jira: it.jira || null,
    });
    if (n < STEP_RUNS) st.forEach((s, i) => steps.push({
      run_id: run.id,
      case_id: it.caseId,
      platform: it.platform,
      step_no: i + 1,
      step: clean(s.name, 120),
      outcome: s.outcome || 'unknown',
      seconds: s.ms != null ? Math.round(s.ms / 100) / 10 : null,
      message: s.outcome === 'pass' ? null : clean(s.assertions?.find((a) => !a.ok)?.message),
    }));
  }
});

const out = path.join(config.dataDir, 'dashboard');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results));
fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(steps));
console.log(`results.json: ${results.length} rows from ${ids.length} runs; steps.json: ${steps.length} rows -> ${out}`);
