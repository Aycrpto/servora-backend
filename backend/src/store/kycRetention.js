/**
 * KYC image retention: which pros' ID images are due for deletion, recording
 * that they're gone, legal holds, and the once-only "awaiting review" notice.
 * Explicit SQL; every query is parameterised.
 */
import { db } from '../db/pool.js';
import { isUuid } from './util.js';

/**
 * Rows whose ID images are due: still stored, not on hold, and decided (or, if
 * never decided, submitted) more than `days` ago. Locks the rows it returns
 * (SKIP LOCKED), so a hold being set at the same moment waits for the sweep,
 * and a concurrent sweep takes different rows. Must run inside a transaction.
 */
export async function lockDueForDeletion(client, { days, limit }) {
  const { rows } = await client.query(
    `SELECT id, kyc_id_image_key, kyc_selfie_key
       FROM professionals
      WHERE (kyc_id_image_key IS NOT NULL OR kyc_selfie_key IS NOT NULL)
        AND NOT kyc_hold
        AND COALESCE(kyc_decided_at, created_at) < now() - make_interval(days => $1)
      ORDER BY COALESCE(kyc_decided_at, created_at)
      LIMIT $2
      FOR UPDATE SKIP LOCKED`, [days, limit]);
  return rows;
}

/** The images are gone from storage: forget their keys, remember when. */
export async function markImagesDeleted(client, id) {
  await client.query(
    `UPDATE professionals
        SET kyc_id_image_key = NULL, kyc_selfie_key = NULL,
            kyc_images_deleted_at = now(), updated_at = now()
      WHERE id = $1`, [id]);
}

/**
 * Set or clear a legal hold. Returns { ok } or { error, code }. A hold on a pro
 * whose images are already deleted is refused: there is nothing left to keep.
 */
export async function setKycHold(client, id, { hold, reason }) {
  if (!isUuid(id)) return { code: 404, error: 'Professional not found.' };
  const { rows } = await client.query(
    'SELECT kyc_images_deleted_at FROM professionals WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) return { code: 404, error: 'Professional not found.' };
  if (hold && rows[0].kyc_images_deleted_at) {
    return { code: 409, error: 'The ID images were already deleted under the 90-day rule; there is nothing to hold.' };
  }
  await client.query(
    `UPDATE professionals
        SET kyc_hold = $2, kyc_hold_reason = $3, kyc_hold_set_at = CASE WHEN $2 THEN now() END, updated_at = now()
      WHERE id = $1`, [id, hold, hold ? reason : null]);
  return { ok: true };
}

/**
 * Claim the one "awaiting review" notice for a pro. Returns the details for
 * the email the first time (and only while they're pending), null after.
 */
export async function claimReviewNotice(id) {
  const { rows } = await db().query(
    `UPDATE professionals SET kyc_review_notified_at = now()
      WHERE id = $1 AND status = 'pending_review' AND kyc_review_notified_at IS NULL
      RETURNING category, state, lga, created_at`, [id]);
  if (!rows[0]) return null;
  const { rows: q } = await db().query(
    "SELECT count(*)::int AS n FROM professionals WHERE status = 'pending_review' AND otp_verified");
  return { ...rows[0], waiting: q[0].n };
}
