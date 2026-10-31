/**
 * KYC admin review — the manual queue for professionals whose automated
 * ID+selfie check did not cleanly pass.
 *
 * Every route here is gated by ADMIN_API_KEY (x-admin-key header), including
 * the image endpoint: government IDs and selfies are never publicly reachable.
 *
 *   GET  /api/admin/kyc            queue (default: pending_review)
 *   GET  /api/admin/kyc/:id        one pro's full verification record
 *   GET  /api/admin/kyc/:id/image/:kind   idDocument | selfie → 60-second signed link
 *   POST /api/admin/kyc/:id/decision      { decision: 'approve'|'reject', reason? }
 *   POST /api/admin/kyc/:id/hold          { hold: true|false, reason }  legal hold on image deletion
 */
import { withTransaction } from '../db/pool.js';
import { kycImageLink, kycStorageReady, KYC_KINDS, KYC_LINK_SECONDS } from '../store/kycStore.js';
import { listProsForKyc, getProWithKyc, updatePro, recordKycDecision } from '../store/professionals.js';
import { isUuid } from '../store/util.js';
import { isAdmin } from '../middleware/adminAuth.js';
import { setKycHold } from '../store/kycRetention.js';
import { KYC_IMAGE_RETENTION_DAYS } from '../services/kycRetention.js';
import { notifyDecision } from '../services/kycNotify.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** When this pro's ID images go (or went), and why they might not. */
const retentionOf = (p) => {
  const from = p.kycDecidedAt || p.createdAt;
  return {
    days: KYC_IMAGE_RETENTION_DAYS,
    decidedAt: p.kycDecidedAt ?? null,
    clockFrom: p.kycDecidedAt ? 'decision' : 'submission',
    deleteAfter: from ? new Date(new Date(from).getTime() + KYC_IMAGE_RETENTION_DAYS * DAY_MS).toISOString() : null,
    deletedAt: p.kycImagesDeletedAt ?? null,
    hold: p.kycHold ?? null,
  };
};

// The router already enforces requireAdmin; this second check is defence in
// depth so a handler re-mounted elsewhere can never serve KYC data unguarded.
const adminOk = (req) => isAdmin(req);

/** Reviewer-facing view of a pro — contact details included (needed to follow up),
 *  but never the password hash or the raw provider payload. */
const reviewPro = (p) => ({
  id: p.id,
  name: p.name,
  phone: p.phone,
  email: p.email,
  category: p.category,
  state: p.state,
  lga: p.lga,
  status: p.status,
  createdAt: p.createdAt,
  idVerified: p.idVerified === true,
  idDocument: p.idDocument ? { type: p.idDocument.type, fileName: p.idDocument.fileName ?? null } : null,
  idVerification: p.idVerification ? {
    provider: p.idVerification.provider,
    outcome: p.idVerification.outcome,
    autoOutcome: p.idVerification.autoOutcome ?? null,   // provider's original verdict
    confidence: p.idVerification.confidence,
    match: p.idVerification.match,
    reasons: p.idVerification.reasons || [],
    checks: p.idVerification.checks || {},
    checkedAt: p.idVerification.checkedAt,
    error: p.idVerification.error ?? null,
    // Full audit trail for disputes — admin-only, never in a public response.
    raw: p.idVerification.raw ?? null,
    endpoint: p.idVerification.endpoint ?? null,
    environment: p.idVerification.environment ?? null,
    thresholdUsed: p.idVerification.thresholdUsed ?? null,
    httpStatus: p.idVerification.httpStatus ?? null,
    decidedBy: p.idVerification.decidedBy ?? null,
    decidedAt: p.idVerification.decidedAt ?? null,
    decisionReason: p.idVerification.decisionReason ?? null,
  } : null,
  hasImages: { idDocument: Boolean(p.kycMedia?.idDocument), selfie: Boolean(p.kycMedia?.selfie) },
  contactVerified: p.otpVerified === true,
  retention: retentionOf(p),
});

/** GET /api/admin/kyc?status=pending_review|verified|rejected|all */
export async function listKycQueue(req, res) {
  if (!adminOk(req)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  const status = String(req.query.status || 'pending_review');
  const pros = await listProsForKyc(status);
  res.json({ ok: true, count: pros.length, status, pros: pros.map(reviewPro) });
}

/** GET /api/admin/kyc/:id */
export async function getKycPro(req, res) {
  if (!adminOk(req)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  const pro = await getProWithKyc(req.params.id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found.' });
  res.json({ ok: true, pro: reviewPro(pro) });
}

/**
 * GET /api/admin/kyc/:id/image/:kind   (kind = idDocument | selfie)
 * Answers an authenticated reviewer with a 60-second signed link to the image
 * in the private R2 bucket. The link is the ONLY way to read these files, it is
 * issued only after the admin key check, and it is never logged or cached.
 * Returned as JSON (not a redirect) so the admin key can never follow the
 * request to Cloudflare.
 */
export async function getKycImage(req, res) {
  if (!adminOk(req)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  const { id, kind } = req.params;
  if (!KYC_KINDS.includes(kind)) {
    return res.status(400).json({ ok: false, error: "kind must be 'idDocument' or 'selfie'." });
  }
  const pro = await getProWithKyc(id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found.' });

  const key = pro.kycMedia?.[kind];
  if (!key) return res.status(404).json({ ok: false, error: 'No image on file.' });
  if (!kycStorageReady()) return res.status(503).json({ ok: false, error: 'ID image storage is not configured.' });

  console.info(`[kyc] ${kind} link issued for pro ${pro.id}`);   // audit trail; never the link
  res.set('Cache-Control', 'no-store, private');
  res.json({ ok: true, url: kycImageLink(key), expiresIn: KYC_LINK_SECONDS });
}

/**
 * POST /api/admin/kyc/:id/decision
 * Body: { decision: 'approve' | 'reject', reason? }
 * approve → status 'verified' + idVerified true (badge granted by a human)
 * reject  → status 'rejected', badge never granted, pro stays unlisted
 */
export async function decideKyc(req, res) {
  if (!adminOk(req)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  const { decision, reason } = req.body || {};
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ ok: false, error: "decision must be 'approve' or 'reject'." });
  }

  if (!isUuid(req.params.id)) return res.status(404).json({ ok: false, error: 'Professional not found.' });
  const result = await withTransaction(async (c) => {
    // Lock the row: two reviewers deciding at once must not both win.
    const { rows } = await c.query('SELECT id FROM professionals WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!rows[0]) return { code: 404, error: 'Professional not found.' };
    const p = await getProWithKyc(rows[0].id, c);
    if (p.status === 'verified' && p.idVerified === true) {
      return { code: 409, error: 'This professional is already verified.' };
    }
    const approved = decision === 'approve';
    await updatePro(p.id, {
      status: approved ? 'verified' : 'rejected',
      idVerified: approved,
      kycDecidedAt: new Date().toISOString(),   // the 90-day image retention clock starts now
      // Badge is granted only alongside idVerified — never left dangling.
      badges: approved
        ? Array.from(new Set([...(p.badges || []), 'v']))
        : (p.badges || []).filter((b) => b !== 'v'),
    }, c);
    if (p.idVerification) {
      await recordKycDecision(c, p.idVerification.id, {
        outcome: approved ? 'manually_approved' : 'manually_rejected',
        // Preserve what the provider originally said — a manual decision must
        // never erase the automated verdict it overrode.
        autoOutcome: p.idVerification.autoOutcome ?? p.idVerification.outcome ?? null,
        decidedBy: 'admin',
        decisionReason: reason ? String(reason).slice(0, 500) : null,
      });
    }
    return { id: p.id };
  });
  if (result.error) return res.status(result.code).json({ ok: false, error: result.error });

  const decided = await getProWithKyc(result.id);
  // Tell the applicant (by email, if they gave one) — after replying, never blocking.
  setImmediate(() => notifyDecision(decided, { approved: decision === 'approve', reason: reason ? String(reason).slice(0, 500) : null }));
  res.json({
    ok: true,
    decision,
    applicantEmailed: Boolean(decided.email),
    pro: reviewPro(decided),
    message: decision === 'approve'
      ? (decided.otpVerified
        ? 'Professional approved — ID Verified badge granted and profile is now live.'
        : 'Professional approved — badge granted; the profile goes live once they confirm their phone/email.')
      : 'Professional rejected — profile stays hidden and no badge is shown.',
  });
}

/**
 * POST /api/admin/kyc/:id/hold   { hold: true|false, reason }
 * Legal hold: while set, this pro's ID images are never deleted by the 90-day
 * rule (an open dispute or fraud report needs them). Setting one needs a reason.
 */
export async function holdKyc(req, res) {
  if (!adminOk(req)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  const { hold, reason } = req.body || {};
  if (typeof hold !== 'boolean') return res.status(400).json({ ok: false, error: 'hold must be true or false.' });
  const why = String(reason ?? '').trim().slice(0, 500);
  if (hold && !why) return res.status(400).json({ ok: false, error: 'Say why the images must be kept (e.g. the dispute or report).' });
  const result = await withTransaction((c) => setKycHold(c, req.params.id, { hold, reason: why }));
  if (result.error) return res.status(result.code).json({ ok: false, error: result.error });
  res.json({ ok: true, pro: reviewPro(await getProWithKyc(req.params.id)) });
}
