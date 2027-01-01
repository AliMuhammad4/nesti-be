import crypto from 'crypto';
import mongoose from 'mongoose';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import ProspectContact from '../../models/ProspectContact.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import User from '../../models/User.js';
import { fail, ok } from './adminCommon.js';
import { recordAdminAudit } from './adminAuditService.js';
import { resolveCampaign } from '../campaign/campaignCatalog.js';
import { canonicalCampaignRole } from '../campaign/campaignEligibility.js';
import { normalizeImportRow } from '../campaign/prospectImport.js';
import { isSuppressed } from '../campaign/campaignLedger.js';
import { activeElsewhere, roleMismatch, sendBlockReason } from '../campaign/campaignEligibility.js';
import { greetingName } from '../campaign/contactName.js';
import { clearCampaignStatsCache } from '../campaign/campaignStats.js';
import { bumpSalesPipelineVersion } from './salesPipelineVersion.js';

const DESK_SOURCES = ['landing_chat', 'direct_inquiry', 'campaign'];
const ROLE_CAMPAIGN_KEY = { agent: 'realtors', mortgage_broker: 'mortgage_brokers', lawyer: 'lawyers', client: 'clients' };

function text(value) {
  return String(value || '').trim();
}

export function campaignKeyForRole(role) {
  const raw = text(role).toLowerCase();
  if (ROLE_CAMPAIGN_KEY[raw]) return ROLE_CAMPAIGN_KEY[raw];
  if (/broker|mortgage/.test(raw)) return 'mortgage_brokers';
  if (/lawyer/.test(raw)) return 'lawyers';
  if (/agent|realtor/.test(raw)) return 'realtors';
  if (/client|buyer|seller|investor/.test(raw)) return 'clients';
  return '';
}

export async function addSalesLeadToCampaignService(id, body = {}, actorUser = null) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Lead id is invalid.');
  const lead = await EnterpriseInquiry.findById(id).lean();
  if (!lead || !(DESK_SOURCES.includes(lead.source || '') || (lead.source === 'contact' && text(lead.campaign_id)))) return fail(404, 'Admin lead not found.');
  const email = text(lead.email).toLowerCase();
  if (!email) return fail(400, 'This lead has no email address.');
  if (lead.close_outcome === 'won') return fail(409, 'This lead has already joined, so campaign emails stay stopped.');
  const key = campaignKeyForRole(lead.interest_role);
  if (!key) return fail(400, 'Choose the lead’s role first, so the right campaign can be picked.');
  const campaign = await resolveCampaign(key);
  if (!campaign) return fail(404, 'That campaign was not found.');

  const [firstName, ...restName] = text(lead.full_name).split(/\s+/).filter(Boolean);
  const parsed = normalizeImportRow({
    email,
    first_name: firstName || '',
    last_name: restName.join(' '),
    phone: text(lead.phone),
    region: text(lead.city),
    role: campaign.role,
    consent_basis: text(body.consent_basis),
    consent_at: text(body.consent_at),
  });
  if (!parsed.ok) {
    const message = parsed.reason === 'email' ? 'This lead’s email address is not valid.' : 'Choose a consent basis and a consent date that is still valid. Implied consent counts for 183 days.';
    return fail(400, message);
  }
  if (await isSuppressed(email) || lead.email_opted_out) {
    return fail(409, 'This person unsubscribed, bounced or reported spam, so they can’t be added.');
  }

  const [enrolled, knownProspect] = await Promise.all([
    EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email }).select('status').lean(),
    ProspectContact.findOne({ email }).select('role consent_basis consent_at').lean(),
  ]);
  const patch = {};
  if (!knownProspect) {
    patch.role = parsed.role;
    patch.consent_basis = parsed.basis;
    patch.consent_at = parsed.consentAt;
    patch.source = 'sales_lead';
  } else {
    if (!knownProspect.consent_basis) patch.consent_basis = parsed.basis;
    if (!knownProspect.consent_at) patch.consent_at = parsed.consentAt;
  }
  if (parsed.first_name) patch.first_name = parsed.first_name;
  if (parsed.last_name) patch.last_name = parsed.last_name;
  if (parsed.phone) patch.phone = parsed.phone;
  if (parsed.region) patch.region = parsed.region;
  if (Object.keys(patch).length) await ProspectContact.updateOne({ email }, { $set: patch }, { upsert: true });

  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  const otherCampaign = !enrolled && await activeElsewhere(email, campaign.key);
  const account = await User.findOne({ email }).select('_id role').lean();
  const wrongRole = Boolean(account?.role && roleMismatch(account.role, campaign.role));
  const accountBlock = wrongRole
    ? 'wrong_role'
    : account
      ? await sendBlockReason({ email, userId: account._id, campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: true })
      : '';
  let joined = false;
  if (!enrolled && !otherCampaign && !accountBlock && release?.status === 'live' && !release.ended) {
    try {
      await EmailCampaignEnrollment.create({
        campaign_key: campaign.key,
        email,
        user_id: account?._id || null,
        inquiry_id: lead._id,
        role: campaign.role,
        first_name: greetingName(parsed.first_name) === 'there' ? '' : greetingName(parsed.first_name),
        region: parsed.region,
        variant: crypto.createHash('sha256').update(email).digest()[0] % 2 === 0 ? 'a' : 'b',
        step_index: 0,
        status: release.paused ? 'paused' : 'active',
        journey: 'acquisition',
        next_send_at: new Date(),
      });
      joined = true;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  await EnterpriseInquiry.updateOne(
    { _id: lead._id },
    { $set: { campaign_id: lead.campaign_id || campaign.key } },
  );
  await recordAdminAudit({
    actorUserId: actorUser?._id || actorUser?.id || null,
    action: 'sales.lead.add_to_campaign',
    targetType: 'sales_lead',
    targetId: String(lead._id),
    meta: { campaign_key: campaign.key, consent_basis: parsed.basis, enrolled: joined },
  });
  clearCampaignStatsCache();
  await bumpSalesPipelineVersion();
  await import('./adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  await import('../../controllers/adminCampaign/studioReads.js').then((mod) => mod.clearStudioReads()).catch(() => {});
  const reason = joined
    ? ''
    : enrolled
      ? 'They were already in this campaign.'
      : otherCampaign
        ? 'They are active in another campaign, so they were not enrolled here.'
        : accountBlock
          ? 'Their account is not eligible for campaign emails right now.'
          : 'The campaign is not live, so they will be enrolled when it launches.';
  return ok({ campaign_key: campaign.key, enrolled: joined, already_enrolled: Boolean(enrolled), reason });
}

const AUTO_ENROLL_CAMPAIGN_KEY = { agent: 'realtors', mortgage_broker: 'mortgage_brokers', lawyer: 'lawyers', client: 'clients' };

export function autoEnrollCampaignKey(role) {
  if (text(role).toLowerCase() === 'investor') return 'clients';
  return AUTO_ENROLL_CAMPAIGN_KEY[canonicalCampaignRole(role)] || '';
}

export async function evaluateAutoEnrollLead(lead) {
  const key = autoEnrollCampaignKey(lead?.interest_role);
  if (!key) return { eligible: false, reason: 'unknown_role', campaign_key: '' };
  const email = text(lead.email).toLowerCase();
  if (!email) return { eligible: false, reason: 'no_email', campaign_key: key };
  if (lead.close_outcome === 'won') return { eligible: false, reason: 'joined', campaign_key: key };
  const campaign = await resolveCampaign(key);
  if (!campaign) return { eligible: false, reason: 'campaign_missing', campaign_key: key };
  const parsed = normalizeImportRow({ email, role: campaign.role, consent_basis: 'implied', consent_at: new Date().toISOString() });
  if (!parsed.ok) return { eligible: false, reason: parsed.reason === 'email' ? 'invalid_email' : parsed.reason, campaign_key: key };
  if (await isSuppressed(email) || lead.email_opted_out) return { eligible: false, reason: 'suppressed_or_opted_out', campaign_key: key };
  const enrolled = await EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email }).select('status').lean();
  if (enrolled) return { eligible: false, reason: 'already_enrolled', campaign_key: key };
  if (await activeElsewhere(email, campaign.key)) return { eligible: false, reason: 'active_elsewhere', campaign_key: key };
  const account = await User.findOne({ email }).select('_id role').lean();
  if (account?.role && roleMismatch(account.role, campaign.role)) return { eligible: false, reason: 'wrong_role', campaign_key: key };
  if (account) {
    const block = await sendBlockReason({ email, userId: account._id, campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: true });
    if (block) return { eligible: false, reason: block, campaign_key: key };
  }
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  if (release?.status !== 'live' || release.ended) return { eligible: false, reason: 'campaign_not_live', campaign_key: key };
  return { eligible: true, reason: '', campaign_key: key };
}

export async function autoEnrollNewLeadInRoleCampaign(leadId) {
  const lead = await EnterpriseInquiry.findById(leadId).lean();
  if (!lead) return { enrolled: false, reason: 'missing_lead' };
  const check = await evaluateAutoEnrollLead(lead);
  if (!check.eligible) return { enrolled: false, ...check };
  const result = await addSalesLeadToCampaignService(lead._id, { consent_basis: 'implied', consent_at: new Date().toISOString() }, null);
  return { enrolled: Boolean(result?.body?.enrolled), reason: result?.body?.reason || '', campaign_key: check.campaign_key };
}

export function queueAutoEnrollNewLead(lead) {
  if (!lead?._id) return;
  void autoEnrollNewLeadInRoleCampaign(lead._id).catch(() => {});
}

export async function backfillUnenrolledDeskLeads({ dryRun = true } = {}) {
  const leads = await EnterpriseInquiry.find({ source: { $in: ['landing_chat', 'direct_inquiry'] } }).sort({ createdAt: -1 }).lean();
  const seen = new Set();
  const results = [];
  for (const lead of leads) {
    const email = text(lead.email).toLowerCase();
    if (email && seen.has(email)) continue;
    if (email) seen.add(email);
    const anyEnrollment = email ? await EmailCampaignEnrollment.exists({ email }) : null;
    if (anyEnrollment) continue;
    const check = await evaluateAutoEnrollLead(lead);
    let enrolled = false;
    if (!dryRun && check.eligible) {
      const result = await autoEnrollNewLeadInRoleCampaign(lead._id);
      enrolled = Boolean(result.enrolled);
    }
    results.push({ id: String(lead._id), email, source: lead.source, role: text(lead.interest_role), campaign_key: check.campaign_key, eligible: check.eligible, reason: check.reason, enrolled });
  }
  return { dryRun, checked: results.length, results };
}
