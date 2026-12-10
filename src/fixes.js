// Suggested fixes for failed cases. Claude writes one JSON file per fix into fixes/ when it has diagnosed a failure
// and is sure of the fix; the hub shows it on the failed case with an "Open PR" button (and "Apply here" for fixes
// to this hub's own cases/runner).
//
// fixes/<id>.json:
// { "id": "clear-search-box", "caseIds": ["c37285"], "kind": "test" | "product", "title": "...", "why": "...",
//   "repo": "sr-test-hub" | "<folder under SR_REPOS_DIR, e.g. ms-orders>", "base": "dev", "branch": "sr-hub/...",
//   "jira": "SR-1234" (product fixes need one), "patch": "<unified diff, paths relative to the repo root>",
//   "status": "proposed" | "applied" | "pr-open", "prUrl": "...", "verified": "how Claude checked it" }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { ROOT } from './config.js';
import { knownSecrets } from './redact.js';

const DIR = path.join(ROOT, 'fixes');
const NAME = /^[\w.-]{1,80}$/;
const PROTECTED = /^(main|master|dev|develop|qa|staging|prod|production|release.*|SR-Trim-Migrated.*)$/i;
const JIRA = /^[A-Z][A-Z0-9]+-\d+$/;

const run = (cmd, args, cwd, input) => new Promise((resolve, reject) => {
  const p = execFile(cmd, args, { cwd, windowsHide: true, timeout: 180_000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${cmd} ${args[0]} failed: ${String(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
    else resolve(String(stdout).trim());
  });
  if (input !== undefined) { p.stdin.write(input); p.stdin.end(); }
});
const git = (cwd, ...args) => run('git', args, cwd);

function read(file) {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8').replace(/^﻿/, '')); } catch { return null; }
}
const write = (fix) => { const f = path.join(DIR, `${fix.id}.json`); fs.writeFileSync(f + '.tmp', JSON.stringify(fix, null, 2) + '\n'); fs.renameSync(f + '.tmp', f); };

export function listFixes(caseId) {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map(read)
    .filter((f) => f && NAME.test(f.id || '') && typeof f.patch === 'string')
    .filter((f) => !caseId || (f.caseIds || []).includes(caseId))
    .map((f) => ({ ...f, target: describeTarget(f) }));
}
const getFix = (id) => (NAME.test(id) ? listFixes().find((f) => f.id === id) : null);

/** Where the fix goes: this hub's folder (apply here) and/or a git clone for the PR. */
function repoDir(fix) {
  if (!NAME.test(fix.repo || '')) return null;
  // A git clone of the hub on GitHub: SR_HUB_REPO_DIR, or this folder when it is itself a git checkout.
  if (fix.repo === 'sr-test-hub') return process.env.SR_HUB_REPO_DIR || (fs.existsSync(path.join(ROOT, '.git')) ? ROOT : null);
  return path.join(process.env.SR_REPOS_DIR || path.dirname(ROOT), fix.repo);
}
const patchFiles = (patch) => [...new Set([...patch.matchAll(/^\+\+\+ (\S+)/gm)].map((m) => m[1].replace(/^(?:[ab]\/)+/, '')).filter((f) => f !== '/dev/null'))];
/** For a hub fix already applied here: are its files the same as on GitHub (origin/<base>)? null when git can't tell. */
function onGitHub(dir, fix) {
  const files = patchFiles(fix.patch);
  if (!files.length || files.some((f) => !fs.existsSync(path.join(dir, f))) || !/^[\w./-]{1,100}$/.test(String(fix.base || 'main'))) return null;
  try {
    execFileSync('git', ['diff', '--quiet', `origin/${fix.base || 'main'}`, '--', ...files], { cwd: dir, windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return true;
  } catch (e) { return e.status === 1 ? false : null; }
}
function describeTarget(fix) {
  const dir = repoDir(fix);
  const ok = !!dir && fs.existsSync(path.join(dir, '.git'));
  const hub = fix.repo === 'sr-test-hub';
  if (hub && ok && fix.status === 'applied') {
    // Applied in this folder: it reaches GitHub with the hub's own commits, so there is no separate PR to open.
    const synced = dir === ROOT ? onGitHub(dir, fix) : null;
    return {
      repoDir: dir, canPr: false, canApplyHere: true,
      why: synced === true ? 'Already applied and on GitHub: no PR needed.'
        : 'Applied in this hub: commit and push the hub to put it on GitHub (no separate PR needed).',
    };
  }
  return {
    repoDir: dir, canPr: ok,
    why: ok ? null : hub ? 'This hub folder is not a git clone of its GitHub repo: set SR_HUB_REPO_DIR in .env to one.' : `No git clone at ${dir}.`,
    canApplyHere: hub,
  };
}

function checkPatch(fix) {
  const leaked = knownSecrets().filter((s) => s && s.length >= 6 && fix.patch.includes(s));
  if (leaked.length) throw new Error('the patch contains a secret from .env: refused');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/.test(fix.patch)) throw new Error('the patch looks like it contains a key or token: refused');
  for (const m of fix.patch.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?(\S+)/gm)) {
    if (m[1] !== '/dev/null' && (m[1].includes('..') || path.isAbsolute(m[1]) || /(^|\/)\.env$|(^|\/)\.git\//.test(m[1]))) throw new Error(`the patch touches ${m[1]}: refused`);
  }
}

/** "Apply here": only fixes to this hub (cases, runner). git apply works without a repository. */
export async function applyHere(id) {
  const fix = getFix(id);
  if (!fix) throw Object.assign(new Error('fix not found'), { status: 404 });
  if (fix.repo !== 'sr-test-hub') throw Object.assign(new Error('only fixes to the hub can be applied here; open a PR instead'), { status: 400 });
  checkPatch(fix);
  const tmp = path.join(os.tmpdir(), `sr-hub-fix-${fix.id}.patch`);
  fs.writeFileSync(tmp, fix.patch.endsWith('\n') ? fix.patch : fix.patch + '\n');
  try {
    await git(ROOT, 'apply', '--check', tmp).catch((e) => { throw Object.assign(new Error(`the fix no longer applies (the files changed since): ${e.message}`), { status: 409 }); });
    await git(ROOT, 'apply', tmp);
  } finally { fs.rmSync(tmp, { force: true }); }
  const { target, ...saved } = fix;
  write({ ...saved, status: 'applied', appliedAt: new Date().toISOString() });
  return { ok: true };
}

/** "Open PR": new branch from origin/<base> in a throwaway worktree, apply, commit, push, draft PR with gh. */
export async function openPr(id, { jira, by } = {}) {
  const fix = getFix(id);
  if (!fix) throw Object.assign(new Error('fix not found'), { status: 404 });
  if (fix.status === 'pr-open' && fix.prUrl) return { url: fix.prUrl, existing: true };
  const ticket = String(jira || fix.jira || '').trim().toUpperCase();
  if (ticket && !JIRA.test(ticket)) throw Object.assign(new Error(`"${ticket}" is not a Jira key (like SR-1234)`), { status: 400 });
  if (fix.kind === 'product' && !ticket) throw Object.assign(new Error('product fixes need a Jira ticket (SR-…)'), { status: 400 });
  const { repoDir: dir, canPr, why } = describeTarget(fix);
  if (!canPr) throw Object.assign(new Error(why), { status: 400 });
  const base = String(fix.base || '');
  const branch = String(fix.branch || `sr-hub/${ticket ? ticket + '-' : ''}${fix.id}`);
  if (!/^[\w./-]{1,100}$/.test(base) || !/^[\w./-]{1,100}$/.test(branch)) throw Object.assign(new Error('bad branch name'), { status: 400 });
  if (PROTECTED.test(branch) || branch === base) throw Object.assign(new Error(`refusing to push to "${branch}": fixes go on their own branch`), { status: 400 });
  checkPatch(fix);
  const origin = await git(dir, 'remote', 'get-url', 'origin');
  if (!/github\.com[:/]/.test(origin)) throw Object.assign(new Error('origin is not a GitHub repository'), { status: 400 });

  const wt = path.join(os.tmpdir(), `sr-hub-pr-${fix.id}-${Date.now().toString(36)}`);
  const patchFile = wt + '.patch';
  const bodyFile = wt + '.md';
  fs.writeFileSync(patchFile, fix.patch.endsWith('\n') ? fix.patch : fix.patch + '\n');
  const title = `${ticket ? ticket + ': ' : ''}${fix.title}`.slice(0, 120);
  fs.writeFileSync(bodyFile, [
    `## What failed`, `${(fix.caseIds || []).join(', ')}${fix.failure ? `: ${fix.failure}` : ''}`, '',
    `## Why`, fix.why || '', '',
    `## Fix`, fix.summary || fix.title, '',
    fix.verified ? `## How it was checked\n${fix.verified}\n` : '',
    `## Risk and rollback`, fix.risk || (fix.kind === 'test' ? 'Test automation only; no product code. Roll back by reverting this PR.' : 'Revert this PR.'), '',
    ticket ? `Jira: ${ticket}\n` : '',
    `Opened from SR Test Hub${by ? ` by ${by}` : ''}. Draft: review before merging.`, '',
    '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
  ].join('\n'));
  try {
    await git(dir, 'fetch', 'origin', base);
    await git(dir, 'worktree', 'add', '-b', branch, wt, `origin/${base}`);
    await git(wt, 'apply', '--check', patchFile).catch((e) => { throw Object.assign(new Error(`the fix does not apply on origin/${base}: ${e.message}`), { status: 409 }); });
    await git(wt, 'apply', '--index', patchFile);
    await git(wt, 'commit', '-m', `${title}\n\n${fix.why || ''}\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`);
    await git(wt, 'push', '-u', 'origin', branch);
    const url = (await run('gh', ['pr', 'create', '--draft', '--base', base, '--head', branch, '--title', title, '--body-file', bodyFile], wt)).split('\n').pop();
    const { target, ...saved } = fix;
    write({ ...saved, jira: ticket || undefined, branch, status: 'pr-open', prUrl: url, prAt: new Date().toISOString(), prBy: by || undefined });
    return { url };
  } finally {
    await git(dir, 'worktree', 'remove', '--force', wt).catch(() => {});
    fs.rmSync(patchFile, { force: true });
    fs.rmSync(bodyFile, { force: true });
  }
}
