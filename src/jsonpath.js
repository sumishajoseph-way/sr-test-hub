/** Tiny path reader: "data.results.locations[0].id", "rows.0.id", "a.b[*].c" (wildcard returns an array). */
export function parsePath(p) {
  if (!p) return [];
  return String(p)
    .replace(/\[(\*|\d+)\]/g, '.$1')
    .split('.')
    .filter((s) => s !== '');
}

export function get(obj, p) {
  const parts = Array.isArray(p) ? p : parsePath(p);
  let cur = [obj];
  let wild = false;
  for (const key of parts) {
    const next = [];
    for (const c of cur) {
      if (c == null) continue;
      if (key === '*') {
        wild = true;
        if (Array.isArray(c)) next.push(...c);
        else if (typeof c === 'object') next.push(...Object.values(c));
      } else if (Object.prototype.hasOwnProperty.call(Object(c), key)) {
        next.push(c[key]);
      }
    }
    cur = next;
  }
  return wild ? cur : cur.length ? cur[0] : undefined;
}

export function has(obj, p) {
  const parts = parsePath(p);
  const last = parts.pop();
  const parent = parts.length ? get(obj, parts) : obj;
  return parent != null && typeof parent === 'object' && Object.prototype.hasOwnProperty.call(parent, last);
}

/** Replaces {{var}} in strings (recursively in objects). A string that is exactly "{{var}}" keeps the var's type. */
export function interpolate(value, vars) {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    if (whole) return vars[whole[1]] !== undefined ? vars[whole[1]] : value;
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars)]));
  return value;
}
