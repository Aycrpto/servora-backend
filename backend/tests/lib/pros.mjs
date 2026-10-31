// Creating test professionals through the real API (register → confirm the
// emailed code → admin approval), exactly as a real applicant would go.
import { emails, lastCodeFor } from './stubs.mjs';
import { ADMIN_KEY, PNG } from './harness.mjs';
import { sleep } from './cdp.mjs';

/**
 * Register a pro. `tag` keeps emails unique per suite (and is the cleanup
 * pattern: <tag>-…@example.test). Options: confirm (enter the emailed code),
 * approve (admin decision), plus any registration field overrides.
 */
export function makeApplicants(app, tag) {
  const stamp = String(Date.now()).slice(-6);
  let seq = 0;
  const fields = (over = {}) => {
    const n = ++seq;
    // 080 + 8 digits: the run stamp and a 2-digit sequence, unique within a run
    const word = tag.replace(/[^a-z]/gi, '') || 'Test';   // names are letters only (server rule)
    return { name: `${word[0].toUpperCase()}${word.slice(1)} Test Pro`, phone: `080${String((Number(stamp) * 100 + n) % 1e8).padStart(8, '0')}`,
      email: `${tag}-${n}-${stamp}@example.test`, trade: 'Plumbers', state: 'Lagos', lga: 'Ikeja',
      idType: 'NIN', idImage: PNG, selfieImage: PNG, password: `${tag}-pass-1`, otpChannel: 'email', ...over };
  };
  async function register(over = {}, { confirm = true, approve = false } = {}) {
    const f = fields(over);
    const r = await app.api('POST', '/api/pros/register', f);
    if (r.status !== 201 && r.status !== 200) throw new Error(`register ${f.email}: ${r.status} ${JSON.stringify(r.body)}`);
    const id = r.body.pro.id;
    if (confirm && f.email) {
      let code = null;
      for (let i = 0; i < 20 && !code; i++) { await sleep(150); code = lastCodeFor(f.email); }
      const v = await app.api('POST', '/api/otp/verify', { otpId: r.body.otp.otpId, code });
      if (v.status !== 200) throw new Error(`otp verify ${f.email}: ${JSON.stringify(v.body)}`);
    }
    if (approve) {
      const d = await app.api('POST', `/api/admin/kyc/${id}/decision`, { decision: 'approve' }, { 'x-admin-key': ADMIN_KEY });
      if (d.status !== 200) throw new Error(`approve ${f.email}: ${JSON.stringify(d.body)}`);
    }
    return { id, ...f, registration: r.body };
  }
  /** Login as a registered pro; returns the session body ({ token, pro }). */
  const login = async (p) => (await app.api('POST', '/api/auth/login', { identifier: p.email, password: p.password })).body;
  return { fields, register, login, emails, pattern: `${tag}-%@example.test` };
}
