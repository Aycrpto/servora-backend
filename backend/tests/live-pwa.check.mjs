// Read-only check of the LIVE site's installable app: loads pages, submits
// nothing, touches no data. Run after a deploy.
//   node tests/live-pwa.check.mjs [https://servora.ng]
import { launch } from './lib/cdp.mjs';
import { reporter } from './lib/harness.mjs';

const { ok, crash, done } = reporter();
const BASE = process.argv[2] || 'https://servora.ng';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
let p;
try {
  p = await launch(9363);
  const net = [];
  p.on('Network.responseReceived', (x) => net.push({ url: x.response.url, sw: x.response.fromServiceWorker, type: x.type }));
  await p.viewport({ width: 412, height: 915, mobile: true, ua: ANDROID });
  await p.goto(BASE + '/', 2500);
  await p.evalJS('navigator.serviceWorker.ready.then(()=>1)', 30000);
  await p.goto(BASE + '/', 2500);
  ok(await p.evalJS('!!navigator.serviceWorker.controller'), 'service worker controls the page');
  ok(!(await p.send('Page.getAppManifest')).errors?.length, 'manifest parses');
  const inst = (await p.send('Page.getInstallabilityErrors')).installabilityErrors;
  ok(inst.length === 0, 'Chrome reports the site installable', inst);
  ok(net.filter((n) => n.type === 'Document' && n.url.startsWith(BASE)).at(-1)?.sw === true, 'the page comes from the service worker cache');
  const api = net.filter((n) => n.url.includes('/api/'));
  ok(api.length > 0 && api.every((n) => n.sw === false), `${api.length} API responses, none from the service worker`);
  ok((await p.evalJS(`(async()=>{let n=0;for(const k of await caches.keys())for(const r of await (await caches.open(k)).keys())if(/\\/api\\//.test(r.url))n++;return n})()`)) === 0, 'no API response in any cache');
  ok(p.errors.length === 0, 'no page errors', p.errors);
} catch (e) { crash(e); }
try { await p?.close(); } catch {}
done();
