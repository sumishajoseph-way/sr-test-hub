// Test cases from a spreadsheet: one row per step, rows with the same case_id make one case.
// Case columns are read from the first row of each case. The result goes through the same validateCase as the editor.
import { readSheet, readCsv, writeXlsx } from './xlsx.js';
import { validateCase, allCases } from './store.js';

export const COLUMNS = [
  ['case_id', 'Case', 'Unique id: lowercase letters, digits, . _ - (e.g. web-parking-search). Same id on every row of the case.'],
  ['case_name', 'Case', 'What must be true, in plain words.'],
  ['suite', 'Case', 'Group / file the case is saved in (e.g. parking-checkout).'],
  ['type', 'Case', 'web (desktop Chrome), app (Way app on the Android phone) or api (API call).'],
  ['platforms', 'Case', 'web, android, ios (comma separated). Defaults: web→web, app→android, api→web,ios,android.'],
  ['tags', 'Case', 'Comma separated, e.g. smoke, parking.'],
  ['jira', 'Case', 'Jira key, e.g. SR-1234.'],
  ['step', 'Step', 'Step name shown in results.'],
  ['action', 'Step', 'web: goto, click, fill, press, waitFor, expectVisible, expectText, expectCount, expectUrl, expectCall. app: launch, tap, type, back, enter, swipe, wait, expectScreen, expectCall. api: leave empty.'],
  ['selector', 'Step', 'CSS / Playwright selector (web) or element id (app). Use selector OR text.'],
  ['text', 'Step', 'Visible text to find, click or expect.'],
  ['value', 'Step', 'Text to type (fill/type). api: JSON request body. Never a real password or card number: use the secret column.'],
  ['secret', 'Step', 'Name of an SR_TEST_* value in the hub .env (e.g. SR_TEST_PASSWORD). Typed for you, never stored in the case.'],
  ['path', 'Step', 'goto / api: path starting with /, e.g. /parkingdetails/6438925/parking/.'],
  ['url', 'Step', 'expectCall / expectUrl: regex of the URL, e.g. ms-orders/v1/cart/checkout.'],
  ['method', 'Step', 'expectCall / api: GET, POST, PUT, DELETE.'],
  ['status', 'Step', 'Expected HTTP status (api, expectCall).'],
  ['timeout_ms', 'Step', 'How long to wait, in ms (optional).'],
  ['optional', 'Step', 'yes = don\'t fail if the element is not there (e.g. cookie banner).'],
  ['pays', 'Step', 'yes = this click pays with the test card (checks the payment call succeeded). Never run on prod.'],
  ['options_json', 'Step', 'Advanced: extra step fields as JSON, e.g. {"exact": false, "index": -1}.'],
];
const KEYS = COLUMNS.map((c) => c[0]);
const yes = (v) => /^(y|yes|true|1|x|✓)$/i.test(String(v ?? '').trim());
const list = (v) => String(v ?? '').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
const PLATFORM_DEFAULT = { web: ['web'], app: ['android'], api: ['web', 'ios', 'android'] };
const SENSITIVE_TARGET = /pass(word)?|pwd|pin\b|card|cvv|cvc|cc-?num|otp/i;

function jsonCell(v, where, errors) {
  if (v === '' || v == null) return undefined;
  try { return JSON.parse(v); } catch { errors.push(`${where}: not valid JSON`); return undefined; }
}

/** rows (first = header) -> { cases: [{case, errors, exists}], errors } */
export function rowsToCases(rows) {
  const errors = [];
  const header = (rows[0] || []).map((h) => String(h).trim().toLowerCase().replace(/[\s-]+/g, '_'));
  // a manual test-case sheet (e.g. a TestRail export): Title + Steps, no automation "action" column
  if (!header.includes('action') && header.includes('title') && header.some((h) => /^steps?$/.test(h))) return manualRowsToCases(rows, header);
  if (!header.includes('case_id')) return { cases: [], errors: ['the first row must be the header row (case_id, case_name, …). Download the template to start.'] };
  const unknown = header.filter((h) => h && !KEYS.includes(h));
  if (unknown.length) errors.push(`ignored columns: ${unknown.join(', ')}`);
  const groups = new Map();
  rows.slice(1).forEach((r, i) => {
    // every known column is a string, even when the sheet leaves it out
    const o = { ...Object.fromEntries(KEYS.map((k) => [k, ''])), ...Object.fromEntries(header.map((h, j) => [h, String(r[j] ?? '').trim()])) };
    if (!Object.values(o).some(Boolean)) return; // blank row
    o._row = i + 2;
    if (!o.case_id) { errors.push(`row ${o._row}: case_id is empty`); return; }
    if (!groups.has(o.case_id)) groups.set(o.case_id, []);
    groups.get(o.case_id).push(o);
  });

  const existing = new Set(allCases().map((c) => c.id));
  const cases = [];
  for (const [id, rs] of groups) {
    const errs = [];
    const head = rs[0];
    const type = (head.type || 'web').toLowerCase();
    const c = {
      id, name: head.case_name, suite: head.suite || 'imported', type,
      platforms: head.platforms ? list(head.platforms).map((p) => p.toLowerCase()) : PLATFORM_DEFAULT[type] || ['web'],
    };
    if (head.tags) c.tags = list(head.tags);
    if (head.jira) c.jira = head.jira;
    if (rs.some((r) => yes(r.pays))) c.pays = true;
    c.steps = rs.map((r) => {
      const at = `row ${r._row}`;
      // a sheet is shared and kept: refuse real secrets typed into it
      if (r.value && (SENSITIVE_TARGET.test(r.selector) || SENSITIVE_TARGET.test(r.text) || SENSITIVE_TARGET.test(r.step))) errs.push(`${at}: looks like a password/card field: leave value empty and put an SR_TEST_* name in the secret column`);
      if (/\b\d{13,19}\b/.test(r.value.replace(/[\s-]/g, ''))) errs.push(`${at}: value looks like a card number: use the secret column (SR_TEST_CARD_NUMBER)`);
      const extra = jsonCell(r.options_json, `${at} options_json`, errs) || {};
      if (type === 'api') {
        const body = r.value ? jsonCell(r.value, `${at} value (request body)`, errs) : undefined;
        const s = { name: r.step || `${r.method || 'GET'} ${r.path}`, request: { method: (r.method || 'GET').toUpperCase(), path: r.path } };
        if (body !== undefined) s.request.body = body;
        s.expect = { status: r.status ? Number(r.status) : 200 };
        const { request, expect, ...rest } = extra;
        Object.assign(s.request, request || {});
        Object.assign(s.expect, expect || {});
        return Object.assign(s, rest);
      }
      if (!r.action) errs.push(`${at}: action is empty`);
      const s = { name: r.step || undefined, action: r.action };
      for (const k of ['selector', 'text', 'value', 'secret', 'path', 'url']) if (r[k]) s[k] = r[k];
      if (r.method) s.method = r.method.toUpperCase();
      if (r.status) s.status = Number(r.status);
      if (r.timeout_ms) s.timeoutMs = Number(r.timeout_ms);
      if (yes(r.optional)) s.optional = true;
      if (yes(r.pays)) s.pays = true;
      if (!s.name) delete s.name;
      return Object.assign(s, extra);
    });
    errs.push(...validateCase(c));
    cases.push({ case: c, errors: errs, exists: existing.has(id), rows: `${rs[0]._row}–${rs.at(-1)._row}` });
  }
  if (!cases.length && !errors.length) errors.push('no test cases found under the header row');
  return { cases, errors };
}

const slug = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

/**
 * Manual cases (Case ID, Sub-folder/Section, Title, Preconditions, Steps, Expected result) become type "manual":
 * listed in the hub as "Not automated yet", never run. A case already automated under the same id is kept.
 */
function manualRowsToCases(rows, header) {
  const col = (...names) => header.findIndex((h) => names.includes(h));
  const ix = {
    id: col('case_id', 'id', 'test_case_id'), section: col('sub_folder', 'section', 'folder', 'suite'), title: col('title', 'name'),
    pre: col('preconditions', 'precondition'), steps: col('steps', 'step'), expected: col('expected_result', 'expected_results', 'expected'),
    priority: col('priority'), type: col('type'), refs: col('references', 'refs', 'jira'),
  };
  const cell = (r, i) => (i < 0 ? '' : String(r[i] ?? '').trim());
  const existing = new Map(allCases().map((c) => [c.id, c.type || 'api']));
  const errors = [];
  const cases = [];
  const seen = new Set();
  rows.slice(1).forEach((r, n) => {
    const row = n + 2;
    const title = cell(r, ix.title);
    const rawId = cell(r, ix.id);
    if (!title && !rawId) return;
    const id = slug(rawId) || `manual-${row}`;
    const errs = [];
    if (seen.has(id)) errs.push(`row ${row}: case id ${rawId} appears twice in the sheet`);
    seen.add(id);
    const pre = cell(r, ix.pre);
    // "1. Do this → see that" lines; the part after the arrow is that step's expected result
    const manualSteps = cell(r, ix.steps).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
      const [action, ...exp] = l.replace(/^\d+[.)]\s*/, '').split(/\s*(?:→|->|=>|⇒)\s*|\s\?\s/); // " ? " is an arrow that a sheet export lost
      return exp.length ? { action, expected: exp.join(' → ') } : { action };
    });
    const plats = [/android/i.test(pre) && 'android', /ios/i.test(pre) && 'ios'].filter(Boolean);
    const section = cell(r, ix.section) || 'imported';
    const c = {
      id, name: title || rawId, suite: slug(section) || 'imported', type: 'manual', section,
      platforms: plats.length ? plats : ['android', 'ios'], tags: ['manual'],
      ...(rawId ? { testCaseId: rawId } : {}),
      ...(pre ? { preconditions: pre } : {}),
      manualSteps,
      ...(cell(r, ix.expected) ? { expected: cell(r, ix.expected) } : {}),
      ...(cell(r, ix.priority) ? { priority: cell(r, ix.priority) } : {}),
      ...(cell(r, ix.refs) ? { jira: cell(r, ix.refs) } : {}),
    };
    if (!manualSteps.length) errs.push(`row ${row}: no steps`);
    const was = existing.get(id);
    if (was && was !== 'manual') errs.push(`already automated (${was} case): kept as it is`);
    errs.push(...validateCase(c));
    cases.push({ case: c, errors: errs, exists: !!was, rows: String(row), manual: true });
  });
  if (!cases.length) errors.push('no test cases found under the header row');
  return { cases, errors, manual: true };
}

export function parseUpload(buf, fileName = '') {
  if (buf.length > 5 * 1024 * 1024) throw Object.assign(new Error('file is over 5 MB'), { status: 413 });
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (/\.xls$/i.test(fileName) && !isZip) throw Object.assign(new Error('old .xls format: save it as .xlsx (Excel → Save As → Excel Workbook) or .csv'), { status: 400 });
  let rows;
  try { rows = isZip ? readSheet(buf) : readCsv(buf.toString('utf8')); } catch (e) { throw Object.assign(new Error(`could not read the file: ${e.message}`), { status: 400 }); }
  return rowsToCases(rows);
}

export function templateXlsx() {
  const head = KEYS;
  const row = (o) => head.map((k) => o[k] ?? '');
  const web = { case_id: 'web-lot-page-loads', case_name: 'Web: lot page shows details and Book Now', suite: 'parking-smoke', type: 'web', tags: 'smoke, parking', jira: 'SR-0000' };
  const app = { case_id: 'app-parking-search', case_name: 'App: search parking at LAX', suite: 'parking-smoke', type: 'app', tags: 'smoke, parking' };
  const apiC = { case_id: 'api-lot-details', case_name: 'API: lot details return the lot', suite: 'parking-smoke', type: 'api', tags: 'smoke' };
  const rows = [
    head,
    row({ ...web, step: 'Open the lot page', action: 'goto', path: '/parkingdetails/6438925/parking/' }),
    row({ case_id: web.case_id, step: 'Accept cookies', action: 'click', selector: 'button:has-text("Accept"):visible', optional: 'yes' }),
    row({ case_id: web.case_id, step: 'Lot loads from ms-listings', action: 'expectCall', url: 'ms-listings/.*/details', method: 'GET', status: '200', timeout_ms: '15000' }),
    row({ case_id: web.case_id, step: 'Book Now is shown', action: 'expectVisible', text: 'Book Now' }),
    row({ ...app, step: 'Open the app', action: 'launch' }),
    row({ case_id: app.case_id, step: 'Tap Parking', action: 'tap', text: 'Parking' }),
    row({ case_id: app.case_id, step: 'Tap the search box', action: 'tap', options_json: '{"cls": "EditText"}' }),
    row({ case_id: app.case_id, step: 'Type LAX', action: 'type', value: 'LAX' }),
    row({ case_id: app.case_id, step: 'Search API answers', action: 'expectCall', url: 'ms-search', timeout_ms: '15000' }),
    row({ ...apiC, step: 'Get lot details', method: 'GET', path: '/ms-listings/api/v1/listings/VendorLocation/6438925/details', status: '200', options_json: '{"request": {"query": {"serviceType": "Parking"}}, "expect": {"maxMs": 3000}}' }),
  ];
  const help = [['column', 'level', 'what to put in it'], ...COLUMNS,
    [],
    ['Rules', '', 'One row per step. Rows with the same case_id are one case, in order. Case columns are read from the first row of the case.'],
    ['', '', 'Uploading a case_id that already exists replaces that case (you see which ones before saving).'],
    ['', '', 'Never put passwords, tokens or real card numbers in the sheet: use the secret column with an SR_TEST_* name from .env.'],
    ['', '', 'Only the first worksheet ("Cases") is read.']];
  return writeXlsx([
    { name: 'Cases', rows, widths: [24, 40, 16, 8, 16, 16, 10, 30, 14, 34, 18, 18, 20, 40, 30, 8, 8, 11, 9, 6, 40] },
    { name: 'How to fill', rows: help, widths: [14, 8, 120] },
  ]);
}
