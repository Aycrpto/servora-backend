// Installable app (PWA): manifest + icons, iOS tags, Chrome's own
// installability check, the service worker (shell from cache, API never
// served or cached), slow-connection speed, offline screens with the server
// really stopped, and the install banner rules on Android and iPhone user
// agents. No database needed.
//   node tests/pwa.test.mjs
import { launch, sleep } from './lib/cdp.mjs';
import { reporter, startApp, assertPortFree, outDir } from './lib/harness.mjs';

const { ok, crash, done, section } = reporter();
const OUT = outDir('pwa');
const PORT = 8340;
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const pngSize = (b) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20), alpha: b[25] === 6 });

await assertPortFree(PORT);
let app = startApp({ port: PORT, db: false, r2: false });
await app.ready();
const BASE = app.base;
const pages = [];
try {
  section('manifest and icons');
  const mr = await fetch(BASE + '/manifest.webmanifest');
  const m = await mr.json();
  ok(/application\/manifest\+json/.test(mr.headers.get('content-type')), 'manifest served as application/manifest+json');
  ok(m.name === 'Servora' && m.short_name === 'Servora' && m.display === 'standalone' && m.start_url === '/' && m.scope === '/' && m.theme_color === '#07341f', 'name, short_name, display: standalone, start_url, theme colour');
  let iconsOk = true;
  for (const i of m.icons) {
    const r = await fetch(BASE + i.src); const d = pngSize(Buffer.from(await r.arrayBuffer()));
    if (!r.ok || r.headers.get('content-type') !== 'image/png' || `${d.w}x${d.h}` !== i.sizes) iconsOk = false;
  }
  ok(iconsOk && ['192x192', '512x512'].every((s) => m.icons.some((i) => i.sizes === s && i.purpose === 'any')) && m.icons.filter((i) => i.purpose === 'maskable').length === 2,
    `all ${m.icons.length} icons exist at their declared sizes (incl. 192/512 and 2 maskable)`);
  const apple = pngSize(Buffer.from(await (await fetch(BASE + '/apple-touch-icon.png')).arrayBuffer()));
  ok(apple.w === 180 && apple.h === 180 && !apple.alpha, 'apple-touch-icon.png is 180×180 and opaque');

  section('Android Chrome: installable, service worker, caches');
  const a = await launch(9360); pages.push(a);
  await a.viewport({ width: 412, height: 915, mobile: true, ua: ANDROID });
  const net = [];
  a.on('Network.responseReceived', (p) => net.push({ url: p.response.url, sw: p.response.fromServiceWorker, type: p.type }));
  await a.goto(BASE + '/', 1500);
  const head = await a.evalJS(`({manifest:!!document.querySelector('link[rel=manifest]'),apple:document.querySelector('link[rel=apple-touch-icon]')?.getAttribute('href'),
    capable:document.querySelector('meta[name=apple-mobile-web-app-capable]')?.content,status:document.querySelector('meta[name=apple-mobile-web-app-status-bar-style]')?.content,
    title:document.querySelector('meta[name=apple-mobile-web-app-title]')?.content})`);
  ok(head.manifest && head.apple === '/apple-touch-icon.png' && head.capable === 'yes' && head.status && head.title === 'Servora', 'head has manifest, apple-touch-icon and iOS meta tags', head);
  await a.evalJS('navigator.serviceWorker.ready.then(()=>1)');
  await a.goto(BASE + '/', 1500);
  ok(await a.evalJS('!!navigator.serviceWorker.controller'), 'service worker installed and controlling the page');
  ok(!(await a.send('Page.getAppManifest')).errors?.length, 'Chrome parses the manifest without errors');
  const inst = (await a.send('Page.getInstallabilityErrors')).installabilityErrors;
  ok(inst.length === 0, 'Chrome reports the site installable', inst);
  ok(net.filter((n) => n.type === 'Document' && n.url.startsWith(BASE)).at(-1)?.sw === true, 'the page itself comes from the service worker cache');
  await a.evalJS(`Promise.all([fetch('/api/health'),fetch('/api/pros'),fetch('/api/locations')]).then(()=>1)`); await sleep(800);
  const apiNet = net.filter((n) => n.url.includes('/api/'));
  ok(apiNet.length > 0 && apiNet.every((n) => n.sw === false), `${apiNet.length} API responses, none served by the service worker`);
  const cached = await a.evalJS(`(async()=>{const out={};for(const k of await caches.keys()){out[k]=(await (await caches.open(k)).keys()).map(r=>r.url)}return out})()`);
  const urls = Object.values(cached).flat();
  ok(urls.length && !urls.some((u) => /\/api\/|\/uploads\//.test(u)), `nothing from /api/ or /uploads/ in any cache (${urls.length} files cached)`);
  const shell = Object.entries(cached).find(([k]) => k.startsWith('servora-shell-'))?.[1] || [];
  ok(['/', '/offline.html', '/manifest.webmanifest'].every((p) => shell.includes(BASE + p)), 'shell cache holds the page, the offline page and the manifest');

  section('slow connection');
  await a.send('Network.emulateNetworkConditions', { offline: false, latency: 1500, downloadThroughput: 40 * 1024, uploadThroughput: 20 * 1024 });
  await a.goto(BASE + '/', 300);
  const withSW = await a.evalJS(`Math.round(performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd)`);
  await a.send('Network.setBypassServiceWorker', { bypass: true });
  await a.goto(BASE + '/', 300);
  const withoutSW = await a.evalJS(`Math.round(performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd)`);
  await a.send('Network.setBypassServiceWorker', { bypass: false });
  await a.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  ok(withSW < 2500 && withSW * 3 < withoutSW, `slow link: ready in ${withSW} ms from the cache vs ${withoutSW} ms without`);
  await a.goto(BASE + '/', 1000);
  ok(!(await a.evalJS(`document.getElementById('offlineScreen').classList.contains('show')`)), 'a slow connection is not mistaken for offline');

  section('offline (server really stopped)');
  app.stop(); await sleep(800);
  for (const theme of ['light', 'dark']) {
    await a.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await a.evalJS(`localStorage.setItem('servora-theme','${theme}');1`);
    await a.goto(BASE + '/', 1500);
    const off = await a.evalJS(`({shown:document.getElementById('offlineScreen').classList.contains('show'),text:document.getElementById('offlineScreen').innerText,logo:!!document.querySelector('#offlineScreen .logo-mark')})`);
    ok(off.shown && /You’re offline/.test(off.text) && off.logo, `${theme}: page opens from cache and shows the branded offline screen`, off);
    await a.shot(`${OUT}/offline-app-${theme}.png`);
  }
  await a.goto(BASE + '/admin-kyc.html', 800);
  const offPage = await a.evalJS(`({title:document.title,text:document.body.innerText})`);
  ok(offPage.title === 'Offline · Servora' && /You’re offline/.test(offPage.text), 'any other page offline → the branded offline page', offPage.title);
  app = startApp({ port: PORT, db: false, r2: false }); await app.ready();
  await a.goto(BASE + '/', 1500);
  await a.evalJS(`document.getElementById('offlineRetry').click();1`); await sleep(1500);
  ok(!(await a.evalJS(`document.getElementById('offlineScreen').classList.contains('show')`)), 'back online: the offline screen goes away');
  await a.evalJS(`localStorage.removeItem('servora-theme');1`);
  await a.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });

  section('install banner (Android Chrome)');
  const bip = `(()=>{const e=new Event('beforeinstallprompt',{cancelable:true});e.prompt=()=>{window.__prompted=(window.__prompted||0)+1;return Promise.resolve()};e.userChoice=Promise.resolve({outcome:'accepted',platform:'web'});dispatchEvent(e);return 1})()`;
  const shown = () => a.evalJS(`document.getElementById('installBanner').classList.contains('show')`);
  const newVisit = async () => { await a.evalJS('sessionStorage.clear();1'); await a.goto(BASE + '/', 800); };
  await a.evalJS(`localStorage.clear();sessionStorage.clear();1`); await a.goto(BASE + '/', 800);
  await a.evalJS(bip); await sleep(5000);
  ok(!(await shown()), 'first visit: no banner, even when the browser offers install');
  await newVisit(); await a.evalJS(bip); await sleep(2500);
  ok(!(await shown()), 'second visit: not straight away');
  await sleep(2500);
  ok(await shown(), 'second visit: the banner appears');
  await a.shot(`${OUT}/install-android.png`);
  await a.evalJS(`document.getElementById('installGo').click();1`); await sleep(600);
  ok((await a.evalJS('window.__prompted')) === 1 && !(await shown()), 'Install opens the browser’s install prompt, then the banner goes');
  await newVisit(); await a.evalJS(bip); await sleep(5000);
  ok(!(await shown()), 'third visit: never again');
  await a.evalJS(`localStorage.clear();1`); await newVisit(); await newVisit(); await a.evalJS(bip); await sleep(5000);
  await a.evalJS(`document.getElementById('installLater').click();1`); await sleep(500);
  await newVisit(); await a.evalJS(bip); await sleep(5000);
  ok(!(await shown()) && (await a.evalJS(`localStorage.getItem('servora-install')`)) === 'dismissed', '“Not now” dismisses it for good');
  await a.evalJS(`localStorage.clear();1`); await newVisit(); await newVisit();
  await a.evalJS(`document.querySelector('[data-post]').click();1`); await sleep(300);
  await a.evalJS(bip); await sleep(5000);
  ok(!(await shown()), 'never over an open form (Book-a-Pro open)');
  await a.evalJS(`document.getElementById('bookProBg').classList.remove('open');1`); await sleep(9000);
  ok(await shown(), '…and appears once it closes');

  section('install banner (iPhone Safari)');
  const i = await launch(9361); pages.push(i);
  await i.viewport({ width: 390, height: 844, mobile: true, ua: IPHONE });
  // Safari never fires beforeinstallprompt; headless Chrome would (the site is installable).
  await i.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('beforeinstallprompt', e => e.stopImmediatePropagation(), true)` });
  await i.goto(BASE + '/', 800); await i.evalJS('sessionStorage.clear();1'); await i.goto(BASE + '/', 800); await sleep(5000);
  const ios = await i.evalJS(`({shown:document.getElementById('installBanner').classList.contains('show'),text:document.getElementById('installText').innerText,
    go:document.getElementById('installGo').textContent,laterHidden:getComputedStyle(document.getElementById('installLater')).display==='none'})`);
  ok(ios.shown && /Share, then Add to Home Screen/.test(ios.text) && ios.go === 'Got it' && ios.laterHidden, 'second visit: Share → Add to Home Screen, only “Got it” visible', ios);
  await i.shot(`${OUT}/install-ios.png`);
  await i.evalJS(`localStorage.clear();1`);
  await i.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(navigator,'standalone',{get:()=>true})` });
  await i.evalJS('sessionStorage.clear();1'); await i.goto(BASE + '/', 800); await i.evalJS('sessionStorage.clear();1'); await i.goto(BASE + '/', 800); await sleep(5000);
  ok(!(await i.evalJS(`document.getElementById('installBanner').classList.contains('show')`)), 'opened from the home screen: no banner');
  const errs = [...a.errors, ...i.errors].filter((e) => !/Failed to fetch|ERR_CONNECTION_REFUSED|NetworkError/.test(e));
  ok(errs.length === 0, 'no page errors (other than failed requests while offline)', errs);
} catch (e) { crash(e); }
for (const p of pages) await p.close();
app.stop();
console.log(`(screenshots: ${OUT})`);
done();
