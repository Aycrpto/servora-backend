/**
 * Professionals controller — listing, featured placement, registration.
 * The response shapes here are the contract the frontend's ServoraAPI maps from.
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/pool.js';
import { persistPortfolio, deleteStored } from '../store/uploads.js';
import {
  getPro, listVerifiedPros, listFeaturedPros, contactTaken, insertPro, insertKycCheck,
  updatePro as savePro, setLocationIfMissing,
} from '../store/professionals.js';
import { leadsForPro } from '../store/leads.js';
import { listBookingsForPro } from '../store/bookings.js';
import { isUniqueViolation } from '../store/util.js';
import { decodeKycImage, storeKycImages, deleteKycImages, kycStorageReady, StorageError } from '../store/kycStore.js';
import * as paystack from '../services/paystack.js';
import { hashPassword, passwordProblem } from '../services/passwords.js';
import { verifyPhotoIdWithSelfie } from '../services/dojah.js';
import { requestOtp } from '../services/otp.js';
import { cachedCoords, geocodePlace, haversineKm, hasCoords } from '../services/geocode.js';
import { AVATAR_PALETTE, passesOtpGate } from '../config.js';
import { canonicalTrade, canonicalState, canonicalLga, resolveArea } from '../services/locations.js';

const TIER_RANK = { elite: 0, pro: 1, starter: 2 };

/**
 * Public listing shape — never expose credentials, contact, bank/payout data,
 * the KYC images, or the raw verification payload. `idVerified` is a plain
 * boolean the UI uses to decide whether the "✓ ID Verified" badge is shown.
 */
const publicPro = ({ password, phone, email, idDocument, payout, kycMedia, idVerification,
  kycDecidedAt, kycImagesDeletedAt, kycHold, ...rest }) => ({
  ...rest,
  idVerified: rest.idVerified === true,
});

/** Compare phone numbers by their last 10 digits (0803… === +234803…). */
const normPhone = s => String(s || '').replace(/\D/g, '').slice(-10);

/** "Available now" pros rank above everyone else, in every mode. */
const availFirst = (a, b) => (b.availableNow === true) - (a.availableNow === true);
/** Closest first; pros we can't measure sort after those we can. */
const distanceAsc = (a, b) => {
  if (a.distanceKm == null && b.distanceKm == null) return 0;
  if (a.distanceKm == null) return 1;
  if (b.distanceKm == null) return -1;
  return a.distanceKm - b.distanceKm;
};

const SORTERS = {
  rating: (a, b) => (b.rating ?? 0) - (a.rating ?? 0),
  resp:   (a, b) => (a.responseMins ?? 999) - (b.responseMins ?? 999),
  price:  (a, b) => (a.priceFrom ?? Number.MAX_SAFE_INTEGER) - (b.priceFrom ?? Number.MAX_SAFE_INTEGER),
  jobs:   (a, b) => (b.jobsDone ?? 0) - (a.jobsDone ?? 0),
};

/**
 * GET /api/pros?category=&state=&area=&sort=
 * Only verified pros are listed. If the requested state has no pros yet,
 * falls back to nationwide results with stateCovered:false so the UI can
 * say "no pros in X yet — showing top pros nationwide".
 * `area` is what the customer typed (an LGA or a neighbourhood). Known names
 * resolve to LGAs through services/locations.js ("Lekki" → Eti-Osa); only text
 * the map doesn't recognise falls back to a case-insensitive match against each
 * pro's lga/area. Each pro carries `areaMatch`, and `area` reports what the text
 * resolved to, so the UI can say why a pro matched. `areaCovered` tells the
 * "Book a Pro" wizard whether to offer the
 * matched pros or fall back to "Post a job". Nearby (same-state) pros are still
 * returned so the UI can suggest alternatives.
 * Ranking rule: sort key first, then subscription tier (Elite > Pro > Starter).
 */
export async function listPros(req, res) {
  const { category, state, area, lat, lng, sort = 'rating' } = req.query;
  // Listed only when BOTH gates pass: ID verified (KYC) and contact verified
  // (OTP). passesOtpGate() grandfathers accounts created before the feature
  // shipped by DATE — a missing flag on a new account no longer slips through.
  let pros = (await listVerifiedPros({ category: category ? String(category) : null })).filter(passesOtpGate);

  // GPS mode: rank by real distance from the customer instead of by text.
  // Pros without coordinates can't be measured, so they sort after those that can.
  const cLat = Number(lat), cLng = Number(lng);
  if (Number.isFinite(cLat) && Number.isFinite(cLng)) {
    const withDistance = pros.map(p => {
      const d = hasCoords(p.location)
        ? haversineKm(cLat, cLng, p.location.lat, p.location.lng) : null;
      return { ...p, distanceKm: d == null ? null : Math.round(d * 10) / 10 };
    });
    // Ranking: available now → closest → best rated. A pro with no coordinates
    // can't be measured, so they fall to the end of their availability group
    // rather than being dropped entirely.
    withDistance.sort((a, b) =>
      availFirst(a, b) ||
      distanceAsc(a, b) ||
      (b.rating ?? 0) - (a.rating ?? 0) ||
      TIER_RANK[a.tier] - TIER_RANK[b.tier]);
    return res.json({
      pros: withDistance.map(p => ({ ...publicPro(p), distanceKm: p.distanceKm })),
      mode: 'gps', origin: { lat: cLat, lng: cLng },
      stateCovered: false, areaCovered: false,
    });
  }

  const inState = state ? pros.filter(p => p.state === state) : pros;
  const stateCovered = Boolean(state) && inState.length > 0;
  if (stateCovered) pros = inState;

  // Area match (only meaningful once we're within the requested state). A
  // recognised name decides on its own, so "Lekki" can't also substring-match
  // Ibeju-Lekki; the plain text match is only for names the map doesn't know.
  const typed = area ? String(area).trim() : '';
  const q = typed.toLowerCase();
  const resolved = stateCovered && typed ? resolveArea(state, typed) : { recognised: false, lgas: [], matched: [] };
  const matchesArea = p => Boolean(q) && (resolved.recognised
    ? resolved.lgas.includes(p.lga)
    : [p.lga, p.area].some(v => v && String(v).toLowerCase().includes(q)));
  const areaCovered = stateCovered && q ? pros.some(matchesArea) : false;

  const sorter = SORTERS[sort] || SORTERS.rating;
  // Manual (text) mode has no distances, so it's: available now → sort key → tier.
  const rank = (a, b) => availFirst(a, b) || sorter(a, b) || TIER_RANK[a.tier] - TIER_RANK[b.tier];
  // Surface area matches first, then the rest of the state, each ranked.
  if (areaCovered) {
    const inArea = pros.filter(matchesArea).sort(rank);
    const rest = pros.filter(p => !matchesArea(p)).sort(rank);
    pros = [...inArea, ...rest];
  } else {
    pros.sort(rank);
  }

  res.json({
    pros: pros.map(p => (q ? { ...publicPro(p), areaMatch: matchesArea(p) } : publicPro(p))),
    stateCovered, areaCovered,
    ...(q ? { area: { lgas: resolved.lgas, matched: resolved.matched } } : {}),
  });
}

/**
 * GET /api/pros/featured
 * Paid placement: Elite subscribers first, then Pro, ranked by rating.
 */
export async function featuredPros(_req, res) {
  const pros = (await listFeaturedPros())
    .filter(passesOtpGate)
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || (b.rating ?? 0) - (a.rating ?? 0))
    .slice(0, 8);
  res.json({ pros: pros.map(publicPro) });
}

/**
 * GET /api/pros/:id/leads
 * A professional's lead inbox: leads addressed to them directly, plus
 * open job posts matching their trade and state. Signed-in pro, self only
 * (requirePro + requireSelf on the route): it carries customers' names and
 * phone numbers.
 */
export async function proLeads(req, res) {
  const pro = await getPro(req.params.id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found' });

  // Direct-contact leads go only to the addressed pro. Open job posts fan out
  // STRICTLY by profession: the lead's service must equal the pro's category
  // (a lead with no service reaches no inbox — every entry path sets one), and
  // the state must match when the lead has one.
  const leads = await leadsForPro(pro);

  res.json({
    pro: { id: pro.id, name: pro.name, category: pro.category, state: pro.state },
    leads,
  });
}

/**
 * PATCH /api/pros/:id
 * A professional updates their own editable profile fields from the
 * dashboard: bio, responseMins, priceFrom, portfolio. Signed-in pro, self
 * only (requirePro + requireSelf on the route).
 */
export async function updatePro(req, res) {
  const pro = await getPro(req.params.id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found' });

  const { bio, responseMins, priceFrom, portfolio } = req.body || {};
  const patch = {};

  // Portfolio: the array IS the desired final state. New data URLs are
  // written to disk, kept URLs pass through, and files no longer listed
  // are deleted so removed photos don't linger on the server.
  if (portfolio !== undefined) {
    const next = persistPortfolio(portfolio);
    (pro.portfolio || []).forEach(old => {
      const url = typeof old === 'string' ? old : old?.url;
      if (url && !next.includes(url)) deleteStored(url);
    });
    patch.portfolio = next;
  }

  if (bio !== undefined && bio) patch.bio = String(bio).trim().slice(0, 300);
  if (responseMins !== undefined) {
    const n = Number(responseMins);
    if (Number.isFinite(n) && n >= 1 && n <= 720) patch.responseMins = Math.round(n);
  }
  if (priceFrom !== undefined) {
    const n = Number(priceFrom);
    if (Number.isFinite(n) && n >= 0) {
      patch.priceFrom = Math.round(n);
      patch.priceLabel = n > 0 ? '₦' + Math.round(n).toLocaleString('en-NG') : 'Quote on request';
    }
  }

  res.json({ ok: true, pro: publicPro(await savePro(pro.id, patch)) });
}

const NUBAN_RE = /^\d{10}$/;

/**
 * GET /api/pros/:id/availability   (pro, self only)
 * Current "Available now" state plus whether we have coordinates for them.
 */
export async function getAvailability(req, res) {
  const pro = await getPro(req.params.id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found.' });
  res.json({
    ok: true,
    availableNow: pro.availableNow === true,
    availabilityUpdatedAt: pro.availabilityUpdatedAt ?? null,
    hasLocation: Boolean(pro.location?.lat != null),
    location: pro.location ? { lat: pro.location.lat, lng: pro.location.lng } : null,
    area: [pro.lga, pro.state].filter(Boolean).join(', '),
  });
}

/**
 * POST /api/pros/:id/availability   (pro, self only)
 * Body: { availableNow: boolean }
 * Flipping this on is what puts a pro at the top of "near me" results, so it's
 * self-service and instant. Only verified pros can advertise availability.
 */
export async function setAvailability(req, res) {
  const { availableNow } = req.body || {};
  if (typeof availableNow !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'availableNow must be true or false.' });
  }

  const result = await withTransaction(async (c) => {
    const { rows } = await c.query('SELECT status FROM professionals WHERE id = $1 FOR UPDATE',
      [/^[0-9a-f-]{36}$/i.test(String(req.params.id)) ? req.params.id : null]);
    if (!rows[0]) return { code: 404, error: 'Professional not found.' };
    if (availableNow && rows[0].status !== 'verified') {
      return { code: 409, error: 'Your profile must be verified before you can go available.' };
    }
    return { pro: await savePro(req.params.id, { availableNow, availabilityUpdatedAt: new Date().toISOString() }, c) };
  });
  if (result.error) return res.status(result.code).json({ ok: false, error: result.error });

  res.json({
    ok: true,
    availableNow: result.pro.availableNow,
    availabilityUpdatedAt: result.pro.availabilityUpdatedAt,
    message: result.pro.availableNow
      ? 'You’re now shown as available — customers nearby will see you first.'
      : 'You’re now shown as unavailable.',
  });
}

/**
 * GET /api/pros/:id/bookings   (pro, self only)
 * The pro's jobs, newest first — powers the "My jobs" dashboard section where
 * they start/complete/dispute. Includes customer contact so they can reach out.
 */
export async function proBookings(req, res) {
  const bookings = await listBookingsForPro(req.params.id);
  res.json({ ok: true, count: bookings.length, bookings });
}

/**
 * GET /api/pros/:id/payout   (pro, self only)
 * Returns whether the pro has a payout account on file, masked for display.
 * Never returns the recipient_code or the full account number.
 */
export async function getPayoutAccount(req, res) {
  const pro = await getPro(req.params.id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found.' });

  const p = pro.payout;
  if (!p?.recipientCode) return res.json({ ok: true, hasAccount: false });
  res.json({
    ok: true,
    hasAccount: true,
    payout: { bankName: p.bankName, accountName: p.accountName, accountLast4: p.accountLast4, verified: !!p.verified },
  });
}

/**
 * POST /api/pros/:id/payout   (pro, self only)
 * Body: { accountNumber, bankCode, bankName? }
 * Verifies the bank account with Paystack, creates a Transfer Recipient, and
 * stores the durable recipient_code (plus masked display fields). This is what
 * lets the release flow pay the pro. The full account number is NOT persisted.
 */
export async function setPayoutAccount(req, res) {
  // Auth: a pro may only set their OWN payout account (requirePro + requireSelf on the route).
  const acct = String(req.body?.accountNumber || '').replace(/\s/g, '');
  const bank = String(req.body?.bankCode || '').trim();
  if (!NUBAN_RE.test(acct)) return res.status(400).json({ ok: false, error: 'Enter a valid 10-digit account number.' });
  if (!/^\d{3,6}$/.test(bank)) return res.status(400).json({ ok: false, error: 'Select a valid bank.' });

  const pro = await getPro(req.params.id);
  if (!pro) return res.status(404).json({ ok: false, error: 'Professional not found.' });

  // 1) Verify the account with the bank — prevents misdirected payouts.
  let resolved;
  try {
    resolved = await paystack.resolveAccount({ accountNumber: acct, bankCode: bank });
  } catch (err) {
    console.error('[payout] resolve', err.code || 'ERROR', '-', err.message);
    if (err.code === 'PAYSTACK_NOT_CONFIGURED') {
      return res.status(503).json({ ok: false, error: 'Payments are not configured on the server yet.' });
    }
    // A resolve failure almost always means bad account details (client error).
    return res.status(422).json({ ok: false, error: 'We couldn’t verify that account number with the selected bank. Please check and try again.' });
  }
  const accountName = resolved?.account_name || null;

  // 2) Create the durable Transfer Recipient.
  let recipient;
  try {
    recipient = await paystack.createTransferRecipient({ name: pro.name, accountNumber: acct, bankCode: bank });
  } catch (err) {
    console.error('[payout] recipient', err.code || 'ERROR', '-', err.message);
    if (err.code === 'PAYSTACK_NOT_CONFIGURED') {
      return res.status(503).json({ ok: false, error: 'Payments are not configured on the server yet.' });
    }
    return res.status(502).json({ ok: false, error: 'Payment gateway error while saving your bank account. Please try again.' });
  }

  // 3) Store the recipient_code + masked display fields. The full account
  //    number is deliberately NOT persisted — only the last 4 for display.
  const payout = {
    provider: 'paystack',
    recipientCode: recipient.recipient_code,
    bankCode: bank,
    bankName: recipient.details?.bank_name || (req.body?.bankName ? String(req.body.bankName).trim() : null),
    accountLast4: acct.slice(-4),
    accountName,
    verified: true,
    updatedAt: new Date().toISOString(),
  };
  await savePro(pro.id, { payout });

  // Safe summary only — no recipient_code, no full account number.
  res.status(200).json({
    ok: true,
    message: 'Payout account verified and saved.',
    payout: { bankName: payout.bankName, accountName, accountLast4: payout.accountLast4, verified: true },
  });
}

/**
 * POST /api/pros/register
 * Body: { name, phone, trade, state, lga, plan, idType, idImage, selfieImage, ... }
 *
 * ID verification is real: the ID document photo and a live selfie are sent to
 * Dojah's photoid/verify endpoint, which checks the document and face-matches
 * the selfie against the ID photo.
 *
 *   verified     → status 'verified',       idVerified true  (badge granted)
 *   rejected     → status 'pending_review', idVerified false (human decides)
 *   inconclusive → status 'pending_review', idVerified false (human decides)
 *
 * A professional is NEVER auto-rejected by the machine, and the ID-verified
 * badge is NEVER granted without an actual pass (or an explicit admin approval).
 */
const ID_TYPES = ["NIN", "Driver's Licence", "International Passport"];

/**
 * Pro display name: letters in any script (accented and combining marks
 * included, e.g. Yoruba tone marks), spaces, apostrophes (' or ’), hyphens
 * and dots; starts with a letter; 2–80 characters. The name is shown on
 * public listings, so nothing markup-like is ever stored.
 */
const PRO_NAME_RE = /^\p{L}[\p{L}\p{M}' .’-]{1,79}$/u;
const cleanProName = s => String(s ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');

export async function registerPro(req, res) {
  const { name, phone, email, trade, state, lga, plan, idType, idImage, selfieImage,
          idFileName, idFileSizeKB, portfolio, password, otpChannel } = req.body || {};

  const missing = ['name', 'phone', 'trade', 'state'].filter(f => !req.body?.[f]?.toString().trim());
  if (missing.length) {
    return res.status(400).json({ ok: false, error: `Missing required fields: ${missing.join(', ')}` });
  }

  const cleanName = cleanProName(name);
  if (!PRO_NAME_RE.test(cleanName)) {
    return res.status(422).json({ ok: false, field: 'name', error: 'Enter your name using letters only (spaces, apostrophes, hyphens and dots are fine), 2–80 characters.' });
  }

  // Trade, state and LGA must come from the real lists (services.json, the
  // 36 states + FCT, and that state's LGAs; see services/locations.js), and
  // the canonical spelling is what gets stored. Escaping on output is the
  // second line of defence, not the first.
  const cleanTrade = canonicalTrade(trade);
  if (!cleanTrade) {
    return res.status(422).json({ ok: false, field: 'trade', error: 'Choose your trade from the list.' });
  }
  const cleanState = canonicalState(state);
  if (!cleanState) {
    return res.status(422).json({ ok: false, field: 'state', error: 'Choose the state you work in from the list.' });
  }
  const cleanLga = canonicalLga(cleanState, lga);
  if (!cleanLga) {
    return res.status(422).json({ ok: false, field: 'lga', error: `Choose your LGA from the list for ${cleanState}.` });
  }
  // Tier drives ranking, so the client never picks it. Pre-launch there is
  // one plan (free, Starter); anything else is refused, not silently mapped.
  if ((plan ?? 'Starter').toString().trim().toLowerCase() !== 'starter') {
    return res.status(422).json({ ok: false, field: 'plan', error: 'Only the free Starter plan is available right now.' });
  }

  // Every account has its own password (there is no shared fallback).
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(422).json({ ok: false, field: 'password', error: pwProblem });

  // ID verification is MANDATORY: a recognised ID type, the document photo,
  // AND a live selfie to match against it.
  const cleanIdType = idType?.toString().trim() || '';
  if (!ID_TYPES.includes(cleanIdType)) {
    return res.status(422).json({ ok: false, field: 'id', error: 'Select a valid ID type (NIN, driver’s licence or international passport).' });
  }
  if (!idImage?.toString().trim()) {
    return res.status(422).json({ ok: false, field: 'id', error: 'A photo of your government ID is required to register.' });
  }
  if (!selfieImage?.toString().trim()) {
    return res.status(422).json({ ok: false, field: 'selfie', error: 'A live selfie is required so we can match it to your ID.' });
  }

  const cleanEmail = email?.toString().trim().toLowerCase() || null;

  // One account per phone / email. Checked server-side (it owns the data) and
  // enforced again by unique indexes when the row is inserted.
  const taken = await contactTaken({ phoneKey: normPhone(phone), email: cleanEmail });
  if (taken.phone) {
    return res.status(409).json({ ok: false, field: 'phone', error: 'This phone number is already registered. Try signing in instead.' });
  }
  if (taken.email) {
    return res.status(409).json({ ok: false, field: 'email', error: 'This email is already in use. Try signing in instead.' });
  }

  // Both images are kept in PRIVATE storage (R2, never /uploads) so a reviewer
  // can see exactly what was submitted if the automated check doesn't pass.
  // Check them now; store them only once everything else has passed.
  const idDoc = decodeKycImage(idImage);
  const selfie = decodeKycImage(selfieImage);
  if (!idDoc || !selfie) {
    return res.status(422).json({ ok: false, field: 'id', error: 'Those images could not be read. Upload clear JPG or PNG photos under 10MB.' });
  }
  // No private storage, no registration: ID images are never kept on the
  // server's disk as a fallback. Checked before the paid ID check runs.
  if (!kycStorageReady()) {
    console.error('[kyc] registration refused: R2 storage is not configured');
    return res.status(503).json({ ok: false, error: 'We can’t accept registrations right now. Please try again later.' });
  }

  // Run the real check. Never throws — a failure becomes a review, not a 500.
  const nameParts = cleanName.split(' ');
  const verification = await verifyPhotoIdWithSelfie({
    selfieImage,
    photoIdImage: idImage,
    firstName: nameParts[0],
    lastName: nameParts.length > 1 ? nameParts[nameParts.length - 1] : undefined,
  });
  const passed = verification.outcome === 'verified';

  const proId = randomUUID();
  let kycKeys;
  try {
    kycKeys = await storeKycImages(proId, { idDocument: idDoc, selfie });
  } catch (err) {
    console.error(`[kyc] registration refused: ${err instanceof StorageError ? err.message : 'image storage failed'}`);
    return res.status(503).json({ ok: false, error: 'We couldn’t store your ID securely just now, so nothing was saved. Please try again in a few minutes.' });
  }

  // Location fields: lga holds the canonical LGA, city holds the state —
  // the UI displays "LGA, State" (never "Ikeja, Ikeja").

  const pro = {
    id: proId,
    name: cleanName,
    phone: phone.trim(),
    email: cleanEmail,
    category: cleanTrade,
    state: cleanState,
    lga: cleanLga,
    area: cleanLga,
    city: cleanState,
    rating: null,          // earned job by job
    jobsDone: 0,
    priceFrom: null,
    priceLabel: 'Quote on request',
    responseMins: null,    // set by the pro from their dashboard, never assumed
    avatarColor: AVATAR_PALETTE[Math.floor(Math.random() * AVATAR_PALETTE.length)],
    // The ID-verified badge is granted ONLY by a real pass (or admin approval).
    badges: passed ? ['v'] : [],
    tier: 'starter',
    // scrypt hash — the raw value is never stored.
    password: await hashPassword(password),
    // Verification status is carried by the badge alone, never claimed in free text.
    bio: `New on Servora — ${cleanTrade.replace(/s$/, '').toLowerCase()} serving ${cleanLga}, ${cleanState}.`,
    review: null,
    skills: null,
    // Only a real pass makes a pro live/bookable; everything else waits for a human.
    status: passed ? 'verified' : 'pending_review',
    // An automated pass is a decision: it starts the 90-day image retention clock.
    kycDecidedAt: passed ? new Date().toISOString() : null,
    idVerified: passed,
    // Contact verification (OTP). The account is NOT active until the code
    // sent to their phone/email is entered — this is a separate gate from KYC.
    otpVerified: false,
    otpVerifiedAt: null,
    idDocument: { type: cleanIdType, fileName: idFileName ?? null, sizeKB: Number.isInteger(idFileSizeKB) ? idFileSizeKB : null },
    // Private filenames only — served exclusively via the admin-authed endpoint.
    kycMedia: { idDocument: kycKeys.idDocument, selfie: kycKeys.selfie },   // R2 object keys
    idVerification: {
      provider: verification.provider,
      outcome: verification.outcome,          // verified | rejected | inconclusive
      confidence: verification.confidence,
      match: verification.match,
      reasons: verification.reasons,
      checks: verification.checks,
      checkedAt: verification.checkedAt,
      error: verification.error ?? null,
      // Audit trail: the provider's untouched response plus the exact context
      // the decision was made in. Kept so a disputed rejection can be
      // reconstructed later — including which threshold applied at the time.
      raw: verification.raw ?? null,
      endpoint: verification.endpoint ?? null,
      environment: verification.environment ?? null,
      thresholdUsed: verification.thresholdUsed ?? null,
      httpStatus: verification.httpStatus ?? null,
      decidedBy: null, decidedAt: null, decisionReason: null,
    },
    // Optional past-work photos (max 5) — written to /uploads, stored as URLs
    portfolio: persistPortfolio(portfolio),
    // "Available now" — pros toggle this from their dashboard. Defaults off so
    // nobody is advertised as available without opting in.
    availableNow: false,
    availabilityUpdatedAt: null,
    // Approximate coordinates for distance ranking. Filled from the geocode
    // cache instantly when the State/LGA has been seen before, otherwise
    // resolved in the background right after we respond (see below).
    location: await cachedCoords(cleanLga, cleanState),
    createdAt: new Date().toISOString(),
  };

  // The pro and their KYC check are saved together. A duplicate that landed
  // during the Dojah call is caught by the unique indexes here.
  try {
    await withTransaction(async (c) => {
      await insertPro(c, pro);
      await insertKycCheck(c, pro.id, pro.idVerification);
    });
  } catch (err) {
    // Nothing references the uploaded images now — remove them.
    await deleteKycImages([kycKeys.idDocument, kycKeys.selfie]);
    if (isUniqueViolation(err, 'professionals_phone_key_uq')) {
      return res.status(409).json({ ok: false, field: 'phone', error: 'This phone number is already registered. Try signing in instead.' });
    }
    if (isUniqueViolation(err, 'professionals_email_uq')) {
      return res.status(409).json({ ok: false, field: 'email', error: 'This email is already in use. Try signing in instead.' });
    }
    throw err;
  }

  // Resolve coordinates in the BACKGROUND when the place wasn't already cached.
  // Registration never waits on (or fails because of) a third-party geocoder.
  if (!pro.location) {
    geocodePlace(cleanLga, cleanState)
      .then((coords) => coords && setLocationIfMissing(pro.id, coords))
      .catch(() => { /* soft failure: pro stays matchable by State/LGA text */ });
  }

  // Send the verification code. SMS to their phone by default; email only if
  // they asked for it AND gave one (email is optional at signup).
  const wantsEmail = String(otpChannel || '').toLowerCase() === 'email';
  const otpChan = wantsEmail && cleanEmail ? 'email' : 'sms';
  const otp = await requestOtp({
    subjectType: 'pro', subjectId: pro.id,
    channel: otpChan, destination: otpChan === 'email' ? cleanEmail : pro.phone,
  });

  res.status(201).json({
    ok: true,
    status: pro.status,
    idVerified: pro.idVerified,
    verification: { outcome: verification.outcome, confidence: verification.confidence, reasons: verification.reasons },
    pro: publicPro(pro),
    // The client must now collect the code; nothing goes live until it does.
    otpRequired: true,
    // otpId is returned even when delivery failed, so "Resend code" has
    // something to retry against instead of dead-ending the registration.
    otp: {
      otpId: otp.otpId || null, channel: otp.channel || otpChan,
      destinationMasked: otp.destinationMasked || null,
      expiresAt: otp.expiresAt || null,
      resendAvailableInSec: otp.resendAvailableInSec || 0,
      sent: Boolean(otp.ok),
    },
    otpError: otp.ok ? null : otp.error,
    message: otp.ok
      ? `We sent a 6-digit code to ${otp.destinationMasked}. Enter it to activate your account.`
      : 'Account created, but we could not send your verification code. Use “Resend code” to try again.',
  });
}
