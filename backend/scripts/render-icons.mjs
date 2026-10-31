// Renders the app icons (icons/*.png, apple-touch-icon.png) from the logo mark
// — the same SVG path the site uses — in headless Chrome. No fonts involved,
// so the output is deterministic. Run after changing the mark or colours:
//   npm run icons            (from backend/)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from '../tests/lib/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const S_PATH = 'M10 20c1.5 2 4 3 6.5 2.5 2.2-.4 3.5-2 3-3.8-.5-1.9-2.8-2.2-5-2.7-2.2-.5-4.2-1.2-4.5-3.2-.3-2 1.5-3.6 4-3.8 2.3-.2 4.3.7 5.5 2.3';
const GREEN = '#0e7a4a', GOLD = '#F2B84B';
// 'any'  = rounded square, transparent corners (like the favicon)
// 'full' = full-bleed square: maskable (Android crops it) and Apple (iOS rounds it; must be opaque)
const jobs = [
  ...[72, 96, 128, 144, 152, 192, 384, 512].map((n) => ({ file: `icons/icon-${n}.png`, size: n, kind: 'any', scale: 1 })),
  { file: 'icons/icon-maskable-192.png', size: 192, kind: 'full', scale: 1.05 },
  { file: 'icons/icon-maskable-512.png', size: 512, kind: 'full', scale: 1.05 },
  { file: 'icons/favicon-32.png', size: 32, kind: 'any', scale: 1.1 },
  { file: 'apple-touch-icon.png', size: 180, kind: 'full', scale: 1.15 },
];

mkdirSync(path.join(ROOT, 'icons'), { recursive: true });
const page = await launch(9364);
await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
for (const j of jobs) {
  await page.send('Emulation.setDeviceMetricsOverride', { width: j.size, height: j.size, deviceScaleFactor: 1, mobile: false });
  const html = `<!doctype html><html><body style="margin:0;background:transparent">
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${j.size}" height="${j.size}" style="display:block">
      <rect width="32" height="32" ${j.kind === 'any' ? 'rx="7"' : ''} fill="${GREEN}"/>
      <path id="s" d="${S_PATH}" stroke="${GOLD}" stroke-width="2.6" stroke-linecap="round" fill="none"/>
    </svg></body></html>`;
  await page.send('Page.navigate', { url: 'data:text/html;base64,' + Buffer.from(html).toString('base64') });
  await sleep(300);
  // Centre the S on its own bounding box, then scale it.
  await page.evalJS(`(()=>{const s=document.getElementById('s'),b=s.getBBox(),cx=b.x+b.width/2,cy=b.y+b.height/2;
    s.setAttribute('transform','translate(16 16) scale(${j.scale}) translate('+(-cx)+' '+(-cy)+')');return 1})()`);
  const shot = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: j.size, height: j.size, scale: 1 } });
  writeFileSync(path.join(ROOT, j.file), Buffer.from(shot.data, 'base64'));
  console.log('wrote', j.file);
}
await page.close();
