// ID images in a private R2 bucket: stored byte-for-byte under R2 keys, never
// on disk; reviewers get 60-second signed links only with the admin key;
// links expire; failures store nothing; without R2 configured, registration
// refuses. A strict signature-checking R2 stand-in. Neon TEST branch.
//   node tests/kyc-storage.test.mjs        (takes ~2 min: waits out a link's 60 s)
import { query, closePool, beginDbRun, cleanup } from './lib/db.mjs';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, outDir, ADMIN_KEY, PNG, PNG_B, BACKEND } from './lib/harness.mjs';
import { startStubs } from './lib/stubs.mjs';
import { startR2Stub, R2_TEST } from './lib/r2stub.mjs';
import { makeApplicants } from './lib/pros.mjs';

const { ok, crash, done, section } = reporter();
const OUT = outDir('kyc-storage');
await assertPortFree(8330); await assertPortFree(8333);
const stubs = await startStubs(8331);
const r2 = await startR2Stub(8332);
const app = startApp({ port: 8330, db: true });
await app.ready();
const snap = await beginDbRun();
const P = makeApplicants(app, 'kycstore');
const admin = { 'x-admin-key': ADMIN_KEY };
const bytesOf = (d) => Buffer.from(d.split(',')[1], 'base64');
const rowFor = async (email) => (await query('SELECT id, kyc_id_image_key, kyc_selfie_key, status FROM professionals WHERE email = $1', [email])).rows[0];
const filesUnder = (d) => (existsSync(d) ? readdirSync(d, { recursive: true }) : []).length;
const privateBefore = filesUnder(path.join(BACKEND, 'private'));

let page, noR2;
try {
  section('setup');
  ok((await app.api('GET', '/api/health')).body.idStorage === 'r2', 'health reports idStorage: r2');
  ok((await query("SELECT count(*)::int n FROM pg_constraint WHERE conname IN ('professionals_kyc_id_image_key_r2','professionals_kyc_selfie_key_r2')")).rows[0].n === 2, 'key columns only accept R2 object keys (migration 004)');

  section('registration stores the ID and selfie in the private bucket');
  const p = await P.register({ idImage: PNG, selfieImage: PNG_B }, { confirm: false });
  const row = await rowFor(p.email);
  const KEY = (kind) => new RegExp(`^kyc/${row.id}/${kind}-[0-9a-f-]{36}\\.png$`);
  ok(KEY('idDocument').test(row.kyc_id_image_key) && KEY('selfie').test(row.kyc_selfie_key), 'Postgres holds R2 keys: kyc/<pro id>/<kind>-<uuid>.png');
  ok(r2.objects.get(row.kyc_id_image_key)?.buf.equals(bytesOf(PNG)) && r2.objects.get(row.kyc_id_image_key)?.type === 'image/png', 'the ID is in the bucket, byte-for-byte, as image/png');
  ok(r2.objects.get(row.kyc_selfie_key)?.buf.equals(bytesOf(PNG_B)), 'the selfie is in the bucket, byte-for-byte');
  ok(r2.seen.filter((x) => x.method === 'PUT').every((x) => x.ok), 'every upload correctly signed (recomputed from the wire)');
  ok(filesUnder(path.join(BACKEND, 'private')) === privateBefore, 'nothing written to the server’s disk');
  ok(!JSON.stringify((await app.api('GET', '/api/pros')).body).includes('kyc/'), 'object keys never appear in public responses');
  ok(row.status === 'pending_review', 'with no automated check, the applicant waits for manual review');

  section('the bucket is private; reviewers get 60-second links with the key only');
  ok((await fetch(`http://127.0.0.1:8332/${R2_TEST.bucket}/${row.kyc_id_image_key}`)).status === 403, 'unsigned request for the image → 403');
  ok((await app.api('GET', `/api/admin/kyc/${row.id}/image/idDocument`)).status === 401, 'no admin key → 401');
  ok((await app.api('GET', `/api/admin/kyc/${row.id}/image/idDocument`, undefined, { 'x-admin-key': 'wrong' })).status === 401, 'wrong admin key → 401');
  const link = await app.api('GET', `/api/admin/kyc/${row.id}/image/idDocument`, undefined, admin);
  ok(link.status === 200 && link.body.expiresIn === 60 && /X-Amz-Expires=60(&|$)/.test(link.body.url) && /no-store/.test(link.headers.get('cache-control') || ''), 'admin key → { url, expiresIn: 60 }, never cached');
  ok(Buffer.from(await (await fetch(link.body.url)).arrayBuffer()).equals(bytesOf(PNG)), 'the link returns the exact ID image');
  ok((await fetch(link.body.url.replace('/idDocument-', '/selfie-'))).status === 403, 'an edited link → 403');
  ok((await app.api('GET', `/api/admin/kyc/${row.id}/image/passport`, undefined, admin)).status === 400, 'unknown image kind → 400');
  ok(/\[kyc\] idDocument link issued for pro /.test(app.logs()) && !app.logs().includes('X-Amz-Signature'), 'each link issue is logged; the link never is');

  section('failures store nothing');
  const before = r2.objects.size;
  let r = await app.api('POST', '/api/pros/register', P.fields({ phone: p.phone }));
  ok(r.status === 409 && r2.objects.size === before, 'duplicate phone → 409, nothing uploaded');
  r2.failNextRequest('PUT', 1);   // the ID uploads, the selfie upload fails
  const q = P.fields();
  r = await app.api('POST', '/api/pros/register', q);
  ok(r.status === 503 && !(await rowFor(q.email)) && r2.objects.size === before, 'storage fails mid-way → 503, no account, the half-stored ID deleted again');
  let blocked = 'accepted';
  try { await query("UPDATE professionals SET kyc_id_image_key = 'id_abc.png' WHERE id = $1", [row.id]); } catch (e) { blocked = /professionals_kyc_id_image_key_r2/.test(e.message) ? 'blocked' : e.message; }
  ok(blocked === 'blocked', 'the database refuses a non-R2 value in the key column');

  section('without R2 configured, registration refuses');
  noR2 = startApp({ port: 8333, db: true, r2: false });
  await noR2.ready();
  ok((await noR2.api('GET', '/api/health')).body.idStorage === 'not configured', 'health reports idStorage: not configured');
  const n = P.fields();
  r = await noR2.api('POST', '/api/pros/register', n);
  ok(r.status === 503 && !(await rowFor(n.email)), '→ 503, no account, no ID stored anywhere');
  ok(/registration refused: R2 storage is not configured/.test(noR2.logs()), 'the refusal is logged loudly');

  section('the admin review page');
  page = await launch(9350);
  await page.open(app.base + '/admin-kyc.html', { width: 1440, height: 900, mobile: false });
  await page.evalJS(`(()=>{document.getElementById('key').value=${JSON.stringify(ADMIN_KEY)};document.getElementById('gateGo').click();return 1})()`);
  const loaded = await page.waitFor(`[...document.querySelectorAll('[data-img] img')].filter(i=>i.complete&&i.naturalWidth>0).length>=2`);
  const imgs = await page.evalJS(`[...document.querySelectorAll('[data-img] img')].map(i=>({src:i.src,ref:i.referrerPolicy}))`);
  ok(loaded && imgs.every((i) => i.src.startsWith('http://127.0.0.1:8332/') && /X-Amz-Expires=60/.test(i.src) && i.ref === 'no-referrer'), 'ID and selfie load from signed links (no referrer)');
  ok(r2.seen.every((x) => !('x-admin-key' in x.headers)), 'the admin key never reaches the storage host');
  await page.shot(`${OUT}/admin-review.png`);

  section('links expire after 60 seconds');
  await sleep(61_500);
  ok((await fetch(link.body.url)).status === 403, 'the same link 61 s later → 403');
  ok(page.errors.length === 0, 'no page errors', page.errors);
} catch (e) { crash(e); }
try { await page?.close(); } catch {}
app.stop(); noR2?.stop();
await cleanup(snap, P.pattern, ok);
await closePool(); stubs.close(); r2.close();
done();
