// Self-serve password reset: same answer for every email (and the same
// timing), per-account and per-IP limits, hashed single-use 1-hour tokens,
// same password rule as sign-up, every session revoked, lockout cleared,
// expiry, superseded links, races; then the whole flow in the browser.
// Resend stand-in (no real email). Neon TEST branch.
//   node tests/password-reset.test.mjs
import { query, closePool, beginDbRun, cleanup } from './lib/db.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, BACKEND } from './lib/harness.mjs';
import { startStubs, emails } from './lib/stubs.mjs';
import { startR2Stub } from './lib/r2stub.mjs';
import { makeApplicants } from './lib/pros.mjs';

const { ok, crash, done, section } = reporter();
await assertPortFree(8330);
const stubs = await startStubs(8331);
const r2 = await startR2Stub(8332);
const app = startApp({ port: 8330, db: true });
await app.ready();
const snap = await beginDbRun();
const { createResetToken } = await import(pathToFileURL(path.join(BACKEND, 'src/store/passwordResets.js')).href);
const P = makeApplicants(app, 'reset');
const sha = (t) => createHash('sha256').update(t).digest('hex');
const bearer = (t) => ({ Authorization: 'Bearer ' + t });
const timed = async (...a) => { const t0 = performance.now(); const r = await app.api(...a); return { ...r, ms: performance.now() - t0 }; };
const resetsFor = async (id) => (await query('SELECT count(*)::int n FROM password_resets WHERE pro_id = $1', [id])).rows[0].n;

let page;
try {
  section('setup');
  const A = await P.register({}, { approve: true });
  const s1 = (await P.login(A)).token;
  const s2 = (await app.api('POST', '/api/auth/login', { identifier: A.phone, password: A.password })).body.token;
  ok(Boolean(s1 && s2), 'test pro signed in on two devices');

  section('request: the same answer for every email');
  const known = await app.api('POST', '/api/auth/forgot-password', { email: A.email.toUpperCase() });
  const unknown = await app.api('POST', '/api/auth/forgot-password', { email: `nobody-${Date.now()}@example.test` });
  ok(known.status === 200 && unknown.status === 200 && JSON.stringify(known.body) === JSON.stringify(unknown.body), 'existing and unknown email → identical 200 body');
  ok((await app.api('POST', '/api/auth/forgot-password', { email: 'not-an-email' })).status === 400, 'malformed email → 400');
  const tK = [], tU = [];
  for (let i = 0; i < 9; i++) {
    tK.push((await timed('POST', '/api/auth/forgot-password', { email: A.email })).ms);
    tU.push((await timed('POST', '/api/auth/forgot-password', { email: `ghost${i}-${Date.now()}@example.test` })).ms);
  }
  const med = (a) => a.sort((x, y) => x - y)[4];
  ok(Math.abs(med(tK) - med(tU)) < 25, `matching response time: existing ${med(tK).toFixed(0)} ms vs unknown ${med(tU).toFixed(0)} ms (median of 9)`);
  await sleep(1500);
  ok(await resetsFor(A.id) === 3, `per-account limit: many requests issued exactly 3 links (${await resetsFor(A.id)})`);
  ok(emails.filter((e) => [].concat(e.to).includes(A.email) && /Reset your Servora password/.test(e.subject)).length === 3, 'exactly 3 reset emails (to the stand-in)');
  ok(!/pr_[A-Za-z0-9_-]{43}/.test(app.logs()) && !/#reset=/.test(app.logs()), 'the token and link never appear in server logs');
  const rows = (await query('SELECT token_hash, extract(epoch from expires_at - created_at)::int AS ttl FROM password_resets WHERE pro_id = $1', [A.id])).rows;
  ok(rows.every((x) => /^[0-9a-f]{64}$/.test(x.token_hash)) && rows.every((x) => Math.abs(x.ttl - 3600) <= 1), 'only SHA-256 hashes stored; tokens expire after 1 hour');
  let limited = 0;
  for (let i = 0; i < 6; i++) if ((await app.api('POST', '/api/auth/forgot-password', { email: `ip-${i}-${Date.now()}@example.test` }, { 'X-Forwarded-For': '10.250.0.1' })).status === 429) limited++;
  ok(limited === 1, `per-IP limit: the 6th request from one IP in 15 min → 429 (${limited})`);

  section('resetting with a token');
  let t = (await createResetToken(A.id)).token;
  let r = await app.api('POST', '/api/auth/reset-password', { token: t, password: 'short' });
  ok(r.status === 422 && r.body.field === 'password', 'same password rule as sign-up (under 8 → 422)');
  ok((await app.api('POST', '/api/auth/reset-password', { token: 'pr_' + 'x'.repeat(43), password: 'brand-new-pass-1' })).status === 400, 'unknown token → 400');
  for (let i = 0; i < 10; i++) await app.api('POST', '/api/auth/login', { identifier: A.email, password: 'wrong-' + i });
  ok((await app.api('POST', '/api/auth/login', { identifier: A.email, password: A.password })).status === 429, 'account locked after 10 failed sign-ins');
  ok((await app.api('POST', '/api/auth/reset-password', { token: t, password: 'brand-new-pass-1' })).status === 200, 'valid token + new password → 200');
  ok((await app.api('POST', '/api/auth/reset-password', { token: t, password: 'another-pass-22' })).status === 400, 'the same token again → 400 (single use)');
  ok((await app.api('GET', '/api/auth/me', undefined, bearer(s1))).status === 401 && (await app.api('GET', '/api/auth/me', undefined, bearer(s2))).status === 401, 'both sessions revoked');
  ok((await app.api('POST', '/api/auth/login', { identifier: A.email, password: A.password })).status === 401, 'the old password no longer works');
  r = await app.api('POST', '/api/auth/login', { identifier: A.email, password: 'brand-new-pass-1' });
  ok(r.status === 200, 'the new password works, and the lockout was cleared');
  const s3 = r.body.token;

  section('expiry, superseded links, races');
  t = (await createResetToken(A.id)).token;
  await query("UPDATE password_resets SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE token_hash = $1", [sha(t)]);
  ok((await app.api('POST', '/api/auth/reset-password', { token: t, password: 'expired-pass-1' })).status === 400, 'expired token → 400');
  const old = (await createResetToken(A.id)).token, fresh = (await createResetToken(A.id)).token;
  ok((await app.api('POST', '/api/auth/reset-password', { token: old, password: 'superseded-1' })).status === 400, 'an older link is retired when a newer one is issued');
  const race = await Promise.all([1, 2, 3].map((i) => app.api('POST', '/api/auth/reset-password', { token: fresh, password: 'race-pass-' + i })));
  ok(race.filter((x) => x.status === 200).length === 1, `three simultaneous uses of one token → exactly one succeeds (${race.map((x) => x.status)})`);
  ok((await app.api('GET', '/api/auth/me', undefined, bearer(s3))).status === 401, 'that reset revoked the newer session too');
  A.password = 'race-pass-' + (race.findIndex((x) => x.status === 200) + 1);

  section('the whole flow in the browser');
  page = await launch(9352);
  await page.open(app.base + '/', { width: 390, height: 844, mobile: true });
  const mailsBefore = emails.length;
  await page.evalJS(`document.querySelector('[data-leads]').click();1`); await sleep(500);
  await page.evalJS(`document.getElementById('lgForgot').click();1`); await sleep(300);
  await page.evalJS(`(()=>{document.getElementById('fpEmail').value=${JSON.stringify(A.email)};document.getElementById('fpSubmit').click();return 1})()`);
  ok(await page.waitFor(`document.getElementById('fpDone').textContent.length>0`), 'the forgot form confirms (same message for any email)');
  let mail = null;
  for (let i = 0; i < 40 && !mail; i++) { await sleep(150); mail = emails.slice(mailsBefore).find((e) => [].concat(e.to).includes(A.email)); }
  const link = mail?.text?.match(/https?:\/\/\S+#reset=pr_[A-Za-z0-9_-]+/)?.[0];
  ok(Boolean(link), 'the reset email carries a link to the site');
  await page.goto(link, 900);
  ok(await page.waitFor(`!document.getElementById('resetForm').hidden&&document.getElementById('loginBg').classList.contains('open')`), 'the link opens the “choose a new password” form');
  await page.evalJS(`(()=>{document.getElementById('rpPw').value='browser-pass-9';document.getElementById('rpPw2').value='browser-pass-9';document.getElementById('rpSubmit').click();return 1})()`);
  ok(await page.waitFor(`!document.getElementById('loginForm').hidden`), 'after saving, it returns to sign in');
  await page.evalJS(`(()=>{document.getElementById('lgId').value=${JSON.stringify(A.email)};document.getElementById('lgPw').value='browser-pass-9';document.getElementById('lgSubmit').click();return 1})()`);
  ok(await page.waitFor(`!!localStorage.getItem('servora-pro')`), 'signing in with the new password works');
  ok(page.errors.length === 0, 'no page errors', page.errors);
} catch (e) { crash(e); }
try { await page?.close(); } catch {}
app.stop();
await cleanup(snap, P.pattern, ok);
await closePool(); stubs.close(); r2.close();
done();
