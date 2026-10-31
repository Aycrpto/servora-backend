// Shared test plumbing: results, the app under test, and output folders.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { R2_TEST } from './r2stub.mjs';

export const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ROOT = path.resolve(BACKEND, '..');
export const ADMIN_KEY = 'test-admin-key-local-only';
export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
export const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
export { sleep } from './cdp.mjs';

/** Pass/fail counter; `done()` prints the total and exits with 0 or 1. */
export function reporter() {
  let pass = 0, fail = 0;
  const ok = (cond, label, extra) => {
    if (cond) { pass++; console.log('  ✓', label); }
    else { fail++; console.log('  ✗', label, extra !== undefined ? JSON.stringify(extra).slice(0, 600) : ''); }
  };
  const crash = (e) => { fail++; console.log('  ✗ CRASHED:', e?.stack || e); };
  const done = () => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };
  return { ok, crash, done, section: (t) => console.log(`\n== ${t}`) };
}

/** Screenshots and scratch files: <tmp>/servora-tests/<name>. */
export function outDir(name) { const d = path.join(tmpdir(), 'servora-tests', name); mkdirSync(d, { recursive: true }); return d; }

/** Refuse to start if something already answers on the port: a test that
 *  stops "its" server must be stopping the one actually serving. */
export async function assertPortFree(port) {
  try { await fetch(`http://127.0.0.1:${port}/api/health`); } catch { return; }
  console.error(`✗ port ${port} is already in use: stop that server first.`); process.exit(2);
}

/**
 * Start the app as a child process for testing.
 * db:false  → no database at all (DATABASE_URL empty): UI-only suites.
 * db:true   → the Neon TEST branch; lib/testdb.mjs must already be imported.
 * Every real external service is blanked: tests can never send real email or
 * SMS, charge Paystack, call Dojah, or touch the real R2 bucket. Email,
 * geocoding and R2 go to local stand-ins.
 */
export function startApp({ port, db, stubPort = 8331, r2Port = 8332, r2 = true, env: extra = {} }) {
  if (db && process.env.SERVORA_TEST_DB_GUARD !== '1') throw new Error('database suites must import lib/testdb.mjs first');
  const env = {
    ...process.env,
    PORT: String(port), PRO_SIGNUP_OPEN: 'true', ADMIN_API_KEY: ADMIN_KEY, APP_BASE_URL: `http://127.0.0.1:${port}`,
    RESEND_API_KEY: 're_test_stub', EMAIL_FROM: 'Servora <no-reply@mail.servora.ng>', RESEND_BASE_URL: `http://127.0.0.1:${stubPort}`,
    NOMINATIM_URL: `http://127.0.0.1:${stubPort}/search`, KYC_REVIEW_EMAIL: 'support@servora.ng',
    DOJAH_APP_ID: '', DOJAH_PRIVATE_KEY: '', DOJAH_PUBLIC_KEY: '', TERMII_API_KEY: '',
    PAYSTACK_SECRET_KEY: '', PAYSTACK_PUBLIC_KEY: '', CLOUDINARY_API_KEY: '', CLOUDINARY_API_SECRET: '',
    R2_ACCOUNT_ID: r2 ? 'testaccount' : '', R2_ACCESS_KEY_ID: r2 ? R2_TEST.accessKeyId : '', R2_SECRET_ACCESS_KEY: r2 ? R2_TEST.secretAccessKey : '',
    R2_BUCKET: r2 ? R2_TEST.bucket : '', R2_ENDPOINT: r2 ? `http://127.0.0.1:${r2Port}` : '',
    SERVORA_UPLOAD_DIR: path.join(tmpdir(), 'servora-tests', `uploads-${port}`),
    ...(db ? {} : { DATABASE_URL: '' }),
    ...extra,
  };
  const proc = spawn(process.execPath, ['server.js'], { cwd: BACKEND, stdio: ['ignore', 'pipe', 'pipe'], env });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d; }); proc.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  let ip = 1;
  /** JSON API call. Each call gets its own X-Forwarded-For so per-IP limits don't interfere. */
  const api = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.${port % 200}.${(ip >> 8) & 255}.${ip++ & 255}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, headers: r.headers };
  };
  const ready = async () => {
    for (let i = 0; i < 200; i++) {
      try { const h = (await api('GET', '/api/health')).body; if (h && (db ? h.db === 'ready' : h.ok)) return h; } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`app on port ${port} did not become ready:\n${logs.slice(-800)}`);
  };
  return { proc, base, api, ready, logs: () => logs, stop: () => proc.kill() };
}
