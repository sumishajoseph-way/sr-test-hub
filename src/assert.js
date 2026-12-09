import { get, has } from './jsonpath.js';

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const show = (v) => {
  const s = JSON.stringify(v);
  return s === undefined ? 'undefined' : s.length > 120 ? s.slice(0, 117) + '...' : s;
};

/**
 * One assertion: { path, op, value }.
 * ops: exists, notExists, equals, notEquals, type, contains, matches, minLength, maxLength, length, gt, gte, lt, lte,
 *      oneOf, notNull, notEmpty, every (value = nested assertion applied to each element of an array at path).
 */
export function check(body, a) {
  const actual = a.path ? get(body, a.path) : body;
  const op = a.op || 'exists';
  const v = a.value;
  let ok;
  switch (op) {
    case 'exists': ok = a.path ? has(body, a.path) : body !== undefined; break;
    case 'notExists': ok = !has(body, a.path); break;
    case 'equals': ok = JSON.stringify(actual) === JSON.stringify(v); break;
    case 'notEquals': ok = JSON.stringify(actual) !== JSON.stringify(v); break;
    case 'type': ok = typeOf(actual) === v; break;
    case 'contains':
      ok = Array.isArray(actual) ? actual.some((x) => JSON.stringify(x) === JSON.stringify(v)) : typeof actual === 'string' && actual.includes(String(v));
      break;
    case 'matches': ok = typeof actual === 'string' && new RegExp(v).test(actual); break;
    case 'minLength': ok = actual != null && actual.length >= v; break;
    case 'maxLength': ok = actual != null && actual.length <= v; break;
    case 'length': ok = actual != null && actual.length === v; break;
    case 'gt': ok = typeof actual === 'number' && actual > v; break;
    case 'gte': ok = typeof actual === 'number' && actual >= v; break;
    case 'lt': ok = typeof actual === 'number' && actual < v; break;
    case 'lte': ok = typeof actual === 'number' && actual <= v; break;
    case 'oneOf': ok = Array.isArray(v) && v.some((x) => JSON.stringify(x) === JSON.stringify(actual)); break;
    case 'notNull': ok = actual !== null && actual !== undefined; break;
    case 'notEmpty':
      ok = actual != null && (typeof actual === 'object' ? Object.keys(actual).length > 0 : String(actual).length > 0);
      break;
    case 'every': {
      if (!Array.isArray(actual)) { ok = false; break; }
      const bad = actual.findIndex((el) => !check(el, v).ok);
      ok = bad === -1;
      if (!ok) return { ...a, ok, actual: `element [${bad}]: ${check(actual[bad], v).message}`, message: `${a.path} every → element [${bad}] failed: ${check(actual[bad], v).message}` };
      break;
    }
    default:
      return { ...a, ok: false, message: `unknown op "${op}"` };
  }
  const label = `${a.path || '(body)'} ${op}${v !== undefined && op !== 'every' ? ' ' + show(v) : ''}`;
  return { path: a.path, op, value: v, ok, actual: show(actual), message: ok ? label : `${label} — got ${show(actual)}` };
}

export function checkAll(body, list = []) {
  return list.map((a) => check(body, a));
}
