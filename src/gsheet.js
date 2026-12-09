// After a run, writes each case's result into the team's Google Sheet, matched by its Case ID (e.g. C37280).
// Adds the columns it needs at the end of the header row: Result, Trace ID, Root cause, Last run.
// Auth: a Google service account (JSON key file outside this folder, path in GOOGLE_SA_KEY_FILE), with the sheet
// shared to the service account's email as Editor. Node's own crypto signs the token: no third-party code.
//   SR_RESULTS_SHEET_ID   the id in the sheet's URL (/spreadsheets/d/<id>/edit)
//   SR_RESULTS_SHEET_GID  optional: the tab's gid from the URL (#gid=0); default the first tab
import fs from 'node:fs';
import crypto from 'node:crypto';
import { scrubText, knownSecrets } from './redact.js';

const API = 'https://sheets.googleapis.com/v4/spreadsheets';
export const RESULT_COLUMNS = ['Result', 'Trace ID', 'Root cause', 'Last run'];

export const sheetConfigured = () => Boolean(process.env.SR_RESULTS_SHEET_ID && process.env.GOOGLE_SA_KEY_FILE);

let cached = { token: null, exp: 0 };
async function accessToken() {
  if (cached.token && Date.now() < cached.exp - 60_000) return cached.token;
  const key = JSON.parse(fs.readFileSync(process.env.GOOGLE_SA_KEY_FILE, 'utf8'));
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const jwt = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), key.private_key).toString('base64url')}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google sign-in failed (${res.status} ${body.error || ''}): check GOOGLE_SA_KEY_FILE`);
  cached = { token: body.access_token, exp: Date.now() + (body.expires_in || 3600) * 1000 };
  return cached.token;
}

async function gapi(path, opts = {}) {
  const res = await fetch(`${API}/${process.env.SR_RESULTS_SHEET_ID}${path}`, {
    ...opts, headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 403 || res.status === 404) throw new Error(`the sheet is not shared with the service account (or SR_RESULTS_SHEET_ID is wrong): HTTP ${res.status}`);
  if (!res.ok) throw new Error(`Sheets API ${res.status}: ${body.error?.message || res.statusText}`);
  return body;
}

const colLetter = (i) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const q = (title) => `'${title.replace(/'/g, "''")}'`;

/** One line per case: worst outcome over its platforms, trace ids of failed calls, and where it failed. */
export function summarize(items, firstFailure) {
  const secrets = knownSecrets();
  const clean = (s) => scrubText(String(s || ''), secrets).replace(/\s+/g, ' ').trim();
  const rank = { fail: 4, error: 3, parity: 2, skipped: 1, pass: 0 };
  const label = { pass: 'Pass', fail: 'Fail', error: 'Error', parity: 'Pass (parity diff)', skipped: 'Blocked' };
  const worst = items.reduce((a, i) => ((rank[i.outcome] ?? 0) > (rank[a.outcome] ?? 0) ? i : a), items[0]);
  const multi = items.length > 1;
  const result = multi && new Set(items.map((i) => i.outcome)).size > 1
    ? `${label[worst.outcome] || worst.outcome} (${items.map((i) => `${i.platform}: ${i.outcome}`).join(', ')})`
    : label[worst.outcome] || worst.outcome;
  if (worst.outcome === 'pass') return { result, traceId: '', rootCause: '' };
  const traces = new Set();
  const causes = [];
  for (const i of items.filter((x) => x.outcome !== 'pass')) {
    const failed = (i.steps || []).find((s) => s.outcome === 'fail' || s.outcome === 'error' || s.reason) || {};
    // failed calls of the failing step first, then any failed call of the case
    for (const c of [...(failed.calls || []), ...(i.steps || []).flatMap((s) => s.calls || [])]) {
      if (c.traceId && (c.status === 'FAILED' || c.status >= 400)) traces.add(c.traceId);
    }
    if (failed.response?.traceId) traces.add(failed.response.traceId);
    const why = clean(i.reason || firstFailure(i));
    if (why) causes.push(`${multi ? `${i.platform}: ` : ''}${why}`);
  }
  return { result, traceId: [...traces].slice(0, 3).join('\n'), rootCause: causes.join('\n').slice(0, 1000) };
}

/**
 * Writes chosen columns into the rows of the given Case IDs (adds missing columns at the end of the header row).
 * rows: [{ testCaseId: 'C37839', values: { Result: 'Pass', Findings: '…' } }]. Returns { updated, notInSheet, tab }.
 */
export async function writeRowsToSheet(rows) {
  const meta = await gapi('?fields=sheets.properties(sheetId,title)');
  const gid = process.env.SR_RESULTS_SHEET_GID;
  const tab = (gid != null && gid !== '' ? meta.sheets.find((s) => String(s.properties.sheetId) === String(gid)) : meta.sheets[0])?.properties.title;
  if (!tab) throw new Error(`no tab with gid ${gid} in the sheet`);
  const { values = [] } = await gapi(`/values/${encodeURIComponent(`${q(tab)}!A:ZZ`)}?majorDimension=ROWS`);
  const header = (values[0] || []).map((h) => String(h).trim());
  const idCol = header.findIndex((h) => /^(case\s*id|test\s*case\s*id|id)$/i.test(h));
  if (idCol < 0) throw new Error('the sheet has no "Case ID" column in its first row');
  const cols = {};
  const data = [];
  let next = header.length;
  for (const name of [...new Set(rows.flatMap((r) => Object.keys(r.values)))]) {
    let ix = header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
    if (ix < 0) { ix = next++; data.push({ range: `${q(tab)}!${colLetter(ix)}1`, values: [[name]] }); }
    cols[name] = ix;
  }
  const rowOf = new Map();
  values.slice(1).forEach((r, n) => { const id = String(r[idCol] || '').trim().toUpperCase(); if (id && !rowOf.has(id)) rowOf.set(id, n + 2); });
  const secrets = knownSecrets();
  const notInSheet = [];
  let updated = 0;
  for (const r of rows) {
    const row = rowOf.get(String(r.testCaseId).toUpperCase());
    if (!row) { notInSheet.push(r.testCaseId); continue; }
    for (const [name, v] of Object.entries(r.values)) data.push({ range: `${q(tab)}!${colLetter(cols[name])}${row}`, values: [[scrubText(String(v ?? ''), secrets).slice(0, 2000)]] });
    updated++;
  }
  if (data.length) await gapi('/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }) });
  return { updated, notInSheet, tab };
}

/**
 * run: a finished run; caseById: Map of case id -> case (needs testCaseId); firstFailure: runner's helper.
 * Returns { updated, notInSheet, tab } or throws with a readable reason.
 */
export async function writeRunToSheet(run, caseById, firstFailure) {
  const byTc = new Map();
  for (const i of run.items || []) {
    const tc = caseById.get(i.caseId)?.testCaseId;
    if (!tc || i.status !== 'done') continue;
    if (!byTc.has(tc)) byTc.set(tc, []);
    byTc.get(tc).push(i);
  }
  if (!byTc.size) return { updated: 0, notInSheet: [], tab: null, note: 'no case in this run has a testCaseId' };

  const meta = await gapi('?fields=sheets.properties(sheetId,title)');
  const gid = process.env.SR_RESULTS_SHEET_GID;
  const tab = (gid != null && gid !== '' ? meta.sheets.find((s) => String(s.properties.sheetId) === String(gid)) : meta.sheets[0])?.properties.title;
  if (!tab) throw new Error(`no tab with gid ${gid} in the sheet`);

  const { values = [] } = await gapi(`/values/${encodeURIComponent(`${q(tab)}!A:ZZ`)}?majorDimension=ROWS`);
  const header = (values[0] || []).map((h) => String(h).trim());
  const idCol = header.findIndex((h) => /^(case\s*id|test\s*case\s*id|id)$/i.test(h));
  if (idCol < 0) throw new Error('the sheet has no "Case ID" column in its first row');

  // add the result columns that are missing, at the end of the header row
  const cols = {};
  const data = [];
  let next = header.length;
  for (const name of RESULT_COLUMNS) {
    let ix = header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
    if (ix < 0) { ix = next++; data.push({ range: `${q(tab)}!${colLetter(ix)}1`, values: [[name]] }); }
    cols[name] = ix;
  }

  const rowOf = new Map();
  values.slice(1).forEach((r, n) => { const id = String(r[idCol] || '').trim().toUpperCase(); if (id && !rowOf.has(id)) rowOf.set(id, n + 2); });
  const when = `${new Date(run.finishedAt || Date.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC · ${run.env} · run ${run.id}`;
  const notInSheet = [];
  let updated = 0;
  for (const [tc, items] of byTc) {
    const row = rowOf.get(tc.toUpperCase());
    if (!row) { notInSheet.push(tc); continue; }
    const s = summarize(items, firstFailure);
    const put = (name, v) => data.push({ range: `${q(tab)}!${colLetter(cols[name])}${row}`, values: [[v]] });
    put('Result', s.result); put('Trace ID', s.traceId); put('Root cause', s.rootCause); put('Last run', when);
    updated++;
  }
  if (data.length) await gapi('/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }) });
  return { updated, notInSheet, tab };
}
