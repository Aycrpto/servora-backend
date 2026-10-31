// Hero dropdowns (trade + state pickers): open fully opaque, scroll to the last
// option with real mouse-wheel (desktop) and touch (mobile) input, momentum on
// a flick, every option reachable and clickable, the page behind never scrolls,
// and the panel paints over the next section instead of being clipped.
// 360 and 1440 px, light and dark. No database needed.
//   node tests/ui-dropdowns.test.mjs
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, outDir } from './lib/harness.mjs';

const { ok, crash, done, section } = reporter();
const OUT = outDir('ui-dropdowns');
const PORT = 8340;
await assertPortFree(PORT);
const app = startApp({ port: PORT, db: false, r2: false });
await app.ready();

const VIEWS = [{ name: '360', width: 360, height: 780, mobile: true }, { name: '1440', width: 1440, height: 900, mobile: false }];
const BAD = /\bundefined\b|\bNaN\b|\bnull\b|\bfrom\s*$/im;
const TRADE = { name: 'trade', open: '#searchInput', list: `document.querySelector('#tradePop [role=listbox]')`, unique: 8, last: 'Photographers' };
const STATE = { name: 'state', open: '#stateTrigger', list: `document.getElementById('stateList')`, unique: 37, last: 'Zamfara' };

const infoJS = (P) => `(()=>{const list=${P.list};const panel=list.closest('.sp-pop');const cs=getComputedStyle(panel),ls=getComputedStyle(list);
  const pr=panel.getBoundingClientRect();
  return{shown:pr.height>0&&cs.visibility!=='hidden'&&cs.display!=='none'&&+cs.opacity>0.99,text:panel.innerText,overflowY:ls.overflowY,
    scrollH:list.scrollHeight,clientH:list.clientHeight}})()`;
// Which options are really under the pointer at their own centre (catches
// clipping by an ancestor and panels painted under the next section).
const hitJS = (P) => `(()=>{const list=${P.list};const lr=list.getBoundingClientRect();
  return[...list.querySelectorAll('[role=option]')].map(o=>{const r=o.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;
    if(y<0||y>innerHeight||y<lr.top||y>lr.bottom)return null;const e=document.elementFromPoint(x,y);
    return e&&o.contains(e)?o.textContent.replace(/\\s+/g,' ').trim():null}).filter(Boolean)})()`;
const belowHeroJS = (P) => `(()=>{const panel=(${P.list}).closest('.sp-pop');const pr=panel.getBoundingClientRect();
  const hb=document.querySelector('.hero').getBoundingClientRect().bottom;if(pr.bottom<=hb+12)return'inside';const y=hb+10;if(y>innerHeight)return'below fold';
  const e=document.elementFromPoint(pr.left+pr.width/2,y);return e&&panel.contains(e)?'panel':'other'})()`;

async function exercise(page, P, v, tag) {
  await page.evalJS('scrollTo(0,0);1'); await sleep(250);
  await page.clickSel(P.open, v.mobile); await sleep(800);
  const info = await page.evalJS(infoJS(P));
  ok(info.shown, `${tag} ${P.name}: panel opens, fully opaque`);
  await page.shot(`${OUT}/${tag}-${P.name}-open.png`);
  ok(!BAD.test(info.text), `${tag} ${P.name}: no "undefined"/"NaN"/"null"/bare "from"`, info.text.match(BAD)?.[0]);
  const reached = new Set(await page.evalJS(hitJS(P)));
  const lr = await page.evalJS(`(()=>{const r=(${P.list}).getBoundingClientRect();return{x:r.left+r.width/2,y:Math.min(r.top+r.height/2,innerHeight-40)}})()`);
  const pageY0 = await page.evalJS('scrollY');
  let prev = -1, still = 0;
  for (let i = 0; i < 60 && still < 2; i++) {
    if (v.mobile) { await page.drag(lr.x, lr.y, -120, 6, true); await sleep(250); }
    else { await page.wheel(lr.x, lr.y, 100); await sleep(120); }
    (await page.evalJS(hitJS(P))).forEach((n) => reached.add(n));
    const st = await page.evalJS(`(${P.list}).scrollTop`);
    still = st === prev ? still + 1 : 0; prev = st;
  }
  await sleep(500);
  (await page.evalJS(hitJS(P))).forEach((n) => reached.add(n));
  const end = await page.evalJS(`(()=>{const l=${P.list};return{top:l.scrollTop,max:l.scrollHeight-l.clientHeight}})()`);
  ok(end.max > 0 && end.top >= end.max - 1, `${tag} ${P.name}: ${v.mobile ? 'touch' : 'mouse wheel'} scrolls the list to its end (${end.top}/${end.max})`);
  ok((await page.evalJS(hitJS(P))).includes(P.last), `${tag} ${P.name}: last option "${P.last}" is on screen and clickable`);
  await page.shot(`${OUT}/${tag}-${P.name}-end.png`);
  ok(reached.size === P.unique, `${tag} ${P.name}: ${reached.size} of ${P.unique} options reachable`, [...reached]);
  if (v.mobile) {
    await page.drag(lr.x, lr.y - 60, 60, 4);   // quick flick back up
    const atLift = await page.evalJS(`(${P.list}).scrollTop`); await sleep(700);
    const later = await page.evalJS(`(${P.list}).scrollTop`);
    ok(later < atLift, `${tag} ${P.name}: a flick keeps scrolling after the finger lifts (${atLift} → ${later})`);
  }
  ok(Math.abs((await page.evalJS('scrollY')) - pageY0) < 2, `${tag} ${P.name}: scrolling the list does not scroll the page behind it`);
  if (!v.mobile) ok(['panel', 'inside'].includes(await page.evalJS(belowHeroJS(P))), `${tag} ${P.name}: the panel paints over the next section (not clipped by the hero)`);
}

let page;
try {
  page = await launch(9341);
  for (const v of VIEWS) for (const theme of ['light', 'dark']) {
    const tag = `${v.name}-${theme}`;
    section(tag);
    await page.open(app.base + '/', { ...v, theme });
    await exercise(page, TRADE, v, tag);
    await page.evalJS(`document.body.click();1`); await sleep(300);
    await exercise(page, STATE, v, tag);
    await page.evalJS('document.body.click();1'); await sleep(200);
  }
  ok(page.errors.length === 0, 'no page errors', page.errors);
} catch (e) { crash(e); }
try { await page?.close(); } catch {}
app.stop();
console.log(`(screenshots: ${OUT})`);
done();
