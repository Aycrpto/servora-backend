/**
 * KYC review emails.
 *   • support@servora.ng (KYC_REVIEW_EMAIL) when an applicant lands in the
 *     review queue — once per applicant, after they confirm their phone/email.
 *     Deliberately minimal: trade, area, time and queue size. No name, phone,
 *     email or images; those stay behind the admin key.
 *   • the applicant, when their ID is approved or declined (if they gave an
 *     email; there is no SMS channel yet).
 * Sending never blocks or fails the request that triggered it; failures are
 * logged loudly (without content).
 */
import { sendEmail, EMAIL_CONFIGURED } from './email.js';
import { claimReviewNotice } from '../store/kycRetention.js';
import { APP_BASE_URL } from '../config.js';

export const KYC_REVIEW_EMAIL = process.env.KYC_REVIEW_EMAIL || 'support@servora.ng';
const site = () => (APP_BASE_URL || 'https://servora.ng').replace(/\/$/, '');
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';
const lagosTime = (d) => new Date(d).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Tell support that an applicant is waiting for an ID check (first time only). */
export async function notifyReviewQueue(proId) {
  try {
    const n = await claimReviewNotice(proId);
    if (!n) return false;
    const where = [n.lga, n.state].filter(Boolean).join(', ');
    await sendEmail({
      to: KYC_REVIEW_EMAIL,
      subject: `ID to review: ${n.category}, ${where}`,
      text: [
        'A professional is waiting for an ID check on Servora.',
        '',
        `Trade:      ${n.category}`,
        `Area:       ${where}`,
        `Submitted:  ${lagosTime(n.created_at)} (Lagos time)`,
        `In the queue now: ${n.waiting}`,
        '',
        `Review it: ${site()}/admin-kyc.html`,
        '',
        'The ID and selfie can only be viewed on the review page, with the admin key.',
      ].join('\n'),
    });
    return true;
  } catch (err) {
    console.error(`[kyc-notify] review-queue email NOT sent: ${err.message}`);
    return false;
  }
}

/** Tell the applicant the outcome. `reason` is included only on a decline. */
export async function notifyDecision(pro, { approved, reason }) {
  if (!pro?.email) return false;
  if (!EMAIL_CONFIGURED) { console.error('[kyc-notify] decision email NOT sent: email is not configured'); return false; }
  const hi = `Hi ${firstName(pro.name)},`;
  const where = [pro.lga, pro.state === 'FCT Abuja' ? 'Abuja' : pro.state].filter(Boolean).join(', ');
  const mail = approved ? {
    subject: 'Your ID is verified — your Servora profile is live',
    text: [hi, '',
      `We've checked your ID and your profile is now live. Customers looking for ${pro.category.toLowerCase()} in ${where} can find and contact you.`,
      '', `Sign in to see enquiries: ${site()}`, '', '— Servora'].join('\n'),
  } : {
    subject: 'We couldn’t verify your ID',
    text: [hi, '',
      'We weren’t able to verify the ID you sent, so your profile isn’t live.',
      ...(reason ? ['', `Reason: ${reason}`] : []),
      '', 'If you think this is a mistake, write to support@servora.ng.', '', '— Servora'].join('\n'),
  };
  try {
    await sendEmail({ to: pro.email, ...mail });
    return true;
  } catch (err) {
    console.error(`[kyc-notify] decision email NOT sent: ${err.message}`);
    return false;
  }
}
