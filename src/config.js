import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

const int = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

export const config = {
  host: process.env.HOST || '127.0.0.1',
  port: int(process.env.PORT, 4700),
  apiConcurrency: int(process.env.API_CONCURRENCY, 8),
  webConcurrency: int(process.env.WEB_CONCURRENCY, 1),
  casesDir: path.resolve(ROOT, process.env.CASES_DIR || 'cases'),
  dataDir: path.resolve(ROOT, process.env.DATA_DIR || 'data'),
  requestTimeoutMs: int(process.env.REQUEST_TIMEOUT_MS, 30_000),
  scriptTimeoutMs: int(process.env.SCRIPT_TIMEOUT_MS, 15 * 60_000),
  environments: readJson('config/environments.json'),
  clients: Object.fromEntries(Object.entries(readJson('config/clients.json')).filter(([k]) => !k.startsWith('_'))),
};

/** Bearer token for an environment + role, from the process environment only (never from files on disk). */
export function tokenFor(env, role) {
  if (!role || role === 'none') return null;
  return process.env[`SR_TOKEN_${env.toUpperCase()}_${role.toUpperCase()}`] || null;
}
