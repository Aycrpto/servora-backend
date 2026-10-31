// 90-day ID image deletion + legal hold, and the manual-review plumbing:
// support notified once when someone lands in the queue, decision emails,
// queue order, the admin page. R2/email/geocode stand-ins. Neon TEST branch.
//   node tests/retention.test.mjs          (takes ~2 min: waits for the server's own sweep)
import { query, closePool, beginDbRun, cleanup } from './lib/db.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, outDir, ADMIN_KEY, BACKEND } from './lib/harness.mjs';
import { startStubs, emails } from './lib/stubs.mjs';
import { startR2Stub, R2_TEST } from './lib/r2stub.mjs';
import { makeApplicants } from './lib/pros.mjs';

const { ok, crash, done, section } = reporter();
const OUT = outDir('retention');
await assertPortFree(8330);
// The test process sweeps too: point its R2 client at the stand-in (no email code is imported here).
Object.assign(process.env, { R2_ACCOUNT_ID: 'testaccount', R2_ACCESS_KEY_ID: R2_TEST.accessKeyId, R2_SECRET_ACCESS_KEY: R2_TEST.secretAccessKey, R2_BUCKET: R2_TEST.bucket, R2_ENDPOINT: 'http://127.0.0.1:8332' });
const stubs = await startStubs(8331);
const r2 = await startR2Stub(8332);
const app = startApp({ port: 8330, db: true });
await app.ready();
const readyAt = Date.now();
const snap = await beginDbRun();
const { sweepKycImages } = await import(pathToFileURL(path.join(BACKEND, 'src/services/kycRetention.js')).href);
const { claimReviewNotice } = await import(pathToFileURL(path.join(BACKEND, 'src/store/kycRetention.js')).href);
const P = makeApplicants(app, 'ret');
const admin = { 'x-admin-key': ADMIN_KEY };
const row = async (id) => (await query('SELECT kyc_id_image_key, kyc_selfie_key, kyc_decided_at, kyc_images_deleted_at, kyc_hold, status FROM professionals WHERE id = $1', [id])).rows[0];
const ago = (id, days, col = 'kyc_decided_at') => query(`UPDATE professionals SET ${col} = now() - make_interval(days => $2) WHERE id = $1`, [id, days]);
const supportMail = () => emails.filter((e) => [].concat(e.to || []).includes('support@servora.ng'));
const view = async (id) => (await app.api('GET', `/api/admin/kyc/${id}`, undefined, admin)).body.pro;

let page;
try {
  section('setup');
  ok((await query("SELECT count(*)::int n FROM information_schema.columns WHERE table_name='professionals' AND column_name IN ('kyc_decided_at','kyc_images_deleted_at','kyc_hold','kyc_hold_reason','kyc_hold_set_at','kyc_review_notified_at')")).rows[0].n === 6, 'migration 005 columns present');
  // Overdue before the server's own first sweep (60 s after start): proves the schedule runs.
  const early = await P.register({ name: 'Ret Early Pro' });
  await query("UPDATE professionals SET kyc_decided_at = now() - interval '91 days', status = 'rejected' WHERE id = $1", [early.id]);

  section('landing in the queue tells support, once');
  const before = supportMail().length;
  const A = await P.register({ name: 'Ret Approve Pro' }), D = await P.register({ name: 'Ret Decline Pro' }), U = await P.register({ name: 'Ret Undecided Pro' });
  const H = await P.register({ name: 'Ret Hold Pro' }), R = await P.register({ name: 'Ret Recent Pro' });
  const N = await P.register({ name: 'Ret Unconfirmed Pro' }, { confirm: false });
  await sleep(1500);
  const sent = supportMail().slice(before);
  ok(sent.length === 5, '5 confirmed applicants → 5 emails to support@servora.ng (none for the unconfirmed one)', sent.length);
  ok(/^ID to review: Plumbers, Ikeja, Lagos$/.test(sent[0]?.subject) && /\/admin-kyc\.html/.test(sent[0]?.text), 'subject names trade and area; body links to the review page');
  ok(sent.every((e) => !/Ret |@example\.test|080\d{8}/.test(e.subject + e.text)), 'no name, email or phone in those emails');
  ok((await claimReviewNotice(A.id)) === null, 'a second notice for the same applicant is refused');

  section('the review queue');
  const q = (await app.api('GET', '/api/admin/kyc?status=pending_review', undefined, admin)).body.pros;
  ok(q.findIndex((p) => !p.contactVerified) > q.findLastIndex((p) => p.contactVerified) && q.some((p) => p.id === N.id), 'every confirmed applicant comes before every unconfirmed one');
  const order = q.map((p) => p.id);
  ok(order.indexOf(A.id) < order.indexOf(R.id), 'oldest first among the confirmed');
  const va = await view(A.id);
  ok(va.contactVerified === true && va.retention.clockFrom === 'submission' && va.retention.days === 90 && va.idVerification.provider === 'manual' && /Manual review/.test(va.idVerification.reasons[0]),
    'reviewer sees contact confirmed, "manual review", and deletion 90 days after submission until decided');

  section('approve / decline, and the applicant is told');
  const mailsBefore = emails.length;
  let r = await app.api('POST', `/api/admin/kyc/${A.id}/decision`, { decision: 'approve' }, admin);
  ok(r.status === 200 && r.body.applicantEmailed === true && /now live/.test(r.body.message), 'approve → live, applicant emailed', r.body?.message);
  r = await app.api('POST', `/api/admin/kyc/${D.id}/decision`, { decision: 'reject', reason: 'The ID photo is too dark to read.' }, admin);
  ok(r.status === 200 && r.body.applicantEmailed === true, 'decline → applicant emailed');
  await sleep(1500);
  const sentNow = emails.slice(mailsBefore);
  const toA = sentNow.find((e) => [].concat(e.to).includes(A.email)), toD = sentNow.find((e) => [].concat(e.to).includes(D.email));
  ok(toA && /verified/.test(toA.subject) && /live/.test(toA.text) && /^Hi Ret,/m.test(toA.text), 'approval email', toA?.subject);
  ok(toD && /couldn’t verify/.test(toD.subject) && /The ID photo is too dark to read\./.test(toD.text), 'decline email carries the reviewer’s reason');
  const vd = await view(D.id);
  ok(vd.retention.clockFrom === 'decision' && Math.abs(new Date(vd.retention.deleteAfter) - (new Date(vd.retention.decidedAt).getTime() + 90 * 864e5)) < 1000, 'after a decision the clock runs from it: +90 days');

  section('legal hold');
  ok((await app.api('POST', `/api/admin/kyc/${H.id}/hold`, { hold: true }, admin)).status === 400, 'a hold without a reason is refused');
  ok((await app.api('POST', `/api/admin/kyc/${H.id}/hold`, { hold: true, reason: 'Dispute #12' })).status === 401, 'a hold needs the admin key');
  r = await app.api('POST', `/api/admin/kyc/${H.id}/hold`, { hold: true, reason: 'Dispute #12' }, admin);
  ok(r.status === 200 && r.body.pro.retention.hold?.reason === 'Dispute #12', 'hold set, with its reason');

  section('nothing about retention leaks publicly');
  const pub = JSON.stringify((await app.api('GET', '/api/pros')).body);
  ok(pub.includes(A.id) && !/kycDecidedAt|kycImagesDeletedAt|kycHold|retention|kyc\//.test(pub), 'listing has the approved pro and no retention fields or keys');

  section('the server’s own sweep runs on schedule');
  await sleep(Math.max(0, readyAt + 66_000 - Date.now()));
  const e = await row(early.id);
  ok(e.kyc_id_image_key === null && e.kyc_images_deleted_at && /\[kyc-retention\] deleted ID images for 1 professional/.test(app.logs()), 'a minute after start, the server deleted the overdue images');

  section('90 days after the decision, pass or fail; the undecided after 90 days');
  await ago(A.id, 91); await ago(D.id, 91); await ago(H.id, 91); await ago(R.id, 10); await ago(U.id, 91, 'created_at');
  const keys = {}; for (const x of [A, D, U, H, R]) keys[x.id] = await row(x.id);
  let s = await sweepKycImages();
  ok(s.deleted === 3 && s.failed === 0, 'the sweep deletes 3 (approved, declined, undecided)', s);
  for (const [x, label] of [[A, 'approved'], [D, 'declined'], [U, 'never decided']]) {
    const now = await row(x.id), was = keys[x.id];
    ok(now.kyc_id_image_key === null && now.kyc_selfie_key === null && now.kyc_images_deleted_at && !r2.objects.has(was.kyc_id_image_key) && !r2.objects.has(was.kyc_selfie_key),
      `${label}: both images gone from the bucket, keys cleared, deletion recorded`);
  }
  ok((await row(U.id)).status === 'pending_review', 'the undecided applicant is not auto-rejected');
  ok(r2.objects.has(keys[H.id].kyc_id_image_key), 'on legal hold: kept');
  ok(r2.objects.has(keys[R.id].kyc_id_image_key), 'decided 10 days ago: kept');
  ok((await query('SELECT count(*)::int n FROM kyc_checks WHERE pro_id = ANY($1::uuid[])', [[A.id, D.id, U.id]])).rows[0].n === 3, 'the decision records stay');
  ok((await view(A.id)).retention.deletedAt && (await app.api('GET', `/api/admin/kyc/${A.id}/image/idDocument`, undefined, admin)).status === 404, 'reviewer sees "deleted"; the image link is gone');
  ok((await app.api('POST', `/api/admin/kyc/${A.id}/hold`, { hold: true, reason: 'Late report' }, admin)).status === 409, 'a hold after deletion is refused');
  ok((await sweepKycImages()).deleted === 0, 'running it again changes nothing');

  section('releasing a hold, and failures');
  await app.api('POST', `/api/admin/kyc/${H.id}/hold`, { hold: false }, admin);
  await ago(R.id, 91);
  r2.failNextRequest('DELETE', 0);
  s = await sweepKycImages();
  ok(s.deleted === 1 && s.failed === 1, 'one storage failure is counted and skipped; the rest proceed', s);
  s = await sweepKycImages();
  ok(s.deleted === 1 && s.failed === 0, 'the next sweep finishes it', s);
  ok(!/X-Amz-Signature|kyc\/[0-9a-f-]{36}/.test(app.logs()), 'logs hold counts only: no keys, no links');

  section('the admin page');
  page = await launch(9351);
  await page.open(app.base + '/admin-kyc.html', { width: 1440, height: 900, mobile: false });
  await page.evalJS(`(()=>{document.getElementById('key').value=${JSON.stringify(ADMIN_KEY)};document.getElementById('gateGo').click();return 1})()`); await sleep(2000);
  const txt = await page.evalJS(`document.getElementById('list').innerText`);
  ok(/contact not confirmed yet/.test(txt) && /contact confirmed/.test(txt) && /Deleted automatically after/.test(txt), 'cards show contact status and the deletion date');
  await page.evalJS(`document.getElementById('status').value='all';document.getElementById('status').dispatchEvent(new Event('change'));1`); await sleep(2000);
  ok(/Deleted under the 90-day rule/.test(await page.evalJS(`document.getElementById('list').innerText`)), 'deleted images are shown as deleted');
  await page.shot(`${OUT}/admin.png`);
  ok(page.errors.length === 0, 'no page errors', page.errors);
} catch (err) { crash(err); }
try { await page?.close(); } catch {}
app.stop();
await cleanup(snap, P.pattern, ok);
await closePool(); stubs.close(); r2.close();
done();
