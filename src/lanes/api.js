import { config, tokenFor } from '../config.js';
import { checkAll } from '../assert.js';
import { compare, compareStatus } from '../parity.js';
import { get, interpolate } from '../jsonpath.js';
import { redactBody, redactHeaders } from '../redact.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PREVIEW_LIMIT = 40_000;

function buildUrl(base, path, query) {
  const u = new URL(path, base);
  for (const [k, v] of Object.entries(query || {})) {
    if (Array.isArray(v)) v.forEach((x) => u.searchParams.append(k, String(x)));
    else if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  }
  return u;
}

function preview(body, text) {
  const s = body !== undefined ? JSON.stringify(redactBody(body), null, 2) : text || '';
  return s.length > PREVIEW_LIMIT ? s.slice(0, PREVIEW_LIMIT) + `\n… [${s.length - PREVIEW_LIMIT} more chars]` : s;
}

/** Sends one request. Never throws: network errors come back as { error }. */
export async function send({ envName, request, role, platform, signal }) {
  const env = config.environments[envName];
  if (!env) return { error: `unknown environment "${envName}"` };
  const method = (request.method || 'GET').toUpperCase();
  const url = buildUrl(env.baseUrl, request.path, request.query);
  const headers = { ...(config.clients[platform]?.headers || {}), ...(request.headers || {}) };
  const token = tokenFor(envName, role);
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (request.body !== undefined && !READ_METHODS.has(method)) {
    payload = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
  }
  const started = performance.now();
  const record = { env: envName, method, url: url.toString(), requestHeaders: redactHeaders(headers), requestBody: request.body !== undefined ? redactBody(request.body) : undefined };
  try {
    const timeout = AbortSignal.timeout(request.timeoutMs || config.requestTimeoutMs);
    const res = await fetch(url, { method, headers, body: payload, redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const text = await res.text();
    const ms = Math.round(performance.now() - started);
    let body;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    const resHeaders = Object.fromEntries(res.headers);
    const traceId = Object.entries(resHeaders).find(([k]) => /trace|request-id|correlation/i.test(k))?.[1]
      || body?.traceId || body?.metadata?.requestId || null;
    return { ...record, status: res.status, ms, traceId, body, bodyPreview: preview(body, text), contentType: resHeaders['content-type'] || '' };
  } catch (e) {
    const ms = Math.round(performance.now() - started);
    const msg = e?.name === 'TimeoutError' ? `timed out after ${ms} ms` : e?.name === 'AbortError' ? 'cancelled' : String(e?.cause?.message || e?.message || e);
    return { ...record, ms, error: msg };
  }
}

function statusOk(expected, status) {
  if (expected === undefined) return status >= 200 && status < 300;
  return (Array.isArray(expected) ? expected : [expected]).includes(status);
}

const stepsOf = (tc) => tc.steps || [{ name: tc.name, request: tc.request, expect: tc.expect, legacy: tc.legacy, capture: tc.capture, auth: tc.auth }];

function skipReason(tc, step, envName, role) {
  const env = config.environments[envName];
  const method = (step.request?.method || 'GET').toUpperCase();
  if (!env.allowWrites && !READ_METHODS.has(method) && !tc.safe) return `${envName} is read-only and this ${method} is not marked "safe"`;
  if (role && role !== 'none') {
    if (env.anonymousOnly) return `${envName} runs anonymous cases only`;
    if (!tokenFor(envName, role)) return `no ${role} token: set SR_TOKEN_${envName.toUpperCase()}_${role.toUpperCase()}`;
  }
  return null;
}

/**
 * Runs one API/App case on one platform.
 * outcome: pass | fail | parity (assertions passed, legacy differs) | error | skipped
 */
export async function runApiCase(tc, { env, legacyEnv, platform, parity, signal, live = () => {} }) {
  const vars = { ...(tc.vars || {}) };
  const steps = [];
  let outcome = 'pass';
  const started = Date.now();

  for (const raw of stepsOf(tc)) {
    if (signal?.aborted) { outcome = 'skipped'; break; }
    const step = interpolate(raw, vars);
    const role = step.auth ?? tc.auth ?? 'none';
    const rec = { name: step.name || `${step.request?.method || 'GET'} ${step.request?.path}`, assertions: [] };
    steps.push(rec);

    const skip = skipReason(tc, step, env, role);
    if (skip) { rec.outcome = 'skipped'; rec.reason = skip; outcome = outcome === 'pass' ? 'skipped' : outcome; break; }

    // rewrite vs rewrite (e.g. newdev vs newqa): the same call goes to both, compared field by field without envelope rules
    const sameStack = legacyEnv && config.environments[legacyEnv]?.kind === config.environments[env]?.kind;
    const wantParity = parity && legacyEnv && (sameStack || step.legacy);
    const legacyRole = step.legacy?.auth ?? role;
    const legacyRequest = !wantParity ? null : sameStack ? step.request
      : { ...step.request, ...(step.legacy.request || {}), query: step.legacy.request?.query ?? step.request.query, body: step.legacy.request?.body ?? step.request.body };
    const compareOpts = sameStack ? { mode: 'shape', autoEnvelope: false, ignore: ['metadata'] } : step.legacy?.compare || {};
    const legacySkip = wantParity ? skipReason(tc, { request: legacyRequest }, legacyEnv, legacyRole) : null;

    const callId = steps.length;
    const shortPath = (r) => (r?.path || '').split('?')[0];
    live({ kind: 'call', id: callId, step: rec.name, method: (step.request.method || 'GET').toUpperCase(), path: shortPath(step.request), env, status: 'pending' });
    const [res, legacyRes] = await Promise.all([
      send({ envName: env, request: step.request, role, platform, signal }),
      wantParity && !legacySkip ? send({ envName: legacyEnv, request: legacyRequest, role: legacyRole, platform, signal }) : null,
    ]);
    rec.response = strip(res);

    if (res.error) {
      live({ kind: 'call', id: callId, step: rec.name, method: res.method, path: shortPath(step.request), env, status: 'ERR', ms: res.ms, outcome: 'error', preview: res.error });
      rec.outcome = 'error'; rec.reason = res.error; outcome = 'error';
      break;
    }

    const exp = step.expect || {};
    rec.assertions.push({ ok: statusOk(exp.status, res.status), message: `status ${exp.status ?? '2xx'} — got ${res.status}${res.status >= 400 ? ' ' + errorText(res.body) : ''}` });
    if (exp.maxMs) rec.assertions.push({ ok: res.ms <= exp.maxMs, message: `responds within ${exp.maxMs} ms — took ${res.ms} ms` });
    if (exp.assert?.length) {
      if (res.body === undefined) rec.assertions.push({ ok: false, message: `body is not JSON (${res.contentType || 'no content-type'})` });
      else rec.assertions.push(...checkAll(res.body, exp.assert));
    }

    for (const [name, p] of Object.entries(step.capture || {})) vars[name] = get(res.body, p);

    if (wantParity) {
      if (legacySkip) rec.parity = { verdict: 'unverified', note: `legacy not called: ${legacySkip}` };
      else {
        rec.legacyResponse = strip(legacyRes);
        if (legacyRes.error) rec.parity = { verdict: 'unverified', note: `legacy call failed: ${legacyRes.error}` };
        else {
          const st = compareStatus(legacyRes.status, res.status);
          if (st.verdict !== 'match' || legacyRes.status >= 300 || compareOpts.mode === 'status') {
            rec.parity = { mode: 'status', ...st, counts: {}, items: [] };
          } else if (legacyRes.body === undefined || res.body === undefined) {
            rec.parity = { verdict: 'unverified', note: 'one side did not return JSON' };
          } else {
            // same stack: compare inside both envelopes so the case's ignore list (written without "data.") applies
            const bothData = sameStack && legacyRes.body?.data !== undefined && res.body?.data !== undefined;
            const opts = sameStack
              ? { ...compareOpts, ignore: [...compareOpts.ignore, ...(step.legacy?.compare?.ignore || [])], ...(bothData ? { legacyPick: 'data', rewritePick: 'data' } : {}) }
              : compareOpts;
            rec.parity = compare(legacyRes.body, res.body, opts);
          }
        }
      }
    }

    const assertFail = rec.assertions.some((a) => !a.ok);
    rec.outcome = assertFail ? 'fail' : rec.parity?.verdict === 'diff' ? 'parity' : 'pass';
    live({
      kind: 'call', id: callId, step: rec.name, method: res.method, path: shortPath(step.request), env, status: res.status, ms: res.ms, outcome: rec.outcome,
      preview: res.bodyPreview?.slice(0, 600), parity: rec.parity?.verdict || null, legacyMs: legacyRes?.ms ?? null,
    });
    if (rec.outcome === 'fail') { outcome = 'fail'; break; }
    if (rec.outcome === 'parity' && outcome === 'pass') outcome = 'parity';
  }

  return { outcome, ms: Date.now() - started, steps, vars: redactBody(vars) };
}

function errorText(body) {
  if (!body || typeof body !== 'object') return '';
  const m = body.detail || body.message || body.errorMessage || body.title || body.error;
  return m ? `(${String(m).slice(0, 160)})` : '';
}

/** Drops the parsed body (kept only as the redacted preview) so stored runs stay small. */
function strip(r) {
  if (!r) return r;
  const { body, ...rest } = r;
  return rest;
}
