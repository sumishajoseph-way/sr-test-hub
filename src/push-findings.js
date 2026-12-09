// Builds findings/findings.xlsx (one row per Case ID: section, case, automation status, result, finding, trace id)
// from findings/findings.json + the case files, and, with --sheet, writes the same columns into the team Google Sheet
// (matched by Case ID; needs SR_RESULTS_SHEET_ID and GOOGLE_SA_KEY_FILE, see README "Results in Google Sheets").
//   npm.cmd run findings            → findings/findings.xlsx
//   npm.cmd run findings -- --sheet → also the Google Sheet
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeXlsx } from './xlsx.js';
import { sheetConfigured, writeRowsToSheet } from './gsheet.js';
import { scrubText, knownSecrets } from './redact.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { entries } = JSON.parse(fs.readFileSync(path.join(root, 'findings', 'findings.json'), 'utf8'));
const cases = new Map();
for (const f of fs.readdirSync(path.join(root, 'cases')).filter((f) => f.endsWith('.json'))) {
  for (const c of JSON.parse(fs.readFileSync(path.join(root, 'cases', f), 'utf8')).cases || []) if (c.testCaseId) cases.set(c.testCaseId.toUpperCase(), c);
}
const secrets = knownSecrets();
const clean = (s) => scrubText(String(s || ''), secrets);
const automation = (c) => (!c ? '' : c.type === 'manual' ? `Manual: ${c.automationNote || 'not automated yet'}` : `Automated (${(c.platforms || []).join(', ') || c.type})${c.steps?.some((s) => s.pays) ? ', pays with test card' : ''}`);

const rows = entries.map((e) => {
  const c = cases.get(e.testCaseId.toUpperCase());
  return { testCaseId: e.testCaseId, section: c?.section || '', name: c?.name || '', automation: automation(c), result: e.result, finding: clean(e.finding), traceId: e.traceId || '', when: e.when || '' };
});

const out = path.join(root, 'findings', 'findings.xlsx');
fs.writeFileSync(out, writeXlsx([{
  name: 'Findings',
  rows: [['Case ID', 'Section', 'Case', 'Automation', 'Result', 'Findings', 'Trace ID', 'Last run'], ...rows.map((r) => [r.testCaseId, r.section, r.name, r.automation, r.result, r.finding, r.traceId, r.when])],
  widths: [10, 22, 50, 40, 22, 90, 34, 24],
}]));
console.log(`wrote ${path.relative(root, out)} (${rows.length} rows)`);

if (process.argv.includes('--sheet')) {
  if (!sheetConfigured()) { console.log('Google Sheet not set up: add SR_RESULTS_SHEET_ID (and SR_RESULTS_SHEET_GID) and GOOGLE_SA_KEY_FILE to .env'); process.exit(1); }
  const r = await writeRowsToSheet(rows.map((x) => ({ testCaseId: x.testCaseId, values: { Result: x.result, 'Trace ID': x.traceId, 'Root cause': x.finding, 'Last run': x.when, Automation: x.automation } })));
  console.log(`Google Sheet "${r.tab}": updated ${r.updated} rows${r.notInSheet.length ? `; not in the sheet: ${r.notInSheet.join(', ')}` : ''}`);
}
