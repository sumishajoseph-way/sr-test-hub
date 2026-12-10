// SR Test Hub dashboard (no build step, no third-party code).
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const OUTCOMES = ['pass', 'fail', 'parity', 'error', 'skipped'];
const LABEL = { pass: 'Passed', fail: 'Failed', parity: 'Parity diff', error: 'Error', skipped: 'Skipped' };
const GLYPH = { pass: '✓', fail: '✕', parity: '≠', error: '!', skipped: '–', queued: '·' };
const PLAT = { web: 'Web', ios: 'iOS', android: 'Android' };
const TYPE = { api: ['api', 'API / App'], web: ['webcase', 'Browser'], app: ['appcase', 'App on phone'], e2e: ['e2e', 'e2e script'], manual: ['manual', 'Not automated yet'] };

const state = {
  meta: null, catalog: null, runs: [], run: null, filter: 'all', query: '',
  form: load('form', { env: 'newdev', legacyEnv: 'staging', parity: true, platforms: ['web', 'ios', 'android'], types: ['api', 'web'], suites: [], tags: [], headed: false, readOnly: true, label: '' }),
};

function load(k, d) { try { return { ...d, ...JSON.parse(localStorage.getItem('srhub.' + k) || '{}') }; } catch { return d; } }
function save(k, v) { try { localStorage.setItem('srhub.' + k, JSON.stringify(v)); } catch { /* private mode */ } }

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || (body.errors || []).join('; ') || res.statusText), { body });
  return body;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}

const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
const ago = (iso) => {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso)) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(iso).toLocaleString();
};
const passRate = (c) => {
  const judged = (c?.pass || 0) + (c?.fail || 0) + (c?.parity || 0) + (c?.error || 0);
  return judged ? Math.round(((c.pass || 0) / judged) * 100) : null;
};

/* ---------------- theme ---------------- */
const theme = load('theme', { mode: '' }).mode;
if (theme) document.documentElement.dataset.theme = theme;
$('#theme').onclick = () => {
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const cur = document.documentElement.dataset.theme || (dark ? 'dark' : 'light');
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  save('theme', { mode: next });
};

/* ---------------- live events ---------------- */
function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => $('#live').classList.add('on');
  es.onerror = () => $('#live').classList.remove('on');
  es.addEventListener('run', (e) => {
    const r = JSON.parse(e.data);
    const i = state.runs.findIndex((x) => x.id === r.id);
    if (i >= 0) state.runs[i] = r; else state.runs.unshift(r);
    if (state.run?.id === r.id) { Object.assign(state.run, r); scheduleRender(); }
    // the Watch page follows whichever run starts next, from this dashboard or anyone else's
    else if (route().name === 'watch' && r.status === 'running') api(`/api/runs/${r.id}`).then((full) => { state.run = full; patchWatch(); }).catch(() => {});
    else if (route().name === 'runs') scheduleRender();
  });
  es.addEventListener('item', (e) => {
    const { runId, item } = JSON.parse(e.data);
    if (state.run?.id !== runId) return;
    const i = state.run.items.findIndex((x) => x.key === item.key);
    if (i >= 0) state.run.items[i] = item;
    const l = live.screens.get(item.key);
    if (l) { l.status = item.status; l.outcome = item.outcome; l.updated = Date.now(); }
    scheduleRender();
  });
  es.addEventListener('live', (e) => onLive(JSON.parse(e.data)));
}

/* ---------------- live screens ---------------- */
const live = { runId: null, screens: new Map(), feed: [], hidden: load('live', { hidden: false }).hidden };

function onLive(ev) {
  if (state.run?.id !== ev.runId) return;
  if (live.runId !== ev.runId) { live.runId = ev.runId; live.screens.clear(); live.feed = []; }
  if (ev.type === 'api' && ev.platform === 'web') return; // app screens are for the iOS / Android clients
  let s = live.screens.get(ev.key);
  const fresh = !s;
  if (!s) { s = { key: ev.key, name: ev.name, platform: ev.platform, type: ev.type, calls: [], status: 'running', created: Date.now() }; live.screens.set(ev.key, s); }
  s.updated = Date.now();
  if (ev.kind === 'frame') { s.frame = ev.data; s.url = ev.url; }
  if (ev.kind === 'step') {
    live.feed.push({ at: Date.now(), platform: ev.platform, name: ev.name, step: `${ev.index}/${ev.total} · ${ev.step}` });
    if (live.feed.length > 60) live.feed.shift();
    s.handoff = ev.handoff || null;
    s.step = ev.step; s.index = ev.index; s.total = ev.total; s.url = ev.url || s.url; s.device = ev.device; }
  if (ev.kind === 'call') {
    const c = s.calls.find((x) => x.id === ev.id);
    if (c) Object.assign(c, ev); else s.calls.push(ev);
    s.step = ev.step;
  }
  if (route().name === 'watch') return patchWatch();
  if (fresh || live.hidden) return scheduleRender();
  patchScreen(s);
}

/** Updates one screen in place, so frames don't re-render the whole page. */
function patchScreen(s) {
  const el = document.querySelector(`[data-screen="${CSS.escape(s.key)}"]`);
  if (!el) return scheduleRender();
  if (s.frame) { const img = el.querySelector('img.live-frame'); if (img) img.src = 'data:image/jpeg;base64,' + s.frame; else return scheduleRender(); }
  const url = el.querySelector('.addr span'); if (url) url.textContent = s.url ? s.url.replace(/^https?:\/\//, '') : '';
  const cap = el.querySelector('.screen-step'); if (cap) cap.textContent = stepText(s);
  const list = el.querySelector('.app-calls'); if (list) { list.innerHTML = appCalls(s); list.scrollTop = list.scrollHeight; }
}

const stepText = (s) => (s.step ? `${s.index ? `${s.index}/${s.total} · ` : ''}${s.step}` : 'starting…');

function pickScreens() {
  const all = [...live.screens.values()];
  const running = all.filter((s) => s.status !== 'done').sort((a, b) => a.created - b.created);
  const done = all.filter((s) => s.status === 'done').sort((a, b) => b.updated - a.updated);
  const ordered = [...running, ...done];
  // keep room for both kinds: API calls finish in ~1 s and would otherwise be pushed out by the slower browser cases
  const browsers = ordered.filter((s) => s.type === 'web').slice(0, 5);
  const apps = ordered.filter((s) => s.type === 'api' || s.type === 'app').sort((a, b) => b.calls.length - a.calls.length || b.updated - a.updated).slice(0, 4);
  return [...browsers, ...apps];
}

function livePanel() {
  if (!state.run || live.runId !== state.run.id || !live.screens.size) return '';
  const screens = pickScreens();
  const runningN = [...live.screens.values()].filter((s) => s.status !== 'done').length;
  return `<div class="live-panel">
    <div class="live-head">
      <b>Live view</b><span class="sub">${runningN ? `${runningN} running now` : 'run finished · last screens'}</span>
      <span class="spacer"></span>
      <button class="btn sm" id="live-toggle" type="button">${live.hidden ? 'Show screens' : 'Hide'}</button>
    </div>
    ${live.hidden ? '' : `<div class="live-strip">${screens.map(screen).join('')}</div>`}
  </div>`;
}

function screen(s) {
  const st = s.status === 'done' ? s.outcome : 'running';
  const badge = `<span class="screen-badge ${esc(st)}">${st === 'running' ? '● live' : esc(LABEL[st] || st)}</span>`;
  const img = s.frame ? `<img class="live-frame" alt="Live screen of ${esc(s.name)}" src="data:image/jpeg;base64,${s.frame}">` : '<div class="screen-wait">connecting…</div>';
  const caption = `<div class="screen-cap"><div class="screen-name">${esc(s.name)}</div><div class="screen-step">${esc(stepText(s))}</div></div>`;
  if (s.type === 'web' && s.platform === 'web') {
    return `<div class="device browser" data-screen="${esc(s.key)}" data-item="${esc(s.key)}" role="button" tabindex="0">
      <div class="chrome"><i></i><i></i><i></i><div class="addr">🔒 <span>${esc((s.url || '').replace(/^https?:\/\//, ''))}</span></div>${badge}</div>
      <div class="viewport">${img}</div>${caption}</div>`;
  }
  const body = s.type === 'web' ? img : appScreen(s);
  return `<div class="device phone ${esc(s.platform)}" data-screen="${esc(s.key)}" data-item="${esc(s.key)}" role="button" tabindex="0">
    <div class="bezel"><div class="cam"></div><div class="screen">${body}</div></div>
    <div class="phone-meta">${badge}<span class="tag ${esc(s.platform)}">${PLAT[s.platform]}${s.type === 'app' ? ' · phone' : s.type === 'api' ? ' app' : ' web'}</span></div>${caption}</div>`;
}

function appScreen(s) {
  return `<div class="app">
    <div class="app-status"><span>9:41</span><span>▂▄▆ ▮</span></div>
    <div class="app-bar"><b>way</b><span>${s.platform === 'ios' ? 'iOS' : 'Android'} · ${esc(state.run?.env || '')}</span></div>
    <div class="app-title">${esc(s.name)}</div>
    <div class="app-calls">${appCalls(s)}</div>
  </div>`;
}

function appCalls(s) {
  return s.calls.map((c) => {
    const st = c.status === 'pending' ? 'pending' : c.outcome || (c.status < 400 ? 'pass' : 'fail');
    return `<div class="app-call ${esc(st)}">
      <div class="ac-top"><span class="ac-m">${esc(c.method)}</span><span class="ac-s">${c.status === 'pending' ? '<i class="spin"></i>' : esc(c.status)}</span>${c.ms != null ? `<span class="ac-ms">${fmtMs(c.ms)}</span>` : ''}</div>
      <div class="ac-step">${esc(c.step)}</div>
      <div class="ac-p">${esc(c.path)}</div>
      ${c.parity ? `<div class="ac-par ${esc(c.parity)}">${c.parity === 'match' ? '✓ same as' : c.parity === 'diff' ? '≠ differs from' : '? vs'} ${esc(state.run?.legacyEnv || 'legacy')}</div>` : ''}
    </div>`;
  }).join('') || '<div class="screen-wait">waiting for the first call…</div>';
}
let raf;
function scheduleRender() { cancelAnimationFrame(raf); raf = requestAnimationFrame(render); }

/* sections on the Test cases page start closed; the ones opened stay open when the page redraws */
const openSections = new Set();
document.addEventListener('toggle', (e) => { const k = e.target?.dataset?.sec; if (k) (e.target.open ? openSections.add(k) : openSections.delete(k)); }, true);

/* ---------------- routing ---------------- */
function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const [name, id] = h.split('/');
  return { name: name || 'run', id };
}
window.addEventListener('hashchange', async () => { closeDrawer(); await enter(); });

/** Latest real result per case across all runs (skipped doesn't count as ran). Run files are cached once finished. */
const runCache = new Map();
async function latestResults() {
  const runs = (await api('/api/runs?limit=500')).slice().sort((x, y) => x.id.localeCompare(y.id));
  const out = {};
  for (const r of runs) {
    let full = runCache.get(r.id);
    if (!full) { full = await api(`/api/runs/${encodeURIComponent(r.id)}`).catch(() => null); if (full && full.status !== 'running') runCache.set(r.id, full); }
    for (const i of full?.items || []) if (i.status === 'done' && i.outcome && i.outcome !== 'skipped') out[i.caseId] = { outcome: i.outcome, runId: r.id };
  }
  return out;
}

async function enter() {
  const r = route();
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === (r.name === 'runs' && r.id ? 'run' : r.name)));
  if (r.name === 'runs' && r.id) {
    state.run = await api(`/api/runs/${encodeURIComponent(r.id)}`).catch(() => null);
    state.filter = 'all';
  }
  if (r.name === 'cases') state.latest = await latestResults().catch(() => state.latest || {});
  if (r.name === 'runs' || r.name === 'run' || r.name === 'watch') state.runs = await api('/api/runs').catch(() => state.runs);
  if ((r.name === 'run' || r.name === 'watch') && !state.run && state.runs[0]) state.run = await api(`/api/runs/${state.runs[0].id}`).catch(() => null);
  render();
}

function render() {
  const r = route();
  const view = $('#view');
  if (r.name === 'watch') {
    if (!$('#watch-root')) { view.innerHTML = watchView(); bindWatch(); }
    return patchWatch();
  }
  if (r.name === 'cases') view.innerHTML = casesView();
  else if (r.name === 'runs' && !r.id) view.innerHTML = historyView();
  else view.innerHTML = runView();
  bind();
}

/* ---------------- RUN view ---------------- */
function selection() {
  const f = state.form;
  const items = (state.catalog?.items || []).filter((c) =>
    f.types.includes(c.type)
    && (!f.suites.length || f.suites.includes(c.suite))
    && (!f.tags.length || f.tags.some((t) => (c.tags || []).includes(t))));
  const execs = items.reduce((n, c) => n + (c.type === 'e2e' ? 1 : (c.platforms || []).filter((p) => f.platforms.includes(p)).length), 0);
  return { items, execs };
}

function launcher() {
  const m = state.meta;
  const f = state.form;
  if (!m || !state.catalog) return '<div class="card card-pad">Loading…</div>';
  const envs = Object.entries(m.environments);
  const all = state.catalog.items;
  const suites = [...new Set(all.filter((c) => f.types.includes(c.type)).map((c) => c.suite))].sort();
  const tags = [...new Set(all.filter((c) => f.types.includes(c.type)).flatMap((c) => c.tags || []))].filter((t) => !t.startsWith('web-')).sort();
  const count = (pred) => all.filter(pred).length;
  const { execs } = selection();
  const missingTokens = f.env && !m.tokens.some((t) => t.startsWith(f.env + '_'));
  return `
  <div class="card card-pad sticky">
    <h2>New run</h2>
    <div class="field">
      <label for="env">Environment under test</label>
      <select id="env">${envs.filter(([, v]) => v.kind === 'rewrite').map(([k, v]) => `<option value="${esc(k)}" ${k === f.env ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}
        <optgroup label="Legacy">${envs.filter(([, v]) => v.kind !== 'rewrite').map(([k, v]) => `<option value="${esc(k)}" ${k === f.env ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</optgroup>
      </select>
    </div>
    <label class="switch"><span>Legacy parity<small>Send the same call to legacy and compare responses</small></span><input type="checkbox" id="parity" ${f.parity ? 'checked' : ''}></label>
    ${f.parity ? `<div class="field"><select id="legacyEnv" aria-label="Compare with">
      <optgroup label="Legacy">${envs.filter(([k, v]) => v.kind === 'legacy' && k !== f.env).map(([k, v]) => `<option value="${esc(k)}" ${k === f.legacyEnv ? 'selected' : ''}>compare with ${esc(v.label)}</option>`).join('')}</optgroup>
      <optgroup label="Rewrite">${envs.filter(([k, v]) => v.kind === 'rewrite' && k !== f.env).map(([k, v]) => `<option value="${esc(k)}" ${k === f.legacyEnv ? 'selected' : ''}>compare with ${esc(v.label)}</option>`).join('')}</optgroup>
    </select></div>` : ''}
    <div class="field">
      <span class="label">Platforms</span>
      <div class="seg" data-multi="platforms">${Object.entries(PLAT).map(([k, v]) => `<button type="button" data-v="${k}" class="${f.platforms.includes(k) ? 'on' : ''}">${v}</button>`).join('')}</div>
    </div>
    <div class="field">
      <span class="label">What to run</span>
      <div class="chips" data-multi="types">
        <button type="button" class="chip ${f.types.includes('api') ? 'on' : ''}" data-v="api">API / App calls <b>${count((c) => c.type === 'api')}</b></button>
        <button type="button" class="chip ${f.types.includes('web') ? 'on' : ''}" data-v="web">Browser cases <b>${count((c) => c.type === 'web')}</b></button>
        <button type="button" class="chip ${f.types.includes('app') ? 'on' : ''}" data-v="app" title="Drives the real Way app on the connected Android phone">App on phone <b>${count((c) => c.type === 'app')}</b></button>
      </div>
    </div>
    <div class="field">
      <span class="label">Suites ${f.suites.length ? `<a href="#" data-clear="suites">· clear</a>` : '<span style="color:var(--faint)">· all</span>'}</span>
      <div class="chips" data-multi="suites" style="max-height:150px;overflow:auto">${suites.map((s) => `<button type="button" class="chip ${f.suites.includes(s) ? 'on' : ''}" data-v="${esc(s)}">${esc(s)} <b>${count((c) => c.suite === s && f.types.includes(c.type))}</b></button>`).join('') || '<span class="hint">No suites for this selection</span>'}</div>
    </div>
    ${tags.length ? `<div class="field">
      <span class="label">Tags ${f.tags.length ? `<a href="#" data-clear="tags">· clear</a>` : '<span style="color:var(--faint)">· any</span>'}</span>
      <div class="chips" data-multi="tags" style="max-height:110px;overflow:auto">${tags.map((t) => `<button type="button" class="chip ${f.tags.includes(t) ? 'on' : ''}" data-v="${esc(t)}">#${esc(t)}</button>`).join('')}</div>
    </div>` : ''}
    ${f.types.includes('web') ? `
      <label class="switch"><span>Show the browser<small>Headed Chrome, to watch the browser cases</small></span><input type="checkbox" id="headed" ${f.headed ? 'checked' : ''}></label>` : ''}
    <div class="field" style="margin-top:8px"><input type="text" id="label" placeholder="Label (optional) e.g. SR-6619 retest" value="${esc(f.label)}" maxlength="120"></div>
    <button class="btn primary big" id="start" type="button" ${execs ? '' : 'disabled'}>▶ Run ${execs} test${execs === 1 ? '' : 's'}</button>
    ${missingTokens ? `<p class="warn">No QA token for <b>${esc(f.env)}</b>: cases that need a login will be skipped. Set <code>SR_TOKEN_${esc(f.env.toUpperCase())}_CONSUMER</code> in the server's environment.</p>` : ''}
  </div>`;
}

function runPanel() {
  const run = state.run;
  if (!run) return `<div class="card"><div class="empty"><b>No runs yet</b>Pick what to test on the left and press Run.</div></div>`;
  const items = run.items || [];
  const c = Object.fromEntries(OUTCOMES.map((o) => [o, items.filter((i) => i.outcome === o).length]));
  const done = items.filter((i) => i.status === 'done').length;
  const runningN = items.filter((i) => i.status === 'running').length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  const rate = passRate(c);
  const ringColor = run.status === 'running' ? 'var(--run)' : c.fail || c.error ? 'var(--fail)' : c.parity ? 'var(--parity)' : 'var(--pass)';
  const dur = run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : Date.now() - new Date(run.startedAt);

  const q = state.query.toLowerCase();
  const shown = items.filter((i) => (state.filter === 'all' || i.outcome === state.filter || (state.filter === 'running' && i.status !== 'done'))
    && (!q || `${i.name} ${i.caseId} ${i.suite} ${i.reason || ''} ${i.jira || ''}`.toLowerCase().includes(q)));
  const order = { fail: 0, error: 1, parity: 2, undefined: 3, skipped: 4, pass: 5 };
  const groups = new Map();
  for (const i of shown) { if (!groups.has(i.suite)) groups.set(i.suite, []); groups.get(i.suite).push(i); }

  return `
  <div class="card">
    <div class="run-head">
      <div class="ring" style="--p:${run.status === 'running' ? pct : rate ?? 0};--ring-color:${ringColor}"><div>${run.status === 'running' ? pct + '%' : rate == null ? '–' : rate + '%'}</div></div>
      <div class="run-meta">
        <h1>${esc(run.label || 'Run')} <span class="pill ${esc(run.status)}">${esc(run.status)}</span></h1>
        <p class="sub">${esc(state.meta?.environments[run.env]?.label || run.env)}${run.parity ? ` · parity vs ${esc(run.legacyEnv)}` : ''} · ${(run.platforms || []).map((p) => PLAT[p]).join(', ')} · ${items.length} tests · ${fmtMs(dur)} · by ${esc(run.triggeredBy)} · ${ago(run.startedAt)}</p>
        ${run.sheet ? `<p class="sub" style="margin-top:2px">Google Sheet: ${run.sheet.status === 'ok' ? `${run.sheet.updated} row${run.sheet.updated === 1 ? '' : 's'} updated${run.sheet.tab ? ` in “${esc(run.sheet.tab)}”` : ''}${run.sheet.notInSheet?.length ? ` · not in the sheet: ${esc(run.sheet.notInSheet.join(', '))}` : ''}${run.sheet.note ? ` · ${esc(run.sheet.note)}` : ''}` : `<span style="color:var(--fail)">not updated: ${esc(run.sheet.error)}</span>`}</p>` : ''}
      </div>
      <div class="row" style="flex:none;gap:8px">
        ${run.status === 'running' ? `<button class="btn sm danger" id="cancel" type="button">Stop</button>` : `<button class="btn sm" id="rerun-failed" type="button" ${c.fail + c.error + c.parity ? '' : 'disabled'}>↻ Re-run failed</button>`}
        ${run.status !== 'running' ? '<button class="btn sm" id="sheet-sync" type="button" title="Write Result / Trace ID / Root cause to the Google Sheet">⇪ Sheet</button>' : ''}
        <a class="btn sm" href="/api/runs/${esc(run.id)}/junit.xml" download="sr-test-hub-${esc(run.id)}.xml" title="JUnit XML for CI">JUnit</a>
        <a class="btn sm" href="/api/runs/${esc(run.id)}/report.json" download="sr-test-hub-${esc(run.id)}.json" title="Full report (redacted)">JSON</a>
      </div>
    </div>
    <div class="bar">${OUTCOMES.map((o) => `<i class="${o}" style="width:${items.length ? (c[o] / items.length) * 100 : 0}%"></i>`).join('')}<i class="running" style="width:${items.length ? (runningN / items.length) * 100 : 0}%"></i></div>
    <div class="stats">${OUTCOMES.map((o) => `<button type="button" class="stat ${o} ${state.filter === o ? 'on' : ''}" data-filter="${o}"><b>${c[o]}</b><span>${LABEL[o]}</span></button>`).join('')}</div>
    ${livePanel()}
    <div class="toolbar">
      <div class="chips">
        <button type="button" class="chip ${state.filter === 'all' ? 'on' : ''}" data-filter="all">All <b>${items.length}</b></button>
        ${run.status === 'running' ? `<button type="button" class="chip ${state.filter === 'running' ? 'on' : ''}" data-filter="running">In progress <b>${items.length - done}</b></button>` : ''}
      </div>
      <span class="spacer"></span>
      <input type="search" id="q" placeholder="Filter by name, suite, Jira, error…" value="${esc(state.query)}">
    </div>
    ${shown.length ? [...groups].sort((a, b) => worst(a[1], order) - worst(b[1], order) || a[0].localeCompare(b[0])).map(([suite, list]) => `
      <div class="group-title">${esc(suite)} <span class="n">${list.length}</span></div>
      ${list.sort((a, b) => (order[a.outcome] ?? 3) - (order[b.outcome] ?? 3) || a.name.localeCompare(b.name)).map(itemRow).join('')}`).join('')
      : `<div class="empty"><b>Nothing here</b>No tests match this filter.</div>`}
  </div>`;
}

const worst = (list, order) => Math.min(...list.map((i) => order[i.outcome] ?? 3));

function itemRow(i) {
  const st = i.status === 'done' ? i.outcome : i.status;
  const [tcls, tlabel] = TYPE[i.type] || ['api', i.type];
  return `<div class="item" data-item="${esc(i.key)}" tabindex="0" role="button">
    <span class="dot ${esc(st)}">${i.status === 'running' ? '' : GLYPH[st] || ''}</span>
    <div style="min-width:0"><div class="name">${esc(i.name)}</div><div class="reason">${esc(i.reason || (i.status === 'running' ? 'running…' : i.status === 'queued' ? 'queued' : i.parityVerdict === 'match' ? 'matches legacy' : ''))}</div></div>
    <span class="tag ${tcls}">${tlabel}</span>
    <span class="tag plat ${esc(i.platform)}">${PLAT[i.platform] || esc(i.platform)}</span>
    <span class="ms">${fmtMs(i.ms)}</span>
  </div>`;
}

function runView() {
  return `<div class="grid"><div>${launcher()}</div><div>${runPanel()}</div></div>`;
}

/* ---------------- HISTORY ---------------- */
function historyView() {
  const runs = state.runs;
  return `<div style="display:flex;align-items:end;justify-content:space-between;margin-bottom:16px"><div><h1>Run history</h1><p class="sub">Every run is kept with its results, so the team can compare a fix before and after.</p></div></div>
  <div class="card" style="overflow:auto">${runs.length ? `<table class="runs-table">
    <thead><tr><th>Run</th><th>Environment</th><th>Result</th><th>Pass rate</th><th class="hide-sm">By</th><th class="hide-sm">When</th></tr></thead>
    <tbody>${runs.map((r) => {
      const c = r.counts || {};
      const total = r.total || 1;
      const rate = passRate(c);
      return `<tr data-run="${esc(r.id)}">
        <td><b>${esc(r.label || r.id)}</b><div class="sub" style="font-size:12px">${(r.platforms || []).map((p) => PLAT[p]).join(' · ')} · ${r.total} tests</div></td>
        <td>${esc(r.env)}${r.parity ? `<div class="sub" style="font-size:12px">vs ${esc(r.legacyEnv)}</div>` : ''}</td>
        <td><div class="mini">${OUTCOMES.map((o) => `<i class="${o}" style="width:${((c[o] || 0) / total) * 100}%"></i>`).join('')}</div>
            <div class="sub" style="font-size:12px">${c.fail || 0} failed · ${c.parity || 0} parity · ${c.error || 0} errors</div></td>
        <td>${r.status === 'running' ? '<span class="pill running">running</span>' : `<span class="rate" style="color:${rate == null ? 'var(--faint)' : rate >= 95 ? 'var(--pass)' : rate >= 75 ? 'var(--parity)' : 'var(--fail)'}">${rate == null ? '–' : rate + '%'}</span>`}</td>
        <td class="hide-sm">${esc(r.triggeredBy)}</td>
        <td class="hide-sm">${ago(r.startedAt)}</td>
      </tr>`;
    }).join('')}</tbody></table>` : `<div class="empty"><b>No runs yet</b>Start one from the Run tab.</div>`}</div>`;
}

/* ---------------- CASES ---------------- */
/** Status of one case on the Test cases tab: automated ones by their latest real run, manual ones by their note. */
const CASE_STATUS = {
  pass: { label: 'Automated · Passed', color: 'var(--pass)' },
  fail: { label: 'Automated · Failed', color: 'var(--fail)' },
  error: { label: 'Automated · Error', color: 'var(--fail)' },
  parity: { label: 'Automated · Parity diff', color: 'var(--parity)' },
  notrun: { label: 'Automated · Not run yet', color: 'var(--muted)' },
  blocked: { label: 'Not automated · Blocked', color: 'var(--parity)' },
  manual: { label: 'Not automated', color: 'var(--faint)' },
};
const CASE_FILTERS = [
  ['all', 'All'], ['automated', 'Automated'], ['pass', 'Passed'], ['fail', 'Failed'], ['notrun', 'Not run yet'],
  ['notautomated', 'Not automated'], ['blocked', 'Blocked'],
];
function caseStatus(c, latest) {
  if (c.type === 'manual') return /^\s*blocked/i.test(c.automationNote || '') ? 'blocked' : 'manual';
  const l = latest[c.id];
  return l ? (CASE_STATUS[l.outcome] ? l.outcome : 'fail') : 'notrun';
}
const inFilter = (f, s) => f === 'all'
  || (f === 'automated' && !['blocked', 'manual'].includes(s))
  || (f === 'notautomated' && ['blocked', 'manual'].includes(s))
  || (f === 'fail' && ['fail', 'error', 'parity'].includes(s))
  || f === s;

function casesView() {
  const cat = state.catalog;
  if (!cat) return '';
  const q = state.query.toLowerCase();
  const latest = state.latest || {};
  const filter = state.caseFilter || 'all';
  const all = cat.items.filter((c) => c.type !== 'e2e').map((c) => ({ c, s: caseStatus(c, latest) }));
  const count = (f) => all.filter((x) => inFilter(f, x.s)).length;
  const match = ({ c }) => !q || `${c.id} ${c.name} ${c.suite} ${c.section || ''} ${c.testCaseId || ''} ${(c.tags || []).join(' ')} ${c.jira || ''} ${c.summary || ''} ${c.automationNote || ''} ${c.preconditions || ''}`.toLowerCase().includes(q);
  const shown = all.filter(match).filter((x) => inFilter(filter, x.s));
  const bySection = new Map();
  for (const x of shown) {
    const k = x.c.section || x.c.suite;
    if (!bySection.has(k)) bySection.set(k, []);
    bySection.get(k).push(x);
  }
  const n = (v, color, label) => (v ? ` <span class="n" style="color:${color}">${v} ${label}</span>` : '');
  const sectionSummary = (list) => {
    const k = (f) => list.filter((x) => inFilter(f, x.s)).length;
    return `${n(k('automated'), 'var(--text)', 'automated')}${n(k('pass'), 'var(--pass)', 'passed')}${n(k('fail'), 'var(--fail)', 'failed')}${n(k('notrun'), 'var(--muted)', 'not run')}${n(k('notautomated'), 'var(--faint)', 'not automated')}`;
  };
  const pill = (s, c) => `<span class="tag" style="color:${CASE_STATUS[s].color};font-weight:600;border-color:currentColor"${latest[c.id] ? ` title="last run ${esc(latest[c.id].runId)}"` : ''}>${CASE_STATUS[s].label}</span>`;
  const byId = (a, b) => String(a.c.testCaseId || a.c.id).localeCompare(String(b.c.testCaseId || b.c.id), undefined, { numeric: true });
  const order = (x) => (['blocked', 'manual'].includes(x.s) ? 1 : 0);

  return `<div style="display:flex;align-items:end;gap:16px;margin-bottom:12px;flex-wrap:wrap">
      <div style="flex:1"><h1>Test cases</h1><p class="sub">${all.length} cases · <b style="color:var(--text)">${count('automated')}</b> automated
        (<span style="color:var(--pass)">${count('pass')} passed</span> · <span style="color:var(--fail)">${count('fail')} failed</span> · ${count('notrun')} not run yet, on their latest run)
        · <b>${count('notautomated')}</b> not automated (${count('blocked')} blocked). Automated cases live in <code>cases/*.json</code>.</p></div>
      <input type="search" id="q" placeholder="Search cases…" value="${esc(state.query)}" style="max-width:280px">
      <button class="btn primary" id="new-case" type="button">＋ New case</button>
    </div>
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:14px">${CASE_FILTERS.map(([f, label]) => `<button class="btn sm${filter === f ? ' primary' : ''}" data-case-filter="${f}" type="button">${label} <span style="opacity:.7">${count(f)}</span></button>`).join('')}</div>
    ${(cat.suites || []).filter((s) => s.error).map((s) => `<p class="warn">${esc(s.file)}: ${esc(s.error)}</p>`).join('')}
    <div class="card" style="margin-bottom:20px">
      ${[...bySection].sort((a, b) => a[0].localeCompare(b[0])).map(([section, list]) => `<details class="manual-section" data-sec="s:${esc(section)}"${openSections.has('s:' + section) || q ? ' open' : ''}>
        <summary class="group-title" style="cursor:pointer">${esc(section)} <span class="n">${list.length}</span>${sectionSummary(list)}</summary>
        ${list.sort((a, b) => order(a) - order(b) || byId(a, b)).map(({ c, s }) => `<div class="case-row">
          <div style="min-width:0"><b>${esc(c.name)}</b> <code>${esc(c.testCaseId || c.id)}</code>
            <div class="meta">${pill(s, c)}${c.type === 'manual' ? `<span class="tag">${(c.manualSteps || []).length} steps</span>` : `<span class="tag ${TYPE[c.type][0]}">${TYPE[c.type][1]}</span>`}${c.pays ? '<span class="tag" style="color:var(--parity)">pays (test card)</span>' : ''}${(c.platforms || []).map((p) => `<span class="tag ${p}">${PLAT[p]}</span>`).join('')}
              ${c.steps && c.type === 'api' ? `<span class="tag">${c.steps.length} steps</span>` : ''}
              ${(c.legacy || c.steps?.some((st) => st.legacy)) ? '<span class="tag" style="color:var(--parity)">legacy parity</span>' : ''}
              ${c.auth && c.auth !== 'none' ? `<span class="tag">🔒 ${esc(c.auth)}</span>` : ''}
              ${c.jira ? `<span class="tag jira">${esc(c.jira)}</span>` : ''}${(c.tags || []).filter((t) => t !== 'automated').map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}</div>
            ${c.type === 'manual' && c.automationNote ? `<div class="reason" style="color:var(--muted);font-size:12.5px">${esc(c.automationNote)}</div>` : ''}</div>
          <div class="row" style="flex:none;gap:6px">${c.type === 'manual'
            ? `<button class="btn sm" data-edit="${esc(c.id)}" type="button">View</button>`
            : `<button class="btn sm" data-run-case="${esc(c.id)}" type="button">▶ Run</button><button class="btn sm" data-edit="${esc(c.id)}" type="button">Edit</button>`}</div>
        </div>`).join('')}
      </details>`).join('') || '<div class="empty"><b>No cases match</b></div>'}
    </div>`;
}

const TEMPLATE = {
  id: 'my-new-case', name: 'Describe what must be true', suite: 'search', type: 'api', jira: 'SR-0000', tags: ['smoke'],
  platforms: ['web', 'ios', 'android'], auth: 'none', safe: true,
  request: { method: 'GET', path: '/ms-listings/api/v1/listings/VendorLocation/6438925/details', query: { serviceType: 'Parking' } },
  expect: { status: 200, maxMs: 3000, assert: [{ path: 'data.listingId', op: 'equals', value: 6438925 }] },
  legacy: { request: { path: '/way-parking-consumer/v1/public/parking/6438925/details', query: {} }, compare: { mode: 'shape', ignore: [], map: {} } },
};

function editCase(id) {
  const c = id ? state.catalog.items.find((x) => x.id === id) : TEMPLATE;
  const upload = id ? '' : `
    <div class="card" style="padding:14px;margin-bottom:14px">
      <b>Upload test cases from Excel</b>
      <p class="sub" style="margin:4px 0 10px">One row per step; rows with the same <code>case_id</code> make one case. <a href="/api/cases/template.xlsx">Download the template</a> (examples + a "How to fill" sheet). .xlsx or .csv, up to 5 MB.</p>
      <input type="file" id="xl-file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv">
      <div id="xl-preview" style="margin-top:10px"></div>
    </div>`;
  const isManual = c?.type === 'manual';
  const manualView = !isManual ? '' : `
    <div class="card" style="padding:14px;margin-bottom:14px">
      <div class="meta" style="margin-bottom:8px"><span class="tag manual">Not automated yet</span>${c.testCaseId ? `<code>${esc(c.testCaseId)}</code>` : ''} <span class="tag">${esc(c.section || c.suite)}</span></div>
      ${c.preconditions ? `<p style="margin:0 0 8px"><b>Preconditions:</b> ${esc(c.preconditions)}</p>` : ''}
      <ol style="margin:0 0 8px;padding-left:20px">${(c.manualSteps || []).map((s) => `<li style="margin-bottom:4px">${esc(s.action)}${s.expected ? `<div style="color:var(--muted);font-size:12.5px">→ ${esc(s.expected)}</div>` : ''}</li>`).join('')}</ol>
      ${c.expected ? `<p style="margin:0"><b>Expected:</b> ${esc(c.expected)}</p>` : ''}
      ${c.automationNote ? `<p class="warn" style="margin:8px 0 0">${esc(c.automationNote)}</p>` : ''}
    </div>`;
  openDrawer(`<h3>${isManual ? esc(c.name) : id ? 'Edit case' : 'New case'}</h3><div class="sub">Saved to <code>cases/&lt;suite&gt;.json</code>. Commit it so the team gets it.</div>`, `${upload}${manualView}
    ${isManual ? '<details><summary>Edit as JSON</summary>' : ''}
    ${id ? '' : '<details><summary>Or write one case as JSON</summary>'}
    <details><summary>Case format cheat-sheet</summary><pre>${esc(`type        "api" (API / App calls) | "web" (browser steps)
platforms   ["web","ios","android"]  → one run per platform, with that client's headers (config/clients.json)
auth        "none" | "consumer" | "admin"  → token from SR_TOKEN_<ENV>_<ROLE> (never in the file)
safe        true = this POST only reads (allowed on read-only environments)
vars        {"lotId": 123} → use as {{lotId}} anywhere
steps       [{name, request, expect, capture:{var: "json.path"}, legacy}]  (or request/expect/legacy at top level)
expect      status (number | [numbers]), maxMs, assert: [{path, op, value}]
  ops       exists notExists equals notEquals type contains matches minLength maxLength length
            gt gte lt lte oneOf notNull notEmpty every(value = assertion for each element)
legacy      request: overrides for the legacy call (path, query, body)
            compare: {mode: "shape"|"values"|"status", legacyPick, rewritePick,
                      map: {"legacy.path": "rewrite.path"}, ignore: ["path.*.x"], fields: ["listingId"]}
web steps   goto{path} · waitFor/expectVisible{text|selector} · expectText{text} · expectCount{selector,min}
            click{text|selector} · fill{selector,value} · press{key} · expectCall{url(regex),method,status}`)}</pre></details>
    <textarea id="case-json" rows="26" spellcheck="false">${esc(JSON.stringify(c && (({ app, file, summary, readOnly, ...rest }) => rest)(c), null, 2))}</textarea>
    <ul class="errors" id="case-errors"></ul>
    <div class="modal-actions">
      <button class="btn primary" id="save-case" type="button">Save</button>
      ${id ? `${isManual ? '' : '<button class="btn" id="try-case" type="button">Save &amp; run</button>'}<span style="flex:1"></span><button class="btn danger" id="delete-case" type="button">Delete</button>` : ''}
    </div>${id && !isManual ? '' : '</details>'}`);
  if (!id) wireUpload();
  const doSave = async () => {
    let parsed;
    try { parsed = JSON.parse($('#case-json').value); } catch (e) { $('#case-errors').innerHTML = `<li>${esc(e.message)}</li>`; return null; }
    try {
      await api('/api/cases', { method: 'POST', body: JSON.stringify({ case: parsed, previousId: id }) });
      toast('Saved');
      await refreshCatalog();
      return parsed;
    } catch (e) {
      $('#case-errors').innerHTML = (e.body?.errors || [e.message]).map((x) => `<li>${esc(x)}</li>`).join('');
      return null;
    }
  };
  $('#save-case').onclick = async () => { if (await doSave()) { closeDrawer(); render(); } };
  if (id) {
    if ($('#try-case')) $('#try-case').onclick = async () => { const c2 = await doSave(); if (c2) { closeDrawer(); startRun({ ids: [c2.id], types: [c2.type || 'api'] }); } };
    $('#delete-case').onclick = async () => {
      if (!confirm(`Delete case "${id}" from its suite file?`)) return;
      await fetch(`/api/cases/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast('Deleted'); closeDrawer(); await refreshCatalog(); render();
    };
  }
}

function wireUpload() {
  const input = $('#xl-file');
  const box = $('#xl-preview');
  let file = null;
  const post = async (save) => {
    const res = await fetch(`/api/cases/import${save ? '?save=1' : ''}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': file.name }, body: await file.arrayBuffer() });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && !body.saved) throw new Error(body.error || (body.failed || []).map((f) => `${f.id}: ${f.errors.join('; ')}`).join(' · ') || res.statusText);
    return body;
  };
  input.onchange = async () => {
    file = input.files[0];
    if (!file) { box.innerHTML = ''; return; }
    box.innerHTML = '<p class="sub">Reading…</p>';
    let r;
    try { r = await post(false); } catch (e) { box.innerHTML = `<ul class="errors"><li>${esc(e.message)}</li></ul>`; return; }
    const ok = r.cases.filter((c) => !c.errors.length);
    // a manual sheet can hold hundreds of cases: show one line per section, and only the cases with problems
    const sections = new Map();
    if (r.manual) for (const c of r.cases) { const k = c.case.section || c.case.suite; const s = sections.get(k) || { n: 0, ok: 0, replace: 0 }; s.n++; if (!c.errors.length) s.ok++; if (c.exists && !c.errors.length) s.replace++; sections.set(k, s); }
    const listed = r.manual ? r.cases.filter((c) => c.errors.length) : r.cases;
    box.innerHTML = `
      ${r.errors.length ? `<ul class="errors">${r.errors.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${r.manual ? `<p style="margin:0 0 8px"><b>Manual test cases</b> (steps in plain words). They are imported as <span class="tag manual">Not automated yet</span>, listed by section, and not run until each one is automated.</p>
        <table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:8px"><thead><tr><th style="text-align:left">Section</th><th style="text-align:right">Cases</th><th style="text-align:right">Ready</th><th style="text-align:right">Updates existing</th></tr></thead>
        <tbody>${[...sections].sort((a, b) => b[1].n - a[1].n).map(([k, s]) => `<tr><td>${esc(k)}</td><td style="text-align:right">${s.n}</td><td style="text-align:right">${s.ok}</td><td style="text-align:right">${s.replace || ''}</td></tr>`).join('')}</tbody></table>` : ''}
      ${listed.map((c) => `<div class="case-row" style="padding:8px 0">
        <div style="min-width:0"><span class="dot ${c.errors.length ? 'fail' : 'pass'}">${c.errors.length ? GLYPH.fail : GLYPH.pass}</span>
          <b>${esc(c.case.name || c.case.id)}</b> <code>${esc(c.case.id)}</code>
          <div class="meta"><span class="tag ${TYPE[c.case.type]?.[0] || ''}">${esc(TYPE[c.case.type]?.[1] || c.case.type)}</span>
            <span class="tag">${c.case.steps?.length || 0} steps</span><span class="tag">${esc(c.case.suite)}</span>
            <span class="tag">rows ${esc(c.rows)}</span>${c.exists ? '<span class="tag" style="color:var(--parity)">replaces existing case</span>' : '<span class="tag" style="color:var(--pass)">new</span>'}</div>
          ${c.errors.length ? `<ul class="errors">${c.errors.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div></div>`).join('')}
      <div class="modal-actions">
        <button class="btn primary" id="xl-save" type="button" ${ok.length ? '' : 'disabled'}>Save ${ok.length} case${ok.length === 1 ? '' : 's'}</button>
        ${ok.length < r.cases.length ? `<span class="sub">${r.cases.length - ok.length} with errors will be skipped: fix them in the sheet and upload again.</span>` : ''}
      </div>`;
    $('#xl-save').onclick = async () => {
      $('#xl-save').disabled = true;
      try {
        const s = await post(true);
        toast(`Saved ${s.saved.length} case${s.saved.length === 1 ? '' : 's'}${s.failed.length ? `, ${s.failed.length} skipped` : ''}`);
        await refreshCatalog();
        closeDrawer();
        render();
      } catch (e) { box.insertAdjacentHTML('beforeend', `<ul class="errors"><li>${esc(e.message)}</li></ul>`); $('#xl-save').disabled = false; }
    };
  };
}

/* ---------------- item detail ---------------- */
async function showItem(key) {
  const run = state.run;
  let item;
  try { item = await api(`/api/runs/${encodeURIComponent(run.id)}/items/${encodeURIComponent(key)}`); } catch (e) { toast(e.message); return; }
  const st = item.status === 'done' ? item.outcome : item.status;
  const file = (f) => `/api/runs/${encodeURIComponent(run.id)}/files/${f.split('/').map(encodeURIComponent).join('/')}`;
  const steps = (item.steps || []).map((s, n) => `
    <div class="step">
      <div class="step-head"><span class="dot ${esc(s.outcome || 'skipped')}">${GLYPH[s.outcome] || ''}</span>${n + 1}. ${esc(s.name)}<span class="ms">${fmtMs(s.ms ?? s.response?.ms)}</span></div>
      <div class="step-body">
        ${s.reason ? `<p class="warn" style="margin-top:0">${esc(s.reason)}</p>` : ''}
        ${s.response ? `<div class="reqline"><b>${esc(s.response.method)}</b> ${esc(s.response.url)}<br>→ ${s.response.error ? `<span style="color:var(--fail)">${esc(s.response.error)}</span>` : `HTTP ${esc(s.response.status)}`} · ${fmtMs(s.response.ms)}${s.response.traceId ? ` · trace ${esc(s.response.traceId)}` : ''}</div>` : ''}
        ${s.assertions?.length ? `<ul class="asserts">${s.assertions.map((a) => `<li class="${a.ok ? 'ok' : 'bad'}">${esc(a.message)}</li>`).join('')}</ul>` : ''}
        ${s.parity ? parityBox(s.parity, s.legacyResponse) : ''}
        ${s.response?.requestBody !== undefined ? `<details><summary>Request body</summary><pre>${esc(JSON.stringify(s.response.requestBody, null, 2))}</pre></details>` : ''}
        ${s.response?.bodyPreview ? `<details ${s.outcome === 'fail' ? 'open' : ''}><summary>Response (rewrite)</summary><pre>${esc(s.response.bodyPreview)}</pre></details>` : ''}
        ${s.legacyResponse?.bodyPreview ? `<details><summary>Response (legacy ${esc(s.legacyResponse.env)})</summary><pre>${esc(s.legacyResponse.bodyPreview)}</pre></details>` : ''}
        ${s.calls?.length ? `<details><summary>API calls (${s.calls.length})</summary><pre>${esc(s.calls.map((c) => `${c.method} ${c.status} ${c.url}`).join('\n'))}</pre></details>` : ''}
        ${s.shot ? `<a href="${file(s.shot)}" target="_blank" rel="noopener"><img class="shot" loading="lazy" src="${file(s.shot)}" alt="Screenshot after ${esc(s.name)}"></a>` : ''}
      </div>
    </div>`).join('');
  openDrawer(`<h3>${esc(item.name)}</h3>
    <div class="badges"><span class="dot ${esc(st)}">${GLYPH[st] || ''}</span><b>${esc(LABEL[st] || st)}</b>
    <span class="tag ${esc(item.platform)}">${PLAT[item.platform]}</span><span class="tag ${TYPE[item.type][0]}">${TYPE[item.type][1]}</span>${item.jira ? `<span class="tag jira">${esc(item.jira)}</span>` : ''}<span class="tag">${fmtMs(item.ms)}</span></div>`, `
    ${item.reason ? `<p class="warn" style="margin-top:0">${esc(item.reason)}</p>` : ''}
    <dl class="kv"><dt>Case</dt><dd><code>${esc(item.caseId)}</code></dd><dt>Suite</dt><dd>${esc(item.suite)}</dd>${item.device ? `<dt>Device</dt><dd>${esc(item.device)}</dd>` : ''}${item.exitCode != null ? `<dt>Exit code</dt><dd>${esc(item.exitCode)}</dd>` : ''}</dl>
    ${steps || '<p class="sub">No steps recorded.</p>'}
    ${item.db ? dbBox(item.db) : ''}
    ${item.failedCalls?.length ? `<h4>Failed API calls</h4><pre>${esc(item.failedCalls.map((c) => `[${c.step}] ${c.method} ${c.status} ${c.url}`).join('\n'))}</pre>` : ''}
    ${item.consoleErrors?.length ? `<h4>Console errors</h4><pre>${esc(item.consoleErrors.join('\n'))}</pre>` : ''}
    ${item.notes?.length ? `<h4>Notes</h4><pre>${esc(item.notes.join('\n'))}</pre>` : ''}
    ${item.logTail ? `<details><summary>Script output (last lines)</summary><pre>${esc(item.logTail)}</pre></details>` : ''}
    <div id="fix-box"></div>
    <div class="modal-actions"><button class="btn" id="rerun-one" type="button">↻ Re-run this test</button>${item.type !== 'e2e' ? '<button class="btn" id="edit-one" type="button">Edit case</button>' : ''}</div>`);
  $('#rerun-one').onclick = () => { closeDrawer(); startRun({ ids: [item.caseId], types: [item.type], platforms: [item.platform], e2ePlatforms: [item.platform] }); };
  const ed = $('#edit-one');
  if (ed) ed.onclick = () => editCase(item.caseId);
  if (['fail', 'error', 'parity'].includes(st)) showFixes(item.caseId);
}

/* ---------------- suggested fixes (written by Claude into fixes/) ---------------- */
const diffHtml = (patch) => patch.split('\n').map((l) => {
  const cls = /^(\+\+\+|---)/.test(l) ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
  return `<span class="${cls}">${esc(l)}</span>`;
}).join('\n');

async function showFixes(caseId) {
  const box = $('#fix-box');
  if (!box) return;
  let fixes;
  try { fixes = await api(`/api/fixes?case=${encodeURIComponent(caseId)}`); } catch { return; }
  if (!fixes.length) return;
  box.innerHTML = fixes.map((f) => `
    <div class="fix" data-fix="${esc(f.id)}">
      <h4>🔧 Suggested fix <span class="tag">${f.kind === 'product' ? 'Product code' : 'Test case'}</span>${f.status === 'pr-open' ? '<span class="tag pass">PR open</span>' : f.status === 'applied' ? '<span class="tag pass">Applied</span>' : ''}</h4>
      <p class="fix-title"><b>${esc(f.title)}</b></p>
      ${f.why ? `<p>${esc(f.why)}</p>` : ''}
      ${f.verified ? `<p class="sub">Checked: ${esc(f.verified)}</p>` : ''}
      <p class="sub">Repo <code>${esc(f.repo)}</code>${f.base ? ` · into <code>${esc(f.base)}</code>` : ''}${f.target.canPr ? '' : ` · <span style="color:var(--parity)">${esc(f.target.why)}</span>`}</p>
      <details ${f.status === 'pr-open' ? '' : 'open'}><summary>Change</summary><pre class="diff">${diffHtml(f.patch)}</pre></details>
      <div class="fix-actions">
        ${f.status === 'pr-open' && f.prUrl ? `<a class="btn primary" href="${esc(f.prUrl)}" target="_blank" rel="noopener">View PR ↗</a>` : `
          ${f.target.canPr ? `<input class="fix-jira" placeholder="Jira key${f.kind === 'product' ? ' (needed)' : ' (optional)'}" value="${esc(f.jira || '')}" size="12" aria-label="Jira ticket">
          <button class="btn primary fix-pr" type="button">Open PR</button>` : ''}
          ${f.target.canApplyHere && f.status !== 'applied' ? '<button class="btn fix-apply" type="button">Apply here</button>' : ''}`}
        <span class="fix-msg sub"></span>
      </div>
    </div>`).join('');
  box.querySelectorAll('.fix').forEach((el) => {
    const f = fixes.find((x) => x.id === el.dataset.fix);
    const msg = el.querySelector('.fix-msg');
    const busy = (on, text) => { el.querySelectorAll('button').forEach((b) => { b.disabled = on; }); msg.textContent = text || ''; };
    const pr = el.querySelector('.fix-pr');
    if (pr) pr.onclick = async () => {
      const jira = el.querySelector('.fix-jira')?.value.trim() || '';
      if (f.kind === 'product' && !jira) { msg.textContent = 'Add the Jira ticket first.'; return; }
      if (!confirm(`Open a draft PR in ${f.repo} into ${f.base}?\n\nThis pushes a new branch to GitHub with your gh login.`)) return;
      busy(true, 'Opening the PR…');
      try {
        const r = await api(`/api/fixes/${encodeURIComponent(f.id)}/pr`, { method: 'POST', body: JSON.stringify({ jira }) });
        toast(r.existing ? 'PR already open' : 'Draft PR opened');
        showFixes(caseId);
      } catch (e) { busy(false, e.message); }
    };
    const ap = el.querySelector('.fix-apply');
    if (ap) ap.onclick = async () => {
      if (!confirm(`Apply "${f.title}" to this hub's files?`)) return;
      busy(true, 'Applying…');
      try { await api(`/api/fixes/${encodeURIComponent(f.id)}/apply`, { method: 'POST', body: '{}' }); toast('Fix applied: re-run the test'); showFixes(caseId); } catch (e) { busy(false, e.message); }
    };
  });
}

/** The case's database check, run by the Way Test Station (read-only) after the case passes. */
function dbBox(db) {
  const st = { pending: 'Waiting for the Way Test Station', pass: 'Database matches', fail: 'Database does not match' }[db.status] || db.status;
  const cls = db.status === 'pass' ? 'pass' : db.status === 'fail' ? 'fail' : 'skipped';
  const row = db.rows?.[0];
  return `<h4>Database check (${esc(db.env)})</h4>
    <div class="step"><div class="step-head"><span class="dot ${cls}">${GLYPH[cls] || ''}</span>${esc(st)}${db.checkedAt ? `<span class="ms">${esc(new Date(db.checkedAt).toLocaleTimeString())}</span>` : ''}</div>
    <div class="step-body">
      ${db.note ? `<p class="sub" style="margin-top:0">${esc(db.note)}</p>` : ''}
      ${db.assertions?.length ? `<ul class="asserts">${db.assertions.map((a) => `<li class="${a.ok ? 'ok' : 'bad'}">${esc(a.message)}</li>`).join('')}</ul>` : `<ul class="asserts">${(db.expect || []).map((a) => `<li>${esc(`${a.path} ${a.op}${a.value !== undefined ? ' ' + JSON.stringify(a.value) : ''}`)}</li>`).join('')}</ul>`}
      ${row ? `<details open><summary>Row found</summary><pre>${esc(Object.entries(row).map(([k, v]) => `${k}: ${v}`).join('\n'))}</pre></details>` : ''}
      <details><summary>Query</summary><pre>${esc(db.sql)}</pre></details>
    </div></div>`;
}

function parityBox(p, legacy) {
  const c = p.counts || {};
  const ref = esc(state.run?.legacyEnv || 'legacy');
  const head = p.verdict === 'match' ? `✓ Matches ${ref}` : p.verdict === 'diff' ? `≠ Differs from ${ref}` : '? Parity not verified';
  const stats = p.mode && p.mode !== 'status' ? ` · ${c.matched || 0}/${c.verified || 0} fields match${c.missing ? ` · <span class="k-missing">${c.missing} missing</span>` : ''}${c.nulled ? ` · <span class="k-nulled">${c.nulled} null</span>` : ''}${c.different ? ` · <span class="k-different">${c.different} type changes</span>` : ''}${c.valueDiffs ? ` · <span class="k-value">${c.valueDiffs} value diffs</span>` : ''}${c.extra ? ` · <span class="k-extra">${c.extra} new</span>` : ''}${c.omittedNull ? ` · <span class="k-omittedNull">${c.omittedNull} null left out</span>` : ''}` : '';
  const rows = (p.items || []).filter((i) => i.kind !== 'extra' || (p.items.length < 60));
  return `<div class="parity-box ${esc(p.verdict)}"><b>${head}</b>${stats}
    ${p.note ? `<div class="sub">${esc(p.note)}</div>` : ''}
    ${legacy && !legacy.error ? `<div class="sub" style="font-family:var(--mono);font-size:12px">${esc(legacy.env)}: ${esc(legacy.method)} ${esc(legacy.url)} → ${esc(legacy.status)} · ${fmtMs(legacy.ms)}</div>` : ''}
    ${(p.notes || []).map((n) => `<div class="sub" style="font-size:12px">ℹ ${esc(n)}</div>`).join('')}
    ${rows.length ? `<table class="ptable"><thead><tr><th>Kind</th><th>Legacy</th><th>Rewrite</th><th>Detail</th></tr></thead><tbody>${rows.slice(0, 120).map((i) => `
      <tr><td class="k-${esc(i.kind)}">${esc(i.kind)}</td><td><code>${esc(i.legacyPath || '')}</code></td><td>${i.kind === 'missing' ? '<span style="color:var(--faint)">not in rewrite</span>' : `<code>${esc(i.rewritePath || '')}</code>`}</td>
      <td>${esc(i.note || (i.kind === 'value' ? `${JSON.stringify(i.legacyValue)} → ${JSON.stringify(i.rewriteValue)}` : [i.legacyType, i.rewriteType].filter(Boolean).join(' → ')))}</td></tr>`).join('')}</tbody></table>` : ''}
  </div>`;
}

/* ---------------- drawer ---------------- */
function openDrawer(title, body) {
  $('#drawer-title').innerHTML = title;
  $('#drawer-body').innerHTML = body;
  $('#drawer').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('open');
  $('#drawer-body').scrollTop = 0;
}
function closeDrawer() {
  $('#drawer').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('open');
}
document.querySelectorAll('[data-close]').forEach((el) => (el.onclick = closeDrawer));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

/* ---------------- actions ---------------- */
async function startRun(overrides = {}, { stay = false } = {}) {
  const f = state.form;
  const body = {
    env: f.env, legacyEnv: f.legacyEnv, parity: f.parity, platforms: f.platforms, types: f.types,
    suites: f.suites, tags: f.tags, headed: f.headed, readOnly: f.readOnly, label: f.label, ...overrides,
  };
  try {
    const r = await api('/api/runs', { method: 'POST', body: JSON.stringify(body) });
    toast(`Started ${r.total} test${r.total === 1 ? '' : 's'}`);
    state.run = await api(`/api/runs/${r.id}`);
    state.filter = 'all';
    if (stay) return render();
    if (location.hash !== `#/runs/${r.id}`) location.hash = `#/runs/${r.id}`; else render();
  } catch (e) { toast(e.message); }
}

function bind() {
  const f = state.form;
  const persist = () => { save('form', f); render(); };
  const on = (sel, ev, fn) => { const el = $(sel); if (el) el.addEventListener(ev, fn); };
  on('#env', 'change', (e) => {
    f.env = e.target.value;
    if (f.legacyEnv === f.env) f.legacyEnv = f.env === 'staging' ? 'newqa' : 'staging';
    persist();
  });
  on('#legacyEnv', 'change', (e) => { f.legacyEnv = e.target.value; persist(); });
  on('#parity', 'change', (e) => { f.parity = e.target.checked; persist(); });
  on('#headed', 'change', (e) => { f.headed = e.target.checked; persist(); });
  on('#readOnly', 'change', (e) => { f.readOnly = e.target.checked; persist(); });
  on('#label', 'input', (e) => { f.label = e.target.value; save('form', f); });
  document.querySelectorAll('[data-multi]').forEach((group) => group.addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    const k = group.dataset.multi;
    const v = b.dataset.v;
    f[k] = f[k].includes(v) ? f[k].filter((x) => x !== v) : [...f[k], v];
    if (k === 'types') { f.suites = []; f.tags = []; }
    persist();
  }));
  document.querySelectorAll('[data-clear]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); f[a.dataset.clear] = []; persist(); }));
  on('#start', 'click', () => startRun());
  on('#live-toggle', 'click', () => { live.hidden = !live.hidden; save('live', { hidden: live.hidden }); render(); });
  document.querySelectorAll('.app-calls').forEach((l) => { l.scrollTop = l.scrollHeight; });
  on('#cancel', 'click', async () => { await api(`/api/runs/${state.run.id}/cancel`, { method: 'POST' }).catch(() => {}); toast('Stopping…'); });
  on('#sheet-sync', 'click', async () => {
    try {
      const s = await api(`/api/runs/${encodeURIComponent(state.run.id)}/sheet`, { method: 'POST' });
      toast(s.status === 'ok' ? `Sheet: ${s.updated} row(s) updated` : `Sheet not updated: ${s.error}`);
      state.run.sheet = s; render();
    } catch (e) { toast(e.message); }
  });
  on('#rerun-failed', 'click', () => {
    const bad = state.run.items.filter((i) => ['fail', 'error', 'parity'].includes(i.outcome));
    startRun({ ids: [...new Set(bad.map((i) => i.caseId))], types: [...new Set(bad.map((i) => i.type))], platforms: [...new Set(bad.map((i) => i.platform))], e2ePlatforms: [...new Set(bad.filter((i) => i.type === 'e2e').map((i) => i.platform))], env: state.run.env, parity: state.run.parity, legacyEnv: state.run.legacyEnv || f.legacyEnv, suites: [], tags: [], label: `Re-run failed of ${state.run.label || state.run.id}` });
  });
  document.querySelectorAll('[data-case-filter]').forEach((b) => b.addEventListener('click', () => { state.caseFilter = b.dataset.caseFilter; render(); }));
  document.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { state.filter = state.filter === b.dataset.filter ? 'all' : b.dataset.filter; render(); }));
  on('#q', 'input', (e) => {
    state.query = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const q = $('#q'); q.focus(); q.setSelectionRange(pos, pos);
  });
  document.querySelectorAll('[data-item]').forEach((el) => {
    el.addEventListener('click', () => showItem(el.dataset.item));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') showItem(el.dataset.item); });
  });
  document.querySelectorAll('[data-run]').forEach((el) => el.addEventListener('click', () => (location.hash = `#/runs/${el.dataset.run}`)));
  document.querySelectorAll('[data-edit]').forEach((el) => el.addEventListener('click', () => editCase(el.dataset.edit)));
  document.querySelectorAll('[data-run-case]').forEach((el) => el.addEventListener('click', () => {
    const c = state.catalog.items.find((x) => x.id === el.dataset.runCase);
    startRun({ ids: [c.id], types: [c.type], suites: [], tags: [], label: c.name });
  }));
  on('#new-case', 'click', () => editCase(null));
}

/* ---------------- WATCH view: desktop Chrome and the Android device side by side ---------------- */
const watch = { android: null, timer: null, frames: {} };

function watchView() {
  const envs = Object.entries(state.meta?.environments || {}).filter(([, v]) => v.kind === 'rewrite');
  return `<div id="watch-root" class="watch">
    <div class="card card-pad watch-bar">
      <div class="wb-title"><b>Watch live</b><span class="sub" id="w-run">no run yet</span></div>
      <span class="spacer"></span>
      <select id="w-env" aria-label="Environment">${envs.map(([k, v]) => `<option value="${esc(k)}" ${k === state.form.env ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select>
      <button class="btn primary" id="w-start" type="button">▶ Run browser + app cases</button>
      <button class="btn" id="w-cancel" type="button" hidden>Stop</button>
    </div>
    <div class="watch-grid">
      <section class="watch-pane">
        <div class="pane-head"><b>Desktop · Google Chrome</b><span id="w-web-badge"></span></div>
        <div class="handoff" id="w-web-handoff" hidden></div>
        <div class="device browser big" id="w-web" data-item="">
          <div class="chrome"><i></i><i></i><i></i><div class="addr">🔒 <span id="w-web-url"></span></div></div>
          <div class="viewport" id="w-web-view"><div class="screen-wait">Desktop browser cases show here as they run</div></div>
        </div>
        <div class="watch-cap"><div class="screen-name" id="w-web-name"></div><div class="screen-step" id="w-web-step"></div></div>
      </section>
      <section class="watch-pane phone-pane">
        <div class="pane-head"><b id="w-and-title">Android</b><span id="w-and-badge"></span></div>
        <div class="handoff" id="w-and-handoff" hidden></div>
        <div class="device phone android big">
          <div class="bezel"><div class="cam"></div><div class="screen" id="w-and-screen"><div class="screen-wait">connecting…</div></div></div>
        </div>
        <div class="phone-keys" id="w-keys" hidden>
          <button class="btn sm" data-key="back" type="button" title="Back">◀</button>
          <button class="btn sm" data-key="home" type="button" title="Home">●</button>
          <button class="btn sm" data-key="recents" type="button" title="Recent apps">■</button>
        </div>
        <div class="watch-cap"><div class="screen-name" id="w-and-name"></div><div class="screen-step" id="w-and-step"></div></div>
        <div class="app-calls watch-calls" id="w-and-calls" hidden></div>
        <div id="w-and-setup"></div>
      </section>
    </div>
    <div class="card card-pad"><div class="pane-head"><b>Steps as they happen</b></div><div id="w-feed" class="watch-feed"><div class="sub">Start a run to see each step here.</div></div></div>
  </div>`;
}

/** The screen to show for a platform: the one running now, else the last one updated. */
function watchPick(platform, type = 'web') {
  const all = [...live.screens.values()].filter((s) => s.type === type && s.platform === platform);
  return all.filter((s) => s.status !== 'done').sort((a, b) => b.updated - a.updated)[0] || all.sort((a, b) => b.updated - a.updated)[0];
}

const badgeHtml = (s) => {
  if (!s) return '';
  const st = s.status === 'done' ? s.outcome : 'running';
  return `<span class="screen-badge ${esc(st)}">${st === 'running' ? '● live' : esc(LABEL[st] || st)}</span>`;
};

function setFrame(boxId, s, alt) {
  const box = $(boxId);
  if (!box || !s?.frame || watch.frames[boxId] === s.frame) return;
  watch.frames[boxId] = s.frame;
  let img = box.querySelector('img.live-frame');
  if (!img) { box.innerHTML = `<img class="live-frame" alt="${esc(alt)}">`; img = box.querySelector('img'); }
  img.src = 'data:image/jpeg;base64,' + s.frame;
}

function patchWatch() {
  if (!$('#watch-root')) return;
  const r = state.run;
  $('#w-run').textContent = r ? `${r.label || r.id} · ${r.env} · ${r.status === 'running' ? 'running' : r.status}` : 'no run yet';
  $('#w-cancel').hidden = r?.status !== 'running';
  $('#w-start').disabled = r?.status === 'running';

  const web = watchPick('web');
  if (web) {
    setFrame('#w-web-view', web, `Desktop Chrome: ${web.name}`);
    $('#w-web-url').textContent = (web.url || '').replace(/^https?:\/\//, '');
    $('#w-web-name').textContent = web.name;
    $('#w-web-step').textContent = stepText(web);
    $('#w-web-badge').innerHTML = badgeHtml(web);
    $('#w-web').dataset.item = web.key;
  }

  setHandoff('#w-web-handoff', web);
  const and = watchPick('android', 'app');
  setHandoff('#w-and-handoff', and);
  const dev = watch.android?.device;
  $('#w-and-title').textContent = dev ? `Android · ${dev.model || dev.serial}${dev.emulator ? ' (emulator)' : ''}` : 'Android · no phone connected';
  $('#w-keys').hidden = !dev;
  const screenBox = $('#w-and-screen');
  if (dev) {
    // the real device screen: an <img> on the server's stream, created once so it never reconnects
    if (!screenBox.querySelector('#w-and-live')) {
      watch.frames['#w-and-screen'] = null;
      watch.stopVideo?.();
      screenBox.innerHTML = '<canvas id="w-and-live" class="device-live" aria-label="Live Android screen (click to tap)"></canvas>';
      watch.stopVideo = startDeviceVideo(screenBox.querySelector('canvas'));
      // no WebCodecs: fall back to the screenshot stream
      if (!watch.stopVideo) screenBox.innerHTML = '<img id="w-and-live" class="device-live" alt="Live Android screen (click to tap)" src="/api/android/screen">';
      screenBox.querySelector('#w-and-live').addEventListener('click', tapDevice);
    }
  } else {
    if (screenBox.querySelector('#w-and-live')) { watch.stopVideo?.(); watch.stopVideo = null; }
    if (screenBox.querySelector('#w-and-live')) screenBox.innerHTML = '<div class="screen-wait">connecting…</div>';
    screenBox.innerHTML = '<div class="screen-wait">Connect an Android phone to run App cases</div>';
  }
  $('#w-and-name').textContent = and?.name || '';
  $('#w-and-step').textContent = and ? stepText(and) : '';
  $('#w-and-badge').innerHTML = badgeHtml(and);
  const callBox = $('#w-and-calls');
  callBox.hidden = !and?.calls?.length;
  if (and?.calls?.length) { callBox.innerHTML = appCalls({ calls: and.calls.slice(-40) }); callBox.scrollTop = callBox.scrollHeight; }
  $('#w-and-setup').innerHTML = androidSetup();

  const feed = $('#w-feed');
  if (live.feed?.length && live.runId === r?.id) {
    feed.innerHTML = live.feed.slice(-14).reverse().map((f) => `<div class="feed-row"><span class="tag ${esc(f.platform)}">${PLAT[f.platform]}</span><span class="feed-t">${new Date(f.at).toLocaleTimeString()}</span><b>${esc(f.name)}</b><span class="sub">${esc(f.step)}</span></div>`).join('');
  }
}

/** "Your turn" banner while a case waits for a person (e.g. to enter a test card and pay). */
function setHandoff(id, s) {
  const el = $(id);
  if (!el) return;
  const on = s && s.status !== 'done' && s.handoff;
  el.hidden = !on;
  if (on) el.innerHTML = `<b>Your turn</b><span>${esc(s.handoff)}</span>`;
}

function androidSetup() {
  const a = watch.android;
  if (!a) return '';
  if (a.device) return `<div class="setup ok">Connected to <b>${esc(a.device.model || a.device.serial)}</b>. App cases drive the Way app on it; click the screen to tap it yourself.${a.device.emulator ? ' <button class="btn sm" id="w-emu-stop" type="button">Shut down emulator</button>' : ''}</div>`;
  const low = a.freeDiskGb != null && a.freeDiskGb < 8;
  const phones = (a.devices || []).filter((d) => !d.allowed);
  return `<div class="setup">
    <b>No Android device connected.</b> App cases are skipped until one is.
    <ul>
      <li><b>Emulator</b> (AVD <code>${esc(a.avd?.name)}</code>${a.avd?.exists ? '' : ', not created yet'}):
        ${low ? `needs about 8 GB free disk, only <b>${a.freeDiskGb.toFixed(1)} GB</b> free.` : ''}
        <button class="btn sm" id="w-emu-start" type="button" ${low || !a.avd?.exists ? 'disabled' : ''}>Start emulator</button></li>
      <li><b>Phone</b>: ${phones.length ? `${phones.length} connected (${phones.map((d) => esc(d.model || 'phone')).join(', ')}): ` : ''}set <code>ANDROID_SERIAL</code> in <code>.env</code> to its serial and restart the hub. A phone is never used without that.</li>
    </ul></div>`;
}

/**
 * Plays the phone's H.264 screen stream (/api/android/video) on a canvas with WebCodecs: full resolution, ~60 fps,
 * low latency. Returns a stop function, or null when the browser has no VideoDecoder (the PNG stream is used then).
 */
function startDeviceVideo(canvas) {
  if (!('VideoDecoder' in window)) return null;
  const g = canvas.getContext('2d');
  const ctrl = new AbortController();
  let decoder = null;
  let keyed = false;
  let ts = 0;
  let prefix = [];
  const make = () => new VideoDecoder({
    output: (frame) => {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
      g.drawImage(frame, 0, 0);
      frame.close();
    },
    error: () => { keyed = false; },
  });
  const join = (parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const onNal = (nal) => {
    const h = nal[2] === 1 ? 3 : 4;
    const type = nal[h] & 0x1f;
    if (type === 7) { // SPS: (re)configure; Annex B input because no description is given
      const codec = 'avc1.' + [nal[h + 1], nal[h + 2], nal[h + 3]].map((b) => b.toString(16).padStart(2, '0')).join('');
      if (!decoder || decoder.state === 'closed') decoder = make();
      try { decoder.configure({ codec, optimizeForLatency: true }); } catch { /* unsupported profile */ }
      keyed = false;
      prefix = [nal];
      return;
    }
    if (type !== 1 && type !== 5) { prefix.push(nal); return; }
    if (!decoder || decoder.state !== 'configured' || (type === 1 && !keyed)) { prefix = []; return; }
    if (type === 5) keyed = true;
    try { decoder.decode(new EncodedVideoChunk({ type: type === 5 ? 'key' : 'delta', timestamp: (ts += 16_666), data: join([...prefix, nal]) })); } catch { keyed = false; }
    prefix = [];
  };
  // split the byte stream into NAL units at 00 00 01 / 00 00 00 01 start codes
  let buf = new Uint8Array(0);
  let scanFrom = 0;
  let idle;
  const split = (flush) => {
    const starts = [];
    for (let i = Math.max(0, scanFrom); i + 3 <= buf.length; i++) {
      if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) { starts.push(i); i += 2; }
    }
    const all = buf[0] === 0 && buf[1] === 0 ? [0, ...starts.filter((x) => x > 0)] : starts;
    for (let k = 0; k < all.length - 1; k++) onNal(buf.subarray(all[k], all[k + 1]));
    const last = all.length ? all[all.length - 1] : 0;
    if (flush && all.length) { onNal(buf.subarray(last)); buf = new Uint8Array(0); scanFrom = 0; return; }
    buf = buf.slice(last);
    scanFrom = Math.max(1, buf.length - 3);
  };
  (async () => {
    try {
      const res = await fetch('/api/android/video', { signal: ctrl.signal });
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const nb = new Uint8Array(buf.length + value.length);
        nb.set(buf); nb.set(value, buf.length);
        buf = nb;
        split(false);
        // the screen only sends frames when it changes: show the last one once the stream goes quiet
        clearTimeout(idle);
        idle = setTimeout(() => split(true), 60);
      }
    } catch { /* stopped */ }
  })();
  return () => { ctrl.abort(); clearTimeout(idle); try { decoder?.close(); } catch { /* closed */ } };
}

async function tapDevice(e) {
  const el = e.currentTarget;
  const w = el.naturalWidth || el.width;
  const h = el.naturalHeight || el.height;
  if (!w || !h) return;
  // the picture is letterboxed inside the element (object-fit: contain): map the click back to device pixels
  const scale = Math.min(el.clientWidth / w, el.clientHeight / h);
  const ox = (el.clientWidth - w * scale) / 2;
  const oy = (el.clientHeight - h * scale) / 2;
  const x = (e.offsetX - ox) / scale;
  const y = (e.offsetY - oy) / scale;
  if (x < 0 || y < 0 || x > w || y > h) return;
  api('/api/android/input', { method: 'POST', body: JSON.stringify({ kind: 'tap', x, y }) }).catch((err) => toast(err.message));
}

async function pollAndroid() {
  if (route().name !== 'watch') { clearInterval(watch.timer); watch.timer = null; watch.stopVideo?.(); watch.stopVideo = null; return; }
  const prev = watch.android?.device?.serial;
  watch.android = await api('/api/android').catch(() => watch.android);
  if (watch.android?.device?.serial !== prev) patchWatch();
  else $('#w-and-setup') && ($('#w-and-setup').innerHTML = androidSetup());
}

function bindWatch() {
  $('#w-env').addEventListener('change', (e) => { state.form.env = e.target.value; save('form', state.form); });
  $('#w-start').addEventListener('click', () => startRun({ types: ['web', 'app'], platforms: ['web', 'android'], suites: [], tags: [], parity: false, env: $('#w-env').value, label: 'Watch: browser + app' }, { stay: true }));
  $('#w-cancel').addEventListener('click', async () => { await api(`/api/runs/${state.run.id}/cancel`, { method: 'POST' }).catch(() => {}); toast('Stopping…'); });
  $('#w-web').addEventListener('click', (e) => { const k = e.currentTarget.dataset.item; if (k) showItem(k); });
  $('#w-keys').addEventListener('click', (e) => { const b = e.target.closest('[data-key]'); if (b) api('/api/android/input', { method: 'POST', body: JSON.stringify({ kind: 'key', key: b.dataset.key }) }).catch((err) => toast(err.message)); });
  $('#w-and-setup').addEventListener('click', async (e) => {
    if (e.target.id === 'w-emu-start') {
      e.target.disabled = true;
      try { await api('/api/android/emulator', { method: 'POST' }); toast('Emulator starting: about a minute'); } catch (err) { toast(err.message); }
    }
    if (e.target.id === 'w-emu-stop') { await api('/api/android/emulator', { method: 'DELETE' }).catch(() => {}); toast('Emulator shutting down'); }
  });
  watch.frames = {};
  if (!watch.timer) { pollAndroid(); watch.timer = setInterval(pollAndroid, 4000); }
}

async function refreshCatalog() { state.catalog = await api('/api/catalog'); }

(async function init() {
  [state.meta] = await Promise.all([api('/api/meta'), refreshCatalog()]);
  if (!state.meta.environments[state.form.env]) state.form.env = Object.keys(state.meta.environments)[0];
  connect();
  await enter();
  setInterval(() => { if (state.run?.status === 'running') scheduleRender(); }, 1000);
})();
