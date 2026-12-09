import { get } from './jsonpath.js';

/**
 * Legacy parity for one request pair.
 *
 * Modes
 *  - "status": both sides answer in the same status class (2xx/4xx/5xx).
 *  - "shape" (default): every field legacy returns must exist in the rewrite with a compatible type. The two
 *    environments hold different data (newqa = prod snapshot, staging = older data), so values are NOT compared.
 *  - "values": "shape" plus value equality for the listed `fields` (use for deterministic data only).
 *
 * Options: legacyPick / rewritePick (sub-tree to compare), map {legacyPath: rewritePath} (renames, prefix-based),
 * ignore [paths] (in either naming; "*" matches one segment), fields (values mode), autoEnvelope (default true:
 * unwraps the rewrite's {data, metadata} envelope and ignores legacy's apiStatus/message/errorCode).
 *
 * Kinds: missing (flagged), different (flagged), nulled (flagged), extra (info), unverified (left out).
 */

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const norm = (p) => String(p).replace(/\[(\d+|\*)?\]/g, '[]').replace(/^\./, '');
const MAX_ELEMENTS = 25;
const LEGACY_ENVELOPE = ['apiStatus', 'message', 'errorCode', 'errorMessage', 'status'];

export function shapeOf(value) {
  const out = new Map();
  const walk = (v, p) => {
    const t = typeOf(v);
    if (p) {
      if (!out.has(p)) out.set(p, new Set());
      out.get(p).add(t);
    }
    if (t === 'object') for (const [k, c] of Object.entries(v)) walk(c, p ? `${p}.${k}` : k);
    if (t === 'array') for (const el of v.slice(0, MAX_ELEMENTS)) walk(el, `${p}[]`);
  };
  walk(value, '');
  return out;
}

function mapper(map = {}) {
  const entries = Object.entries(map)
    .map(([l, r]) => [norm(l), norm(r)])
    .sort((a, b) => b[0].length - a[0].length);
  return (p) => {
    for (const [l, r] of entries) {
      if (p === l) return r;
      if (p.startsWith(l + '.') || p.startsWith(l + '[]')) return r + p.slice(l.length);
    }
    return p;
  };
}

function ignorer(list = []) {
  const res = list.map((g) => {
    const src = norm(g).split('.').map((s) => (s === '*' ? '[^.]+' : s.replace(/[[\]]/g, '\\$&'))).join('\\.');
    return new RegExp(`^${src}(\\.|\\[\\]|$)`);
  });
  return (p) => res.some((r) => r.test(p));
}

/** The nearest list on the rewrite side that came back empty, so its elements could not be compared. */
function emptyListAbove(rPath, rShape) {
  let i = rPath.indexOf('[]');
  while (i !== -1) {
    const list = rPath.slice(0, i);
    const elems = rPath.slice(0, i + 2);
    if (rShape.get(list)?.has('array') && !rShape.has(elems)) return list;
    i = rPath.indexOf('[]', i + 2);
  }
  return null;
}

export function compare(legacyBody, rewriteBody, opts = {}) {
  const mode = opts.mode || 'shape';
  let legacy = legacyBody;
  let rewrite = rewriteBody;
  const notes = [];
  const ignoreList = [...(opts.ignore || [])];

  if (opts.autoEnvelope !== false && !opts.rewritePick && rewrite && typeof rewrite === 'object' && 'data' in rewrite && 'metadata' in rewrite
      && !(legacy && typeof legacy === 'object' && 'data' in legacy)) {
    rewrite = rewrite.data;
    notes.push('rewrite envelope {data, metadata} unwrapped (expected change)');
    ignoreList.push(...LEGACY_ENVELOPE);
  }
  if (opts.legacyPick) legacy = get(legacy, opts.legacyPick);
  if (opts.rewritePick) rewrite = get(rewrite, opts.rewritePick);

  const items = [];
  const counts = { verified: 0, matched: 0, missing: 0, different: 0, nulled: 0, extra: 0, unverified: 0, valueDiffs: 0, omittedNull: 0 };

  if (legacy === undefined || rewrite === undefined) {
    return { mode, verdict: 'unverified', counts, items: [{ kind: 'unverified', note: `nothing to compare at ${legacy === undefined ? 'legacyPick' : 'rewritePick'}` }], notes };
  }

  if (mode !== 'status') {
    const map = mapper(opts.map);
    const ignored = ignorer(ignoreList);
    const lShape = shapeOf(legacy);
    const rShape = shapeOf(rewrite);
    const seenR = new Set();
    const reportedGone = [];

    for (const [lPath, lTypes] of lShape) {
      const rPath = map(lPath);
      seenR.add(rPath);
      if (ignored(lPath) || ignored(rPath)) continue;
      if (reportedGone.some((g) => rPath.startsWith(g + '.') || rPath.startsWith(g + '[]'))) continue;

      const rTypes = rShape.get(rPath);
      if (!rTypes) {
        const emptyList = emptyListAbove(rPath, rShape);
        if (emptyList) {
          counts.unverified++;
          if (!reportedGone.includes(emptyList + '[]')) {
            items.push({ kind: 'unverified', legacyPath: lPath, rewritePath: rPath, note: `rewrite list "${emptyList}" is empty in this response` });
            reportedGone.push(emptyList + '[]');
          }
          continue;
        }
        // only ever null on the reference side, absent here: "null vs absent" (e.g. Jackson NON_NULL), not lost data
        if ([...lTypes].every((t) => t === 'null')) {
          counts.omittedNull++;
          items.push({ kind: 'omittedNull', legacyPath: lPath, rewritePath: rPath, legacyType: 'null', note: 'null there, left out here' });
          continue;
        }
        counts.verified++;
        counts.missing++;
        items.push({ kind: 'missing', legacyPath: lPath, rewritePath: rPath, legacyType: [...lTypes].join('|') });
        reportedGone.push(rPath);
        continue;
      }
      counts.verified++;
      const l = [...lTypes].filter((t) => t !== 'null');
      const r = [...rTypes].filter((t) => t !== 'null');
      if (l.length && !r.length) {
        counts.nulled++;
        items.push({ kind: 'nulled', legacyPath: lPath, rewritePath: rPath, legacyType: l.join('|'), rewriteType: 'null' });
      } else if (l.length && r.length && !l.some((t) => r.includes(t))) {
        counts.different++;
        items.push({ kind: 'different', legacyPath: lPath, rewritePath: rPath, legacyType: l.join('|'), rewriteType: r.join('|') });
      } else {
        counts.matched++;
      }
    }

    for (const [rPath, rTypes] of rShape) {
      if (seenR.has(rPath) || ignored(rPath)) continue;
      // a new subtree is reported once, at its top
      const parentExtra = items.some((i) => i.kind === 'extra' && (rPath.startsWith(i.rewritePath + '.') || rPath.startsWith(i.rewritePath + '[]')));
      if (parentExtra) continue;
      counts.extra++;
      items.push({ kind: 'extra', rewritePath: rPath, rewriteType: [...rTypes].join('|') });
    }
  }

  if (mode === 'values') {
    // a string field uses the same path on both sides; {legacy, rewrite} names each side (indices allowed)
    for (const f of opts.fields || []) {
      const lp = typeof f === 'string' ? f : f.legacy;
      const rp = typeof f === 'string' ? f : f.rewrite;
      const lv = get(legacy, lp);
      const rv = get(rewrite, rp);
      if (JSON.stringify(lv) !== JSON.stringify(rv)) {
        counts.valueDiffs++;
        items.push({ kind: 'value', legacyPath: lp, rewritePath: rp, legacyValue: lv, rewriteValue: rv });
      }
    }
  }

  const flagged = counts.missing + counts.different + counts.nulled + counts.valueDiffs;
  const verdict = flagged ? 'diff' : counts.verified || mode === 'status' ? 'match' : 'unverified';
  if (counts.omittedNull) notes.push(`${counts.omittedNull} field(s) that are null on the reference side are left out entirely here (null vs absent): not counted as missing`);
  const order = { missing: 0, nulled: 1, different: 2, value: 3, unverified: 4, omittedNull: 5, extra: 6 };
  items.sort((a, b) => order[a.kind] - order[b.kind]);
  return { mode, verdict, counts, items: items.slice(0, 300), truncated: items.length > 300, notes };
}

/** Status-level parity, applied before any body comparison. */
export function compareStatus(legacyStatus, rewriteStatus) {
  const cls = (s) => (typeof s === 'number' ? Math.floor(s / 100) : 0);
  if (cls(legacyStatus) === 5 || !legacyStatus) {
    return { verdict: 'unverified', note: `legacy answered ${legacyStatus || 'nothing'}, so it can't be the reference` };
  }
  if (cls(legacyStatus) !== cls(rewriteStatus)) {
    return { verdict: 'diff', note: `legacy ${legacyStatus} vs rewrite ${rewriteStatus}` };
  }
  return { verdict: 'match' };
}
