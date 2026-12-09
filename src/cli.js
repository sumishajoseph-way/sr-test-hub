import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { startRun, events, firstFailure } from './runner.js';
import { loadRun } from './store.js';
import { toJUnit } from './junit.js';

/**
 * CI / terminal runner. Exit code 0 only when nothing failed or errored (parity diffs fail too with --strict-parity).
 *   npm run run-suite -- --env newqa --parity --suite search --tag smoke --platform web,ios --junit out.xml
 */
const { values: a } = parseArgs({
  options: {
    env: { type: 'string', default: 'newqa' },
    legacy: { type: 'string', default: 'staging' },
    parity: { type: 'boolean', default: false },
    'strict-parity': { type: 'boolean', default: false },
    suite: { type: 'string', multiple: true },
    tag: { type: 'string', multiple: true },
    id: { type: 'string', multiple: true },
    type: { type: 'string', multiple: true },
    platform: { type: 'string', default: 'web,ios,android' },
    junit: { type: 'string' },
    label: { type: 'string' },
  },
});

const icon = { pass: '\x1b[32m✔\x1b[0m', fail: '\x1b[31m✘\x1b[0m', parity: '\x1b[33m≠\x1b[0m', error: '\x1b[35m!\x1b[0m', skipped: '\x1b[90m–\x1b[0m' };
events.on('item', ({ item }) => {
  if (item.status !== 'done') return;
  console.log(`${icon[item.outcome] || '?'} ${item.suite} › ${item.name} [${item.platform}] ${item.ms ?? ''}ms${item.reason ? '\n    ' + item.reason : ''}`);
});

const run = startRun({
  env: a.env, legacyEnv: a.legacy, parity: a.parity, suites: a.suite, tags: a.tag, ids: a.id, types: a.type ?? ['api', 'web'],
  platforms: a.platform.split(','), label: a.label || 'cli', triggeredBy: process.env.GITHUB_ACTOR || process.env.USERNAME || 'cli',
});
console.log(`Run ${run.id}: ${run.items.length} executions on ${run.env}${run.parity ? ` (parity vs ${run.legacyEnv})` : ''}`);

events.on('run', (r) => {
  if (r.id !== run.id || r.status === 'running') return;
  const final = loadRun(run.id);
  const c = final.counts;
  console.log(`\n${c.pass} passed · ${c.fail} failed · ${c.parity} parity diffs · ${c.error} errors · ${c.skipped} skipped`);
  if (a.junit) fs.writeFileSync(a.junit, toJUnit(final, firstFailure));
  const bad = c.fail + c.error + (a['strict-parity'] ? c.parity : 0);
  process.exit(bad ? 1 : 0);
});
