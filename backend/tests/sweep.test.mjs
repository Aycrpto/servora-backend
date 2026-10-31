// Site-wide sweep: no "undefined" / "NaN" / "null" / bare "from" anywhere a pro
// appears (service cards, pros strip, results, profile, contact form,
// Book-a-Pro manual + GPS), plus the trade picker's interaction contract.
// Three test pros on the Neon TEST branch; 360 and 1440 px, light and dark.
//   node tests/sweep.test.mjs
import { query, closePool, beginDbRun, cleanup } from './lib/db.mjs';
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, outDir, ADMIN_KEY } from './lib/harness.mjs';
import { startStubs } from './lib/stubs.mjs';
import { startR2Stub } from './lib/r2stub.mjs';
import { makeApplicants } from './lib/pros.mjs';

const { ok, crash, done, section } = reporter();
const OUT = outDir('sweep');
await assertPortFree(8330);
const stubs = await startStubs(8331);
const r2 = await startR2Stub(8332);
const app = startApp({ port: 8330, db: true });
await app.ready();
const snap = await beginDbRun();
const P = makeApplicants(app, 'sweep');

const BAD = /\bundefined\b|\bNaN\b|\bnull\b|\[object Object\]|\bfrom\s*(?:\n|$)/im;
let page;
try {
  section('test data');
  const A = await P.register({ name: 'Sweep Test Ada' }, { approve: true });
  const B = await P.register({ name: 'Sweep Test Bola', lga: 'Surulere' }, { approve: true });
  const C = await P.register({ name: 'Sweep Test Chidi', trade: 'Electricians', state: 'Oyo', lga: 'Ibadan North' }, { approve: true });
  const s = await P.login(A);
  ok((await app.api('PATCH', `/api/pros/${A.id}`, { bio: 'Leaks, pumps and bathroom refits.', responseMins: 30, priceFrom: 15000 }, { Authorization: 'Bearer ' + s.token })).status === 200, 'pro A: price, response time and bio saved');
  ok((await app.api('POST', `/api/pros/${A.id}/availability`, { availableNow: true }, { Authorization: 'Bearer ' + s.token })).status === 200, 'pro A: marked available');
  const listed = (await app.api('GET', '/api/pros')).body.pros;
  ok([A, B, C].every((x) => listed.some((p) => p.id === x.id)), 'all three test pros are listed');

  page = await launch(9344);
  await page.send('Browser.grantPermissions', { permissions: ['geolocation'], origin: app.base });
  await page.send('Emulation.setGeolocationOverride', { latitude: 6.6050, longitude: 3.3490, accuracy: 30 });
  const textOf = (sel) => `(()=>{const e=document.querySelector(${JSON.stringify(sel)});return e?e.innerText:''})()`;
  const sweep = async (sel, label) => {
    const t = await page.evalJS(textOf(sel)); const m = t.match(BAD);
    ok(t.trim().length > 0 && !m, `${label}: no undefined/NaN/null/bare "from"`, m ? t.slice(Math.max(0, m.index - 80), m.index + 40) : t.slice(0, 120));
    return t;
  };
  const opts = (list = 'tradeList') => `[...document.querySelectorAll('#${list} .sp-opt')].map(o=>o.textContent.trim())`;
  const isOpen = (w) => `document.getElementById('${w}').classList.contains('open')`;
  const GRID_DONE = `!!document.querySelector('#resultsGrid .pro,#resultsGrid .empty-state')`;

  for (const v of [{ name: '1440', width: 1440, height: 900, mobile: false }, { name: '360', width: 360, height: 780, mobile: true }]) for (const theme of ['light', 'dark']) {
    const tag = `${v.name}-${theme}`;
    section(tag);
    const click = (sel) => page.clickSel(sel, v.mobile);
    const fresh = async () => { await page.open(app.base + '/', { ...v, theme }); await page.evalJS('scrollTo(0,0);1'); await sleep(300); };
    await fresh();
    await page.evalJS(`document.getElementById('pros').scrollIntoView();1`);
    await page.waitFor(`!!document.querySelector('#prosTrack .pro,#prosTrack .empty-state')`); await sleep(300);
    await sweep('#cats', `${tag} service cards`);
    const strip = await sweep('#prosTrack', `${tag} pros strip`);
    ok(/Sweep Test Ada/.test(strip) && /₦15,000/.test(strip) && /Quote on request/.test(strip), `${tag} strip: price when set, "Quote on request" when not`);

    // trade picker: keyword filter, ↓ + Enter, chevron, ↓×8, Esc, one panel at a time, Tab, no match
    await page.evalJS('scrollTo(0,0);1'); await sleep(200);
    await click('#searchInput'); await sleep(500);
    ok(await page.evalJS(isOpen('tradeWrap')) && (await page.evalJS(opts())).length === 8, `${tag} focusing the field opens all 8 trades`);
    await page.type('leak'); await sleep(300);
    ok(JSON.stringify(await page.evalJS(opts())) === '["Plumbers"]', `${tag} "leak" narrows to Plumbers`);
    await page.evalJS(`document.getElementById('resultsGrid').innerHTML='';1`);
    await page.key('ArrowDown', 'ArrowDown', 40); await sleep(100);
    await page.key('Enter', 'Enter', 13); await page.waitFor(GRID_DONE); await sleep(300);
    ok((await page.evalJS(`document.getElementById('searchInput').value`)) === 'Plumbers' && !(await page.evalJS(isOpen('tradeWrap'))), `${tag} ↓ + Enter picks Plumbers and opens results`);
    const res = await sweep('#results', `${tag} search results`);
    ok(/Sweep Test Ada/.test(res) && /Sweep Test Bola/.test(res) && /\(0 jobs\)/.test(res), `${tag} results show both plumbers`);
    for (const [x, who] of [[A, 'A'], [B, 'B']]) {
      await page.evalJS(`document.querySelector('#resultsGrid .pro[data-profile="${x.id}"] button[data-profile]').click();1`); await sleep(500);
      const pf = await sweep('#profileBg .pmodal', `${tag} profile (pro ${who})`);
      if (who === 'A') ok(/~30 min/.test(pf) && /₦15,000/.test(pf), `${tag} profile A shows response time and price`);
      else ok(/Quote on request/.test(pf), `${tag} profile B: price reads "Quote on request"`);
      await page.evalJS(`document.getElementById('profileClose').click();1`); await sleep(300);
    }
    await page.evalJS(`document.querySelector('#resultsGrid .pro[data-profile="${A.id}"] button[data-contact]').click();1`); await sleep(500);
    await sweep('#modalBg .modal', `${tag} contact form`);
    await page.evalJS(`document.getElementById('modalClose').click();1`); await sleep(300);
    await page.evalJS('scrollTo(0,0);1'); await sleep(300);
    await click('#comboToggle'); await sleep(500);
    ok((await page.evalJS(`document.querySelector('#tradeList .sp-opt.sel')?.textContent.trim()`)) === 'Plumbers', `${tag} chevron shows all trades with Plumbers ticked`);
    for (let k = 0; k < 8; k++) await page.key('ArrowDown', 'ArrowDown', 40);
    await sleep(200);
    const last = await page.evalJS(`(()=>{const l=document.getElementById('tradeList'),o=document.getElementById(document.getElementById('searchInput').getAttribute('aria-activedescendant'));const a=l.getBoundingClientRect(),b=o.getBoundingClientRect();return{name:o.textContent.trim(),inside:b.top>=a.top-1&&b.bottom<=a.bottom+1}})()`);
    ok(last.name === 'Photographers' && last.inside, `${tag} ↓×8 reaches Photographers and scrolls it into view`);
    await page.key('Escape', 'Escape', 27); await sleep(250);
    ok(!(await page.evalJS(isOpen('tradeWrap'))), `${tag} Esc closes it`);
    await click('#searchInput'); await sleep(400);
    if (v.mobile) await page.evalJS(`document.getElementById('stateTrigger').click();1`); else await click('#stateTrigger');
    await sleep(500);
    ok(!(await page.evalJS(isOpen('tradeWrap'))) && await page.evalJS(isOpen('cityWrap')), `${tag} opening the state panel closes the trade panel`);
    await page.type('riv'); await sleep(200);
    await page.key('Enter', 'Enter', 13); await sleep(300);
    ok((await page.evalJS(`document.getElementById('citySelect').value`)) === 'Rivers', `${tag} state search "riv" + Enter picks Rivers`);
    await page.evalJS(`document.getElementById('citySelect').value='Lagos';document.getElementById('citySelect').dispatchEvent(new Event('change'));1`);
    await page.evalJS(`(()=>{const i=document.getElementById('searchInput');i.value='';i.focus();return 1})()`);
    await page.type('zzz'); await sleep(300);
    const none = await sweep('#tradePop', `${tag} trade panel, no match`);
    ok(/No service matches “zzz”/.test(none), `${tag} honest no-match message`);
    await page.key('Tab', 'Tab', 9); await sleep(250);
    ok(!(await page.evalJS(isOpen('tradeWrap'))), `${tag} Tab closes the panel`);

    // free text; empty trade; Book-a-Pro manual + GPS
    await fresh();
    await page.evalJS(`(()=>{const i=document.getElementById('searchInput');i.value='wiring';document.getElementById('resultsGrid').innerHTML='';document.getElementById('searchForm').requestSubmit();return 1})()`);
    await page.waitFor(GRID_DONE); await sleep(300);
    const el = await sweep('#results', `${tag} free-text results ("wiring")`);
    ok(/None in Lagos yet, so showing other states/.test(el) && /Sweep Test Chidi/.test(el), `${tag} "wiring" → Electricians, honest out-of-state fallback`);
    await page.evalJS(`(()=>{const i=document.getElementById('searchInput');i.value='Photographers';document.getElementById('resultsGrid').innerHTML='';document.getElementById('searchForm').requestSubmit();return 1})()`);
    await page.waitFor(GRID_DONE); await sleep(300);
    ok(/No photographers on Servora yet/.test(await sweep('#results', `${tag} empty trade`)), `${tag} empty trade: honest empty state`);
    for (const mode of ['manual', 'gps']) {
      await fresh();
      await page.evalJS(`document.querySelector('[data-post]').click();1`); await sleep(500);
      await click('#bpServices [data-bp-svc="Plumbers"]'); await sleep(400);
      if (mode === 'manual') {
        await click('#bpManualLink'); await sleep(300);
        await page.evalJS(`(()=>{const s=document.getElementById('bpState');s.value='Lagos';s.dispatchEvent(new Event('change',{bubbles:true}));const a=document.getElementById('bpArea');a.value='Ikeja';a.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
      } else { await click('#bpUseGps'); await page.waitFor(`!document.getElementById('bpGeoOk').hidden`); }
      await sleep(200); await click('#bpToStep3'); await sleep(400);
      await page.evalJS(`(()=>{const d=document.getElementById('bpDesc');d.value='Kitchen sink is leaking';d.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
      await click('#bpToResults'); await page.waitFor(`!!document.querySelector('#bpResults .bp-rhead,#bpResults .bp-empty')`); await sleep(300);
      const bp = await sweep('#bpResults', `${tag} Book-a-Pro (${mode})`);
      if (mode === 'manual') ok(/1 verified Plumber in Ikeja/.test(bp) && !/Sweep Test Bola/.test(bp), `${tag} wizard: only the Ikeja pro matches Ikeja`);
      else ok(/near you/.test(bp) && /Available now/.test(bp) && /\b(\d+ m|\d+(\.\d)? km) away/.test(bp), `${tag} wizard GPS: distance and "Available now"`);
    }
  }
  ok(page.errors.length === 0, 'no page errors', page.errors);
} catch (e) { crash(e); }
try { await page?.close(); } catch {}
app.stop();
await cleanup(snap, P.pattern, ok);
await closePool(); stubs.close(); r2.close();
done();
