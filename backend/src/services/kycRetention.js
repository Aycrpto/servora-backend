/**
 * Deletes professionals' ID images a fixed 90 days after the KYC decision,
 * pass or fail (or 90 days after submission if nobody ever decided). A legal
 * hold pauses it. The decision record stays; only the images go.
 *
 * Runs inside the web service (Render's free plan has no cron): once shortly
 * after the database is ready, then every 6 hours. A transaction-scoped
 * advisory lock means only one instance sweeps at a time, and deletes are
 * idempotent, so a crash mid-sweep just finishes next time. Backstop outside
 * the app: an R2 lifecycle rule on the bucket deletes anything older than
 * 180 days. Logs counts only — never names, keys or links.
 */
import { withTransaction } from '../db/pool.js';
import { lockDueForDeletion, markImagesDeleted } from '../store/kycRetention.js';
import { deleteObject, r2Configured } from './r2.js';

export const KYC_IMAGE_RETENTION_DAYS = 90;
const BATCH = 25;
const EVERY_MS = 6 * 60 * 60 * 1000;

/** One full sweep. Returns { deleted, failed } (or { skipped }). */
export async function sweepKycImages({ days = KYC_IMAGE_RETENTION_DAYS } = {}) {
  if (!r2Configured()) return { skipped: 'storage not configured' };
  let deleted = 0, failed = 0;
  for (;;) {
    const batch = await withTransaction(async (c) => {
      const { rows: [lock] } = await c.query("SELECT pg_try_advisory_xact_lock(hashtext('servora:kyc-retention')) AS ok");
      if (!lock.ok) return { busy: true };
      const due = await lockDueForDeletion(c, { days, limit: BATCH });
      let done = 0, bad = 0;
      for (const row of due) {
        try {
          if (row.kyc_id_image_key) await deleteObject(row.kyc_id_image_key);
          if (row.kyc_selfie_key) await deleteObject(row.kyc_selfie_key);
          await markImagesDeleted(c, row.id);
          done++;
        } catch {
          bad++;   // left as-is; the next sweep tries again
        }
      }
      return { found: due.length, done, bad };
    });
    if (batch.busy) return { deleted, failed, skipped: 'another sweep is running' };
    deleted += batch.done; failed += batch.bad;
    if (batch.found < BATCH || batch.done === 0) break;
  }
  if (deleted || failed) console.info(`[kyc-retention] deleted ID images for ${deleted} professional(s)${failed ? `, ${failed} failed (will retry)` : ''}`);
  return { deleted, failed };
}

/** Start the schedule once the database is ready. */
export function startKycRetention(whenReady) {
  const run = () => sweepKycImages().catch((err) => console.error(`[kyc-retention] sweep failed: ${err.message}`));
  whenReady.then(() => {
    setTimeout(run, 60_000).unref();
    setInterval(run, EVERY_MS).unref();
  });
}
