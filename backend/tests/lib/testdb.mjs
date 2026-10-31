// Points a test run at the Neon TEST branch, never at production.
// Every suite that touches a database imports this FIRST (directly or via
// lib/db.mjs). It reads TEST_DATABASE_URL from backend/.env.test (git-ignored)
// and refuses to run if that is missing or resolves to the same Neon endpoint
// as the production DATABASE_URL in backend/.env. Test servers inherit it
// through process.env (the app's .env loader never overrides a set variable).
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
function envFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
// Neon endpoint id, e.g. ep-xxxx-yyyy-12345678 (the pooled host adds "-pooler").
const endpointOf = (url) => { try { return new URL(url).hostname.split('.')[0].replace(/-pooler$/, ''); } catch { return ''; } };

const test = process.env.TEST_DATABASE_URL || envFile(path.join(BACKEND, '.env.test')).TEST_DATABASE_URL || '';
const prod = envFile(path.join(BACKEND, '.env')).DATABASE_URL || '';
if (!test) {
  console.error('✗ No TEST_DATABASE_URL (backend/.env.test), so not running: tests never use the production database.');
  process.exit(2);
}
if (!endpointOf(test) || endpointOf(test) === endpointOf(prod)) {
  console.error('✗ TEST_DATABASE_URL points at the production Neon endpoint, so not running.');
  process.exit(2);
}
process.env.DATABASE_URL = test;
process.env.SERVORA_TEST_DB_GUARD = '1';
console.log(`(test database: Neon endpoint ${endpointOf(test)}, not production)`);
