const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

/** JUnit XML for CI (Jenkins / GitHub Actions test reporters). "parity" is reported as a failure of type parity. */
export function toJUnit(run, firstFailure) {
  const bySuite = new Map();
  for (const i of run.items) {
    if (!bySuite.has(i.suite)) bySuite.set(i.suite, []);
    bySuite.get(i.suite).push(i);
  }
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites name="sr-test-hub ${esc(run.env)}" tests="${run.items.length}">`];
  for (const [suite, items] of bySuite) {
    const f = items.filter((i) => ['fail', 'parity'].includes(i.outcome)).length;
    const e = items.filter((i) => i.outcome === 'error').length;
    const s = items.filter((i) => i.outcome === 'skipped').length;
    out.push(`  <testsuite name="${esc(suite)}" tests="${items.length}" failures="${f}" errors="${e}" skipped="${s}">`);
    for (const i of items) {
      out.push(`    <testcase classname="${esc(suite)}.${esc(i.platform)}" name="${esc(i.name)} [${esc(i.platform)}]" time="${((i.ms || 0) / 1000).toFixed(3)}">`);
      const msg = esc(i.reason || firstFailure(i));
      if (i.outcome === 'fail') out.push(`      <failure type="assertion" message="${msg}"/>`);
      if (i.outcome === 'parity') out.push(`      <failure type="parity" message="${msg}"/>`);
      if (i.outcome === 'error') out.push(`      <error message="${msg}"/>`);
      if (i.outcome === 'skipped') out.push(`      <skipped message="${msg}"/>`);
      out.push('    </testcase>');
    }
    out.push('  </testsuite>');
  }
  out.push('</testsuites>');
  return out.join('\n');
}
