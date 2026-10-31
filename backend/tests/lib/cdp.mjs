// Minimal headless-Chrome driver over the DevTools protocol (Node's built-in
// WebSocket, no dependencies). Supports pages, network events and service
// workers. Set CHROME_PATH if Chrome isn't in the default Windows location.
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

/** Launch a fresh, throwaway Chrome. The profile path is kept SHORT on purpose:
 *  Chrome's Cache Storage nests deep folders inside the profile, and a long
 *  base path breaks it on Windows ("Unexpected internal error"). */
export async function launch(port) {
  const profileDir = path.join(tmpdir(), `svt${port}`);
  rmSync(profileDir, { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, '--hide-scrollbars',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
  }
  if (!target) { chrome.kill(); throw new Error(`Chrome did not start (CHROME_PATH=${CHROME})`); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const pending = new Map(); const listeners = []; const errors = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    if (m.method) for (const l of [...listeners]) if (l.method === m.method) l.fn(m.params);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id; pending.set(i, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const on = (method, fn) => listeners.push({ method, fn });
  const once = (method) => new Promise((resolve) => { const l = { method, fn: (p) => { listeners.splice(listeners.indexOf(l), 1); resolve(p); } }; listeners.push(l); });
  /** Evaluate in the page; never hangs (a promise that never settles fails after `ms`). */
  const evalJS = async (expr, ms = 30000) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      sleep(ms).then(() => { throw new Error(`eval timed out after ${ms} ms: ${expr.slice(0, 80)}`); })]);
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');

  const page = {
    send, on, once, evalJS, errors,
    async goto(url, wait = 600) {
      const loaded = once('Page.loadEventFired');
      await Promise.race([send('Page.navigate', { url }), sleep(20000)]);
      await Promise.race([loaded, sleep(20000)]); await sleep(wait);
    },
    /** Open a page fresh at a size and colour scheme (and optional user agent). */
    async open(url, { width, height, mobile, theme = 'light', ua } = {}) {
      await page.viewport({ width, height, mobile, ua });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      await page.goto('about:blank', 50);
      await page.goto(url, 900);
      await evalJS(`try{localStorage.removeItem('servora-theme')}catch(e){};document.documentElement.setAttribute('data-theme','${theme}');document.documentElement.style.scrollBehavior='auto';document.querySelectorAll('.rv').forEach(e=>e.classList.add('in'));1`);
      await sleep(300);
    },
    async viewport({ width, height, mobile, ua }) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
      await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
      if (ua) await send('Emulation.setUserAgentOverride', { userAgent: ua, platform: /iPhone|iPad/.test(ua) ? 'iPhone' : 'Linux armv8l' });
    },
    async center(sel) {
      return evalJS(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    },
    async click(x, y) {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    },
    async tap(x, y) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    },
    async clickSel(sel, mobile) { const c = await page.center(sel); return mobile ? page.tap(c.x, c.y) : page.click(c.x, c.y); },
    async wheel(x, y, dy) { await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); },
    /** Finger drag from real touch events, timestamped 8 ms apart (60 ms if slow)
     *  so the gesture speed, and any fling, is deterministic. slow=true rests
     *  the finger before lifting: no fling. */
    async drag(x, y, dy, steps = 8, slow = false) {
      const t0 = Date.now() / 1000, gap = slow ? 0.06 : 0.008, at = (i) => t0 + i * gap;
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], timestamp: at(0) });
      for (let i = 1; i <= steps; i++) await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + (dy * i) / steps }], timestamp: at(i) });
      if (slow) await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy }], timestamp: at(steps) + 0.4 });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: at(steps) + (slow ? 0.41 : 0.008) });
    },
    async key(key, code = key, keyCode) {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    },
    async type(text) { for (const ch of text) await send('Input.dispatchKeyEvent', { type: 'char', text: ch }); },
    async waitFor(expr, ms = 15000) { for (let t = 0; t < ms; t += 150) { if (await evalJS(expr)) return true; await sleep(150); } return false; },
    async shot(file, clip) {
      const r = await send('Page.captureScreenshot', clip ? { format: 'png', clip: { ...clip, scale: 1 } } : { format: 'png' });
      writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
  };
  page.close = async () => { try { ws.close(); } catch {} chrome.kill(); await sleep(500); try { rmSync(profileDir, { recursive: true, force: true }); } catch {} };
  return page;
}
