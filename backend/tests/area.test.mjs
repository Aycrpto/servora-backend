// Neighbourhood → LGA matching for the customer's typed area (Book-a-Pro):
// every confirmed placement resolves to exactly the right pros, unplaced or
// ambiguous names match nothing, and the heading explains the match while the
// card keeps the pro's own LGA. Neon TEST branch.
//   node tests/area.test.mjs
import { closePool, beginDbRun, cleanup } from './lib/db.mjs';
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree } from './lib/harness.mjs';
import { startStubs } from './lib/stubs.mjs';
import { startR2Stub } from './lib/r2stub.mjs';
import { makeApplicants } from './lib/pros.mjs';

const { ok, crash, done, section } = reporter();
await assertPortFree(8330);
const stubs = await startStubs(8331);
const r2 = await startR2Stub(8332);
const app = startApp({ port: 8330, db: true });
await app.ready();
const snap = await beginDbRun();
const P = makeApplicants(app, 'area');

let page;
try {
  section('test pros (all plumbers, one per LGA)');
  const where = {
    etiosa: ['Lagos', 'Eti-Osa'], ibeju: ['Lagos', 'Ibeju-Lekki'], surulere: ['Lagos', 'Surulere'], ojo: ['Lagos', 'Ojo'],
    kosofe: ['Lagos', 'Kosofe'], shomolu: ['Lagos', 'Shomolu'], ikeja: ['Lagos', 'Ikeja'], mushin: ['Lagos', 'Mushin'],
    oshodi: ['Lagos', 'Oshodi-Isolo'], ph: ['Rivers', 'Port Harcourt'], obio: ['Rivers', 'Obio/Akpor'], amac: ['FCT Abuja', 'Abuja Municipal'],
  };
  const Pro = {}, nameOf = {};
  for (const [k, [state, lga]] of Object.entries(where)) {
    const p = await P.register({ name: `Area Test ${k[0].toUpperCase()}${k.slice(1)}`, state, lga }, { approve: true });
    Pro[k] = p.id; nameOf[p.id] = k;
  }
  const all = (await app.api('GET', '/api/pros?category=Plumbers')).body.pros.map((p) => p.id);
  ok(Object.values(Pro).every((id) => all.includes(id)), `all ${Object.keys(Pro).length} test pros are listed`);

  section('GET /api/pros?area=… resolves neighbourhoods to LGAs');
  const L = 'Lagos';
  for (const [state, area, want] of [
    [L, 'Lekki', ['etiosa']], [L, 'lekki phase1', ['etiosa']], [L, 'V.I.', ['etiosa']], [L, 'Ajah', ['etiosa']], [L, 'Ikoyi', ['etiosa']], [L, 'eti osa', ['etiosa']],
    [L, 'Obalende', ['etiosa']], [L, 'Sangotedo', ['etiosa']], [L, 'Badore', ['etiosa']], [L, 'Abraham Adesanya', ['etiosa']],
    [L, 'Lekki Free Trade Zone', ['ibeju']], [L, 'Ibeju-Lekki', ['ibeju']],
    [L, 'Aguda', ['surulere']], [L, 'Ojuelegba', ['surulere']], [L, 'Ojota', ['kosofe']], [L, 'Ojo', ['ojo']], [L, 'Alaba', ['ojo']],
    [L, 'Ogba-Aguda', ['ikeja']], [L, 'Ogba', ['ikeja']], [L, 'Omole Phase 2', ['ikeja']],
    [L, 'Gbagada', ['kosofe', 'shomolu']], [L, 'Ifako-Gbagada', ['kosofe']], [L, 'Soluyi', ['kosofe']],
    [L, 'Maryland', ['kosofe']], [L, 'Magodo', ['kosofe']], [L, 'Anthony Village', ['kosofe']],
    [L, 'UNILAG', ['shomolu']], [L, 'Akoka', ['shomolu']], [L, 'Palmgrove', ['shomolu']], [L, 'Pedro', ['shomolu']],
    [L, 'Fadeyi', ['mushin', 'shomolu']], [L, 'Ilasamaja', ['mushin', 'oshodi']], [L, 'Ilupeju', ['mushin']],
    [L, 'Ajao Estate', ['oshodi']], [L, 'Ago Palace', ['oshodi']], [L, 'Shogunle', ['oshodi']],
    [L, 'Yaba and Surulere', ['surulere']],
    [L, 'Alaba Oro', []], [L, 'Awoyaya', []], [L, 'Abijo', []], [L, 'Ifako', []], [L, 'Rumuola', []],
    ['Rivers', 'PH', ['ph', 'obio']], ['Rivers', 'Port Harcourt', ['ph', 'obio']], ['Rivers', 'D-Line', ['ph']], ['Rivers', 'Mile 2', ['ph']],
    ['Rivers', 'Rumuola', ['obio']], ['Rivers', 'Trans-Amadi', []],
    ['FCT Abuja', 'Wuse 2', ['amac']], ['FCT Abuja', 'Garki', ['amac']], ['FCT Abuja', 'Kubwa', []],
  ]) {
    const r = await app.api('GET', `/api/pros?category=Plumbers&state=${encodeURIComponent(state)}&area=${encodeURIComponent(area)}`);
    const matched = r.body.pros.filter((p) => p.areaMatch).map((p) => nameOf[p.id]).filter(Boolean).sort();
    const firstOk = !want.length || r.body.pros.slice(0, want.length).every((p) => p.areaMatch);
    ok(r.status === 200 && JSON.stringify(matched) === JSON.stringify([...want].sort()) && r.body.areaCovered === want.length > 0 && firstOk,
      `${state} · "${area}" → ${want.length ? want.join(' + ') : 'no area match'}`, { matched, area: r.body.area });
  }
  const lekki = (await app.api('GET', '/api/pros?category=Plumbers&state=Lagos&area=Lekki')).body;
  ok(JSON.stringify(lekki.area) === JSON.stringify({ lgas: ['Eti-Osa'], matched: ['Lekki'] }), 'the response says what "Lekki" resolved to');
  const plain = (await app.api('GET', '/api/pros?category=Plumbers&state=Lagos')).body;
  ok(!('area' in plain) && plain.pros.every((p) => !('areaMatch' in p)), 'no area searched → response shape unchanged');

  section('Book-a-Pro headings');
  page = await launch(9349);
  async function wizard(v, state, area) {
    await page.open(app.base + '/', { ...v });
    await page.evalJS(`document.querySelector('[data-post]').click();1`); await sleep(500);
    await page.evalJS(`document.querySelector('#bpServices [data-bp-svc="Plumbers"]').click();1`); await sleep(400);
    await page.evalJS(`document.getElementById('bpManualLink').click();1`); await sleep(300);
    await page.evalJS(`(()=>{const s=document.getElementById('bpState');s.value=${JSON.stringify(state)};s.dispatchEvent(new Event('change',{bubbles:true}));const a=document.getElementById('bpArea');a.value=${JSON.stringify(area)};a.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('bpToStep3').click();return 1})()`); await sleep(400);
    await page.evalJS(`(()=>{const d=document.getElementById('bpDesc');d.value='Kitchen sink is leaking';d.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('bpToResults').click();return 1})()`);
    await page.waitFor(`!!document.querySelector('#bpResults .bp-rhead,#bpResults .bp-empty')`); await sleep(300);
    return page.evalJS(`(()=>{const b=document.getElementById('bpResults');return{head:[...b.querySelectorAll('.bp-rhead')].map(h=>h.textContent),
      empty:(b.querySelector('.bp-empty h4')||{}).textContent||null,cards:[...b.querySelectorAll('.bp-grid .pro')].map(c=>c.querySelector('.trade').textContent)}})()`);
  }
  for (const v of [{ name: '1440', width: 1440, height: 900, mobile: false }, { name: '360', width: 360, height: 780, mobile: true }]) {
    let r = await wizard(v, 'Lagos', 'Lekki');
    ok(r.head[0] === '1 verified Plumber in Eti-Osa, the LGA that includes Lekki' && JSON.stringify(r.cards) === '["Plumber · Eti-Osa, Lagos"]', `${v.name} "Lekki": heading explains, card not relabelled, Ibeju-Lekki pro not offered`, r);
    r = await wizard(v, 'Rivers', 'PH');
    ok(r.head[0] === '2 verified Plumbers in PH (Port Harcourt and Obio/Akpor LGAs)' && r.cards.includes('Plumber · Obio/Akpor, Rivers'), `${v.name} "PH" covers both LGAs ("Obio/Akpor" cased correctly)`, r);
    r = await wizard(v, 'Lagos', 'Surulere');
    ok(r.head[0] === '1 verified Plumber in Surulere', `${v.name} typing an LGA reads as before`, r.head);
    r = await wizard(v, 'Lagos', 'Gbagada');
    ok(r.head[0] === '2 verified Plumbers in Gbagada (Kosofe and Shomolu LGAs)', `${v.name} "Gbagada" names both LGAs`, r.head);
    r = await wizard(v, 'Lagos', 'Ogba-Aguda');
    ok(r.head[0] === '1 verified Plumber in Ikeja, the LGA that includes Ogba Aguda' && r.cards.every((c) => !/Surulere/.test(c)), `${v.name} "Ogba-Aguda" → Ikeja, not Aguda in Surulere`, r);
    r = await wizard(v, 'Lagos', 'Awoyaya');
    ok(r.empty === 'No Plumbers in Awoyaya yet' && r.head.some((h) => /elsewhere in Lagos/.test(h)), `${v.name} an unplaced name: honest "none here yet", Lagos pros offered as elsewhere`, r);
  }
  ok(page.errors.length === 0, 'no page errors', page.errors);
} catch (e) { crash(e); }
try { await page?.close(); } catch {}
app.stop();
await cleanup(snap, P.pattern, ok);
await closePool(); stubs.close(); r2.close();
done();
