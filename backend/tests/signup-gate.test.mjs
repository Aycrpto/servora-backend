// Sign-up gate: (1) pro-supplied markup renders as text everywhere, (2) trade,
// state, LGA and plan are validated server-side against the real lists and
// stored canonically, (3) the form's LGA picker offers only real LGAs.
// Neon TEST branch.   node tests/signup-gate.test.mjs
import { query, closePool, beginDbRun, cleanup } from './lib/db.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, outDir, ROOT, ADMIN_KEY } from './lib/harness.mjs';
import { startStubs } from './lib/stubs.mjs';
import { startR2Stub } from './lib/r2stub.mjs';
import { makeApplicants } from './lib/pros.mjs';

const { ok, crash, done, section } = reporter();
const OUT = outDir('signup-gate');
await assertPortFree(8330);
const stubs = await startStubs(8331);
const r2 = await startR2Stub(8332);
const app = startApp({ port: 8330, db: true });
await app.ready();
const snap = await beginDbRun();
const P = makeApplicants(app, 'gate');
const rowFor = async (email) => (await query('SELECT * FROM professionals WHERE email = $1', [email])).rows[0];

let page;
try {
  section('GET /api/locations');
  const loc = await app.api('GET', '/api/locations');
  const feStates = JSON.parse(readFileSync(path.join(ROOT, 'index.html'), 'utf8').match(/const NIGERIAN_STATES=(\[.*?\]);/)[1]);
  ok(loc.status === 200 && loc.body.states.length === 37, '37 states (36 + FCT)');
  ok(loc.body.states.reduce((n, s) => n + s.lgas.length, 0) === 774, '774 LGAs');
  ok(JSON.stringify(loc.body.states.map((s) => s.name).sort()) === JSON.stringify([...feStates].sort()), 'same state names as the site’s state picker');
  ok(/max-age=86400/.test(loc.headers.get('cache-control') || ''), 'cacheable for a day');

  section('registration refuses anything off the real lists (before storing anything)');
  const objects0 = r2.objects.size;
  for (const [label, over, field] of [
    ['an HTML name', { name: '<img src=x onerror=alert(1)>' }, 'name'],
    ['a script in the name', { name: 'Ada<script>alert(1)</script>' }, 'name'],
    ['a trade not among the 8', { trade: 'Hackers' }, 'trade'],
    ['markup around a real trade', { trade: '<b>Plumbers</b>' }, 'trade'],
    ['a state that doesn’t exist', { state: 'Atlantis' }, 'state'],
    ['markup around a real state', { state: '<i>Lagos</i>' }, 'state'],
    ['no LGA', { lga: '' }, 'lga'],
    ['an area that isn’t an LGA (Lekki)', { lga: 'Lekki' }, 'lga'],
    ['a real LGA from another state (Ikeja, Oyo)', { state: 'Oyo', lga: 'Ikeja' }, 'lga'],
    ['markup in the LGA', { lga: '<svg onload=alert(1)>Ikeja' }, 'lga'],
    ['a paid plan (Elite)', { plan: 'Elite' }, 'plan'],
  ]) {
    const f = P.fields(over);
    const r = await app.api('POST', '/api/pros/register', f);
    ok(r.status === 422 && r.body?.field === field && !(await rowFor(f.email)), `${label} → 422 on "${field}", nothing saved`, r.body);
  }
  ok(r2.objects.size === objects0, 'no ID or selfie stored for any refused registration');

  section('loose spellings of real values are stored canonically');
  for (const [over, want] of [
    [{ name: 'Adaeze Okafor-Bello', trade: 'plumbers', state: 'lagos', lga: 'eti osa' }, { category: 'Plumbers', state: 'Lagos', lga: 'Eti-Osa' }],
    [{ name: 'Ṣọlá Àdìgún', trade: 'AC TECHNICIANS', state: 'Abuja', lga: 'AMAC' }, { category: 'AC Technicians', state: 'FCT Abuja', lga: 'Abuja Municipal' }],
    [{ name: "J. O'Neil", trade: 'Electricians', state: 'Rivers', lga: 'obio akpor', plan: 'starter' }, { category: 'Electricians', state: 'Rivers', lga: 'Obio/Akpor' }],
    [{ name: 'Tunde Bakare', trade: 'Tutors', state: 'Ogun', lga: 'Shagamu' }, { category: 'Tutors', state: 'Ogun', lga: 'Sagamu' }],
  ]) {
    const p = await P.register(over, { confirm: false });
    const row = await rowFor(p.email);
    ok(row.category === want.category && row.state === want.state && row.lga === want.lga && row.area === want.lga && row.tier === 'starter',
      `${JSON.stringify(over.trade)}/${JSON.stringify(over.state)}/${JSON.stringify(over.lga)} → ${want.category} · ${want.lga}, ${want.state} · starter`);
  }

  section('a pro whose stored text is markup renders as plain text');
  // Registration refuses markup, so it is written straight into the row, the
  // way a bypass would, to prove the second line of defence (escaping).
  const X = await P.register({ name: 'Render Test Pro' }, { approve: true });
  const hook = (t) => `window.__xss=(window.__xss||[]).concat('${t}')`;
  const NAME = `<img src=x onerror="${hook('name')}">Ada <b id="xssb">Bold</b>`;
  await query('UPDATE professionals SET name=$2, lga=$3, area=$3, bio=$4, price_label=$5, skills=$6 WHERE id=$1',
    [X.id, NAME, `<svg onload="${hook('lga')}"></svg>Ikeja`, `<img src=x onerror="${hook('bio')}">`, `<img src=x onerror="${hook('price')}">₦5,000`, [`<img src=x onerror="${hook('skill')}">Leak repair`]]);
  ok((await app.api('GET', '/api/pros?category=Plumbers&state=Lagos')).body.pros.find((p) => p.id === X.id)?.name === NAME, 'listed with the markup name, as stored');
  const session = await P.login(X);
  page = await launch(9347);
  const clean = async (scope, label) => {
    const r = await page.evalJS(`(()=>{const s=document.querySelector(${JSON.stringify(scope)});if(!s)return{missing:true};
      return{injected:document.querySelectorAll('img[src="x"],svg[onload],b#xssb').length,ran:window.__xss||null,
        fetchedX:performance.getEntriesByType('resource').some(e=>/\\/x(\\?|$)/.test(e.name)),text:s.innerText}})()`);
    ok(!r.missing && r.injected === 0 && !r.ran && !r.fetchedX && r.text.includes('<img src=x'), `${label}: shown as text, nothing injected or run`, { ...r, text: r.text?.slice(0, 160) });
  };
  for (const v of [{ name: '1440', width: 1440, height: 900, mobile: false }, { name: '360', width: 360, height: 780, mobile: true }]) {
    const tag = v.name;
    await page.open(app.base + '/', { ...v });
    await page.evalJS(`document.getElementById('pros').scrollIntoView();1`); await page.waitFor(`!!document.querySelector('#prosTrack .pro')`); await sleep(300);
    await clean('#prosTrack', `${tag} pros strip`);
    await page.evalJS(`(()=>{const i=document.getElementById('searchInput');i.value='Plumbers';document.getElementById('searchForm').requestSubmit();return 1})()`);
    await page.waitFor(`!!document.querySelector('#resultsGrid .pro')`); await sleep(300);
    await clean('#resultsGrid', `${tag} search results`);
    await page.evalJS(`document.querySelector('#resultsGrid .pro[data-profile="${X.id}"] button[data-profile]').click();1`); await sleep(500);
    await clean('#profileBg .pmodal', `${tag} profile`); await clean('#pfSkills', `${tag} profile skills`);
    await page.evalJS(`document.getElementById('profileClose').click();1`); await sleep(300);
    await page.evalJS(`document.querySelector('#resultsGrid .pro[data-profile="${X.id}"] button[data-contact]').click();1`); await sleep(500);
    await clean('#modalBg .modal', `${tag} contact form`);
    await page.evalJS(`document.getElementById('modalClose').click();1`); await sleep(300);
    await page.evalJS(`document.querySelector('[data-post]').click();1`); await sleep(500);
    await page.evalJS(`document.querySelector('#bpServices [data-bp-svc="Plumbers"]').click();1`); await sleep(400);
    await page.evalJS(`document.getElementById('bpManualLink').click();1`); await sleep(300);
    await page.evalJS(`(()=>{const s=document.getElementById('bpState');s.value='Lagos';s.dispatchEvent(new Event('change',{bubbles:true}));const a=document.getElementById('bpArea');a.value='Ikeja';a.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('bpToStep3').click();return 1})()`); await sleep(400);
    await page.evalJS(`(()=>{const d=document.getElementById('bpDesc');d.value='Kitchen sink is leaking';d.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('bpToResults').click();return 1})()`);
    await page.waitFor(`!!document.querySelector('#bpResults .bp-rhead,#bpResults .bp-empty')`); await sleep(300);
    await clean('#bpResults', `${tag} Book-a-Pro results`);
    await page.evalJS(`localStorage.setItem('servora-pro',${JSON.stringify(JSON.stringify(session))});location.reload();1`); await sleep(1500);
    await page.evalJS(`document.querySelector('[data-leads]').click();1`); await sleep(900);
    await clean('#dashWho', `${tag} pro dashboard header`);
    await page.evalJS(`localStorage.removeItem('servora-pro');1`);
  }

  section('the sign-up form: LGA is a picker of the chosen state’s real LGAs');
  await page.open(app.base + '/', { width: 1440, height: 900, mobile: false });
  await page.waitFor(`typeof proSignupOpen!=='undefined'&&proSignupOpen===true`);
  await page.evalJS(`document.querySelector('[data-post-pro]').click();1`);
  ok(await page.waitFor(`document.getElementById('regBg').classList.contains('open')&&document.querySelectorAll('#rLga option').length>1`), 'the form opens and loads the LGA list');
  const lagos = await page.evalJS(`[...document.querySelectorAll('#rLga option')].slice(1).map(o=>o.value)`);
  ok(lagos.length === 20 && lagos.includes('Eti-Osa') && !lagos.includes('Lekki'), 'Lagos offers its 20 LGAs');
  await page.evalJS(`(()=>{const s=document.getElementById('rState');s.value='Rivers';s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`); await sleep(200);
  const rivers = await page.evalJS(`[...document.querySelectorAll('#rLga option')].slice(1).map(o=>o.value)`);
  ok(rivers.length === 23 && rivers.includes('Obio/Akpor'), 'switching to Rivers swaps in its 23 LGAs');
  await page.evalJS(`document.getElementById('rSubmit').click();1`); await sleep(300);
  ok((await page.evalJS(`document.getElementById('rLgaErr').textContent`)) === 'Choose the LGA you work in.', 'submitting without an LGA is blocked');
  for (const [val, allowed] of [['<b>x</b>', false], ["J. O'Neil", true], ['Ṣọlá Àdìgún', true]]) {
    await page.evalJS(`(()=>{const n=document.getElementById('rName');n.value=${JSON.stringify(val)};n.dispatchEvent(new Event('blur'));return 1})()`); await sleep(100);
    const err = await page.evalJS(`document.getElementById('rNameErr').textContent`);
    ok(allowed ? err === '' : err !== '', `form name check matches the server: ${JSON.stringify(val)} ${allowed ? 'allowed' : 'refused'}`);
  }
  await page.shot(`${OUT}/signup-form.png`);
  ok(page.errors.length === 0, 'no page errors', page.errors);
  ok(!/<img src=x/.test(app.logs()), 'server log holds no payloads');
} catch (e) { crash(e); }
try { await page?.close(); } catch {}
app.stop();
await cleanup(snap, P.pattern, ok);
await closePool(); stubs.close(); r2.close();
done();
