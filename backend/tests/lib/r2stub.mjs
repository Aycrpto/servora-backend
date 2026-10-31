// A strict local stand-in for a PRIVATE R2 bucket (path-style S3 API).
// Every request must be SigV4-signed with the test key: header auth for
// PUT/HEAD/DELETE, presigned query auth for GET. Signatures are recomputed from
// what actually arrived on the wire (catches anything fetch alters in transit),
// presigned links expire, and unsigned reads are refused like a private bucket.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { signHeaders, presign } = await import(pathToFileURL(path.join(BACKEND, 'src/services/r2.js')).href);

export const R2_TEST = { accessKeyId: 'R2TESTACCESSKEY', secretAccessKey: 'r2-test-secret-local-only', bucket: 'servora-kyc-test' };

export function startR2Stub(port, { accessKeyId, secretAccessKey, bucket } = R2_TEST) {
  const objects = new Map();          // key → { buf, type }
  const seen = [];                    // every request: { method, path, headers, ok, why }
  let failNext = null;                // { method, after } → answer 500 to simulate an outage
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const parseDate = (s) => new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
  const deny = (res, code, why, rec) => { rec.ok = false; rec.why = why; res.writeHead(code, { 'content-type': 'application/xml' }); res.end(`<Error><Code>${why}</Code></Error>`); };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, `http://${req.headers.host}`);
      const rec = { method: req.method, path: url.pathname, headers: { ...req.headers }, ok: true };
      seen.push(rec);
      const parts = decodeURIComponent(url.pathname).split('/');   // ['', bucket, ...key]
      if (parts[1] !== bucket) return deny(res, 404, 'NoSuchBucket', rec);
      const key = parts.slice(2).join('/');
      const p = decodeURIComponent(url.pathname);

      if (url.searchParams.has('X-Amz-Signature')) {                          // presigned
        if (req.method !== 'GET') return deny(res, 403, 'AccessDenied', rec);
        const q = Object.fromEntries(url.searchParams);
        const [ak, , region] = q['X-Amz-Credential'].split('/');
        if (ak !== accessKeyId || region !== 'auto') return deny(res, 403, 'InvalidAccessKeyId', rec);
        const expires = Number(q['X-Amz-Expires']);
        const at = parseDate(q['X-Amz-Date']);
        const want = presign({ host: req.headers.host, path: p, expires, accessKeyId, secretAccessKey, region: 'auto', date: at }).match(/X-Amz-Signature=([0-9a-f]+)/)[1];
        if (want !== q['X-Amz-Signature']) return deny(res, 403, 'SignatureDoesNotMatch', rec);
        if (Date.now() > at.getTime() + expires * 1000) return deny(res, 403, 'AccessDenied: Request has expired', rec);
        rec.expires = expires;
        const o = objects.get(key);
        if (!o) return deny(res, 404, 'NoSuchKey', rec);
        res.writeHead(200, { 'content-type': o.type, 'content-length': o.buf.length }); return res.end(o.buf);
      }

      const auth = req.headers.authorization || '';
      const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
      if (!m) return deny(res, 403, 'AccessDenied', rec);                 // private bucket: no anonymous access
      if (m[1] !== accessKeyId || m[3] !== 'auto') return deny(res, 403, 'InvalidAccessKeyId', rec);
      const headers = {};
      for (const n of m[4].split(';')) if (n !== 'x-amz-date' && n !== 'x-amz-content-sha256') headers[n] = req.headers[n];
      const payloadHash = req.headers['x-amz-content-sha256'];
      if (payloadHash !== sha(body)) return deny(res, 400, 'XAmzContentSHA256Mismatch', rec);
      const re = signHeaders({ method: req.method, path: p, headers, payloadHash, accessKeyId, secretAccessKey, region: 'auto', date: parseDate(req.headers['x-amz-date']) });
      if (re.authorization !== auth) return deny(res, 403, 'SignatureDoesNotMatch', rec);
      if (failNext && failNext.method === req.method && failNext.after-- <= 0) { failNext = null; return deny(res, 500, 'InternalError', rec); }

      if (req.method === 'PUT') { objects.set(key, { buf: body, type: req.headers['content-type'] }); res.writeHead(200); return res.end(); }
      if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
      if (req.method === 'HEAD') { res.writeHead(objects.has(key) ? 200 : 404); return res.end(); }
      return deny(res, 403, 'AccessDenied', rec);
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r({
    objects, seen, close: () => server.close(),
    /** Make the (after+1)-th next request of `method` fail with a 500. */
    failNextRequest: (method, after = 0) => { failNext = { method, after }; },
  })));
}
