// Local stand-ins for third-party services, so tests never call the real ones.
//   POST /emails        Resend: records the email instead of sending it
//   GET  /search        Nominatim: always "Ikeja, Lagos" (6.6018, 3.3515)
//   GET  /bank/resolve  Paystack: resolves any account to a test name
// Point the app at it with RESEND_BASE_URL / NOMINATIM_URL (lib/harness does).
import { createServer } from 'node:http';

export const emails = [];   // what the Resend stand-in "sent": { from, to[], subject, text, html, auth }
export const calls = [];    // every request: { method, path }
export const STUB_COORDS = { lat: 6.6018, lng: 3.3515 };

const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

export function startStubs(port) {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://stub');
      const p = url.pathname;
      calls.push({ method: req.method, path: p });
      if (p === '/search') return send(res, 200, [{ lat: String(STUB_COORDS.lat), lon: String(STUB_COORDS.lng), display_name: 'Ikeja, Lagos, Nigeria' }]);
      if (p === '/emails' && req.method === 'POST') {
        let body = {}; try { body = JSON.parse(raw); } catch {}
        emails.push({ ...body, auth: req.headers.authorization });
        return send(res, 200, { id: `stub-${emails.length}` });
      }
      if (p === '/bank/resolve') return send(res, 200, { status: true, data: { account_name: 'TEST PRO ACCOUNT', account_number: url.searchParams.get('account_number') } });
      send(res, 404, { status: false, message: `stand-in has no ${p}` });
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

/** The 6-digit sign-up code most recently emailed to `address`. */
export function lastCodeFor(address) {
  const m = emails.filter((e) => [].concat(e.to || []).some((t) => t.includes(address))).pop();
  return m?.subject?.match(/(\d{6})/)?.[1] || null;
}
