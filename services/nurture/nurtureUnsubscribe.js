import crypto from 'crypto';
import mongoose from 'mongoose';
import LeadMatch from '../../models/LeadMatch.js';
import LeadProfile from '../../models/LeadProfile.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import logger from '../../utils/logger.js';
import { publicAppOrigin } from '../email/publicAppOrigin.js';

/**
 * Signed opt-out links for follow-up (nurture) emails. Token = "<leadMatchId>.<hmac>", so it needs no
 * stored row and cannot be guessed for another lead.
 */
export const nurtureSuppressionDeps = { LeadMatch, LeadProfile };

function secret() {
  return String(process.env.NURTURE_UNSUBSCRIBE_SECRET || process.env.JWT_SECRET || '').trim();
}

function signature(leadMatchId, scope = 'nurture-unsubscribe') {
  const key = secret();
  if (!key) return '';
  return crypto.createHmac('sha256', key).update(`${scope}:${leadMatchId}`).digest('base64url').slice(0, 32);
}

export function nurtureUnsubscribeToken(leadMatchId) {
  const id = String(leadMatchId || '').trim();
  const sig = id ? signature(id) : '';
  return sig ? `${id}.${sig}` : '';
}

function verifyScopedToken(token, scope) {
  const [id, sig] = String(token || '').trim().split('.');
  if (!id || !sig || !mongoose.Types.ObjectId.isValid(id)) return null;
  const expected = signature(id, scope);
  if (!expected || expected.length !== sig.length) return null;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig)) ? id : null;
}

export function verifyNurtureUnsubscribeToken(token) {
  return verifyScopedToken(token, 'nurture-unsubscribe');
}

export function salesLeadUnsubscribeToken(inquiryId) {
  const id = String(inquiryId || '').trim();
  const sig = id ? signature(id, 'sales-lead-unsubscribe') : '';
  return sig ? `${id}.${sig}` : '';
}

export function verifySalesLeadUnsubscribeToken(token) {
  return verifyScopedToken(token, 'sales-lead-unsubscribe');
}

function frontendBaseUrl() {
  return publicAppOrigin();
}

function unsubscribeUrlForToken(token) {
  if (!token) return '';
  const base = frontendBaseUrl();
  return base ? `${base}/followups/unsubscribe?token=${encodeURIComponent(token)}` : '';
}

export function nurtureUnsubscribeUrl(leadMatchId) {
  return unsubscribeUrlForToken(nurtureUnsubscribeToken(leadMatchId));
}

export function nurtureProfileUnsubscribeToken(leadProfileId) {
  const id = String(leadProfileId || '').trim();
  const sig = id ? signature(id, 'nurture-profile-unsubscribe') : '';
  return sig ? `${id}.${sig}` : '';
}

export function nurtureProfileUnsubscribeUrl(leadProfileId) {
  return unsubscribeUrlForToken(nurtureProfileUnsubscribeToken(leadProfileId));
}

export function nurtureUnsubscribeTarget({ leadMatchId = null, leadProfileId = null } = {}) {
  if (leadMatchId) return nurtureUnsubscribeUrl(leadMatchId);
  if (leadProfileId) return nurtureProfileUnsubscribeUrl(leadProfileId);
  return '';
}

export function salesLeadUnsubscribeUrl(inquiryId) {
  return unsubscribeUrlForToken(salesLeadUnsubscribeToken(inquiryId));
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sameEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  return value ? new RegExp(`^${escapeRegex(value)}$`, 'i') : null;
}

export async function isNurtureSuppressed({ userId = null, leadMatchId = null, leadProfileId = null, email = '' } = {}, models = nurtureSuppressionDeps) {
  const matches = models.LeadMatch;
  const profiles = models.LeadProfile;
  const matchExists = (filter) => (typeof matches?.exists === 'function' ? matches.exists(filter) : false);
  const profileExists = (filter) => (typeof profiles?.exists === 'function' ? profiles.exists(filter) : false);
  const matchClauses = [];
  const profileClauses = [];
  if (leadMatchId) matchClauses.push({ _id: leadMatchId, nurture_opted_out: true });
  if (leadProfileId) {
    const profileFilter = { _id: leadProfileId, nurture_opted_out: true };
    const matchFilter = { lead_profile_id: leadProfileId, nurture_opted_out: true };
    if (userId) {
      profileFilter['ownership.user_id'] = userId;
      matchFilter.user_id = userId;
    }
    profileClauses.push(profileFilter);
    matchClauses.push(matchFilter);
  }
  const address = sameEmail(email);
  if (!leadMatchId && !leadProfileId && userId && address) {
    matchClauses.push({
      user_id: userId,
      nurture_opted_out: true,
      'compatibility_factors.contact.email': address,
    });
    profileClauses.push({
      'ownership.user_id': userId,
      nurture_opted_out: true,
      $or: [{ 'identity.email': address }, { 'identity.canonical_email': address }],
    });
  }
  const oneOr = (clauses) => (clauses.length === 1 ? clauses[0] : { $or: clauses });
  if (matchClauses.length && await matchExists(oneOr(matchClauses))) return true;
  if (profileClauses.length && await profileExists(oneOr(profileClauses))) return true;
  return false;
}

export async function optOutOfSalesLeadByToken(token) {
  const id = verifySalesLeadUnsubscribeToken(token);
  if (!id) return false;
  const row = await EnterpriseInquiry.findById(id).select('_id email').lean();
  if (!row) return false;
  const email = String(row.email || '').trim().toLowerCase();
  await EnterpriseInquiry.updateMany(
    email ? { $or: [{ _id: row._id }, { email }] } : { _id: row._id },
    { $set: { email_opted_out: true, email_opted_out_at: new Date() } },
  );
  logger.info('sales lead email opt-out', { inquiry_id: String(row._id) });
  if (email) {
    const { suppressEmail } = await import('../campaign/campaignLedger.js');
    await suppressEmail(email, 'unsubscribe', 'inquiry');
  }
  return true;
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Adds the opt-out line to the plain text and HTML of a follow-up email. */
export function withNurtureUnsubscribeFooter({ message = '', htmlMessage = '' } = {}, leadMatchId, unsubscribeUrl = '') {
  const url = unsubscribeUrl || (leadMatchId ? nurtureUnsubscribeUrl(leadMatchId) : '');
  const text = url
    ? `Don't want these follow-up emails? Unsubscribe: ${url}`
    : "Don't want these follow-up emails? Reply to this email to stop them.";
  const html = url
    ? `<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#6b7280;font-family:Arial,sans-serif;">Don't want these follow-up emails? <a href="${escapeAttr(url)}" style="color:#1F6F4A;">Unsubscribe</a>.</p>`
    : `<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#6b7280;font-family:Arial,sans-serif;">Don't want these follow-up emails? Reply to this email to stop them.</p>`;
  const plain = String(message || '').trim();
  const rich = String(htmlMessage || '').trim();
  let nextHtml = rich;
  if (rich) {
    nextHtml = /<\/body>/i.test(rich) ? rich.replace(/<\/body>/i, `${html}</body>`) : `${rich}${html}`;
  }
  return {
    message: plain ? `${plain}\n\n${text}` : text,
    htmlMessage: nextHtml,
    unsubscribeUrl: url,
  };
}

export function leadOptedOutOfNurture(leadMatch) {
  return Boolean(leadMatch?.nurture_opted_out);
}

/** Marks the lead (and the same client's other matches with this professional) as opted out. */
export async function optOutOfNurtureByToken(token) {
  const id = verifyNurtureUnsubscribeToken(token);
  if (!id) return false;
  const lead = await LeadMatch.findById(id).select('_id user_id lead_profile_id').lean();
  if (!lead) return false;
  const filter = lead.lead_profile_id
    ? { user_id: lead.user_id, lead_profile_id: lead.lead_profile_id }
    : { _id: lead._id };
  const optedOutAt = new Date();
  await LeadMatch.updateMany(filter, { $set: { nurture_opted_out: true, nurture_opted_out_at: optedOutAt } });
  if (lead.lead_profile_id) {
    await nurtureSuppressionDeps.LeadProfile.updateOne(
      { _id: lead.lead_profile_id, 'ownership.user_id': lead.user_id },
      { $set: { nurture_opted_out: true, nurture_opted_out_at: optedOutAt } },
    );
  }
  logger.info('nurture follow-up opt-out', { lead_match_id: String(lead._id) });
  const profile = lead.lead_profile_id
    ? await nurtureSuppressionDeps.LeadProfile.findById(lead.lead_profile_id).select('identity.email identity.canonical_email').lean()
    : null;
  const address = profile?.identity?.canonical_email || profile?.identity?.email;
  if (address) {
    const { suppressEmail } = await import('../campaign/campaignLedger.js');
    await suppressEmail(address, 'unsubscribe', 'nurture');
  }
  return true;
}

export async function optOutOfNurtureProfileByToken(token) {
  const id = verifyScopedToken(token, 'nurture-profile-unsubscribe');
  if (!id) return false;
  const profile = await nurtureSuppressionDeps.LeadProfile.findById(id).select('_id ownership.user_id').lean();
  if (!profile) return false;
  const optedOutAt = new Date();
  await nurtureSuppressionDeps.LeadProfile.updateOne(
    { _id: profile._id },
    { $set: { nurture_opted_out: true, nurture_opted_out_at: optedOutAt } },
  );
  if (profile.ownership?.user_id) {
    await nurtureSuppressionDeps.LeadMatch.updateMany(
      { user_id: profile.ownership.user_id, lead_profile_id: profile._id },
      { $set: { nurture_opted_out: true, nurture_opted_out_at: optedOutAt } },
    );
  }
  logger.info('nurture client opt-out', { lead_profile_id: String(profile._id) });
  const full = await nurtureSuppressionDeps.LeadProfile.findById(profile._id).select('identity.email identity.canonical_email').lean();
  const address = full?.identity?.canonical_email || full?.identity?.email;
  if (address) {
    const { suppressEmail } = await import('../campaign/campaignLedger.js');
    await suppressEmail(address, 'unsubscribe', 'nurture');
  }
  return true;
}
