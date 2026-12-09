// One-step setup for SR Test Hub:  node setup.mjs
// Checks Node and Chrome, installs the dependency, creates .env from .env.example, finds adb and the phone,
// and lists what is still missing. Prints key NAMES only, never values. Safe to run again.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ok = (m) => console.log(`  OK    ${m}`);
const todo = [];
const warn = (m) => { console.log(`  TODO  ${m}`); todo.push(m); };
const win = process.platform === 'win32';
console.log('SR Test Hub setup\n');

// 1. Node
const major = Number(process.versions.node.split('.')[0]);
if (major >= 22) ok(`Node ${process.version}`); else { console.log(`  FAIL  Node ${process.version}: install Node 22 or newer from https://nodejs.org and run this again`); process.exit(1); }

// 2. dependency (npm.cmd on Windows avoids the PowerShell script-policy error)
try {
  execSync('npm install --no-audit --no-fund', { cwd: root, stdio: 'ignore' }); // fixed command line, no user input
  ok('npm install (playwright-core)');
} catch (e) { console.log(`  FAIL  npm install: ${e.message.split('\n')[0]}`); process.exit(1); }

// 3. Chrome (Browser cases drive the installed Chrome)
const chromes = win
  ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'];
if (chromes.some((p) => fs.existsSync(p))) ok('Google Chrome found'); else warn('install Google Chrome (needed for Browser cases)');

// 4. .env
const envFile = path.join(root, '.env');
if (!fs.existsSync(envFile)) { fs.copyFileSync(path.join(root, '.env.example'), envFile); ok('.env created from .env.example'); } else ok('.env already exists (kept)');
const env = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));

// 5. adb + phone (only for App cases)
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (win ? path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk') : path.join(os.homedir(), 'Library', 'Android', 'sdk'));
const adb = [path.join(sdk, 'platform-tools', win ? 'adb.exe' : 'adb')].find((p) => fs.existsSync(p)) || 'adb';
let devices = [];
try {
  devices = execFileSync(adb, ['devices'], { encoding: 'utf8', timeout: 15000 }).split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p[1] === 'device').map((p) => p[0]);
  ok(`adb found${devices.length ? `, phone(s): ${devices.join(', ')}` : ''}`);
} catch { warn('App cases only: install Android platform-tools (adb) and plug in a phone with USB debugging on'); }
if (devices.length && !env.ANDROID_SERIAL) {
  fs.writeFileSync(envFile, fs.readFileSync(envFile, 'utf8').replace(/^ANDROID_SERIAL=.*$/m, `ANDROID_SERIAL=${devices[0]}`));
  env.ANDROID_SERIAL = devices[0];
  ok(`ANDROID_SERIAL set to ${devices[0]}`);
}
if (env.ANDROID_SERIAL && devices.length) {
  try {
    const pk = execFileSync(adb, ['-s', env.ANDROID_SERIAL, 'shell', 'pm', 'list', 'packages', 'dev.way.com'], { encoding: 'utf8', timeout: 15000 });
    if (/package:dev\.way\.com\s/.test(pk + '\n')) ok('Way dev app (dev.way.com) installed on the phone'); else warn('install the Way dev build (dev.way.com) on the phone for App cases');
  } catch { /* phone busy */ }
}

// 6. secrets still empty (names only)
const needed = ['SR_HTTP_USER_NEWDEV', 'SR_HTTP_PASSWORD_NEWDEV', 'SR_TEST_PASSWORD'];
const empty = needed.filter((k) => !env[k]);
if (empty.length) warn(`fill in .env from the team password manager: ${empty.join(', ')}`); else ok('logins in .env are filled in');

console.log(`\n${todo.length ? `${todo.length} thing(s) left (above). ` : 'All set. '}Start the hub with:\n  node --env-file-if-exists=.env src/server.js\nthen open http://localhost:4700`);
