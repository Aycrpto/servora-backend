// Database helpers for suites that use the Neon TEST branch.
// Importing this module runs the production guard (lib/testdb.mjs) first.
import './testdb.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKEND } from './harness.mjs';
import { sleep } from './cdp.mjs';
import { STUB_COORDS } from './stubs.mjs';

const { query: rawQuery, closePool } = await import(pathToFileURL(path.join(BACKEND, 'src/db/pool.js')).href);

/** Retries transient network errors, so a blip can never skip a cleanup. */
export async function query(...args) {
  for (let i = 0; ; i++) {
    try { return await rawQuery(...args); }
    catch (e) {
      if (i >= 6 || !/getaddrinfo|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|terminated|timeout/i.test(`${e.code} ${e.message}`)) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}
export { closePool };

const TABLES = ['professionals', 'pro_sessions', 'password_resets', 'kyc_checks', 'otp_requests', 'otp_sends', 'leads', 'geocode_cache'];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n])));

/**
 * Call before creating anything. Refuses to run if test pros from an earlier
 * run are still there, and snapshots row counts and geocode keys so cleanup()
 * can prove the database is back exactly as it was.
 */
export async function beginDbRun() {
  const stale = (await query("SELECT count(*)::int n FROM professionals WHERE email LIKE '%@example.test'")).rows[0].n;
  if (stale) {
    console.error(`✗ ${stale} test pro(s) from an earlier run are still in the test database: clean them up first.`);
    process.exit(2);
  }
  return { before: await counts(), geoKeys: (await query('SELECT key FROM geocode_cache')).rows.map((r) => r.key) };
}

/** Remove this run's test pros (email pattern) and stand-in geocodes; report the counts. */
export async function cleanup(snapshot, emailPattern, ok) {
  const ids = (await query('SELECT id FROM professionals WHERE email LIKE $1', [emailPattern])).rows.map((r) => r.id);
  await query('DELETE FROM professionals WHERE id = ANY($1::uuid[])', [ids]);   // cascades sessions, kyc, otp, resets
  const geo = await query('DELETE FROM geocode_cache WHERE NOT (key = ANY($1::text[])) AND lat = $2 AND lng = $3', [snapshot.geoKeys, STUB_COORDS.lat, STUB_COORDS.lng]);
  const after = await counts();
  console.log(`\ncleanup: ${ids.length} test pros and ${geo.rowCount} stand-in geocodes removed`);
  ok(JSON.stringify(after) === JSON.stringify(snapshot.before), 'test database row counts back to exactly what they were before the run', { before: snapshot.before, after });
}
