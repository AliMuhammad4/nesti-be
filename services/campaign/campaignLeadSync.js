import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import User from '../../models/User.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import { resolveCampaign } from './campaignCatalog.js';
import { isSuppressed } from './campaignLedger.js';
import { pickSalesPhone } from '../proChat/voicePhone.js';
import { bumpSalesPipelineVersion } from '../admin/salesPipelineVersion.js';

const ROLE_KEYS = new Set(['realtors', 'mortgage_brokers', 'lawyers', 'clients']);
// A free trial is not paid, so free-trial members who click still become leads.
const PAID = ['trialing', 'active', 'past_due'];

function text(value) {
  return String(value || '').trim();
}

function normEmail(value) {
  return text(value).toLowerCase();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function emailFilter(address) {
  return { email: new RegExp(`^\\s*${escapeRegex(address)}\\s*$`, 'i') };
}

async function isPaid(userId) {
  if (!userId) return false;
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: userId, status: { $in: PAID } }),
    ClientSubscription.exists({ user_id: userId, status: { $in: PAID } }),
  ]);
  return Boolean(pro || client);
}

export function isRoleCampaignKey(key) {
  const value = text(key);
  if (ROLE_KEYS.has(value)) return true;
  return false;
}

export async function ensureCampaignLead({ email, campaignId = '', stepId = '', variant = '', kind = 'clicked' } = {}) {
  const address = normEmail(email);
  if (!address || EnterpriseInquiry.db?.readyState !== 1) return null;
  const campaign = campaignId ? await resolveCampaign(campaignId) : null;
  const roleKey = campaign?.base_key || campaign?.key || campaignId;
  if (campaignId && !ROLE_KEYS.has(roleKey)) return null;

  const [user, prospect, enrollment, existing] = await Promise.all([
    User.findOne({ email: address }).select('_id email first_name last_name phone role').lean(),
    ProspectContact.findOne({ email: address }).select('first_name last_name phone role region').lean(),
    EmailCampaignEnrollment.findOne({ email: address, ...(campaignId ? { campaign_key: campaignId } : {}) }).sort({ updatedAt: -1 }).lean(),
    EnterpriseInquiry.findOne(emailFilter(address)).sort({ updatedAt: -1 }),
  ]);

  if (user?.role === 'admin') return null;
  if (await isPaid(user?._id)) return null;
  if (await isSuppressed(address)) return null;
  if (existing?.email_opted_out) return null;
  if (await EnterpriseInquiry.exists({ ...emailFilter(address), email_opted_out: true })) return null;

  const profile = user?._id
    ? await ProfessionalProfile.findOne({ user_id: user._id }).select('phone').lean()
    : null;
  const fullName = [user?.first_name, user?.last_name].filter(Boolean).join(' ')
    || [prospect?.first_name, prospect?.last_name].filter(Boolean).join(' ')
    || enrollment?.first_name
    || '';
  const phone = pickSalesPhone({
    inquiryPhone: existing?.phone || prospect?.phone || '',
    profilePhone: profile?.phone || '',
    userPhone: user?.phone || '',
  });
  const role = prospect?.role || enrollment?.role || campaign?.role || user?.role || '';

  if (existing) {
    const patch = {};
    if (!existing.full_name && fullName) patch.full_name = fullName;
    if (!existing.phone && phone) patch.phone = phone;
    if (!existing.interest_role && role) patch.interest_role = role;
    if (campaignId && !existing.campaign_id) patch.campaign_id = campaignId;
    if (existing.source === 'contact') patch.source = 'campaign';
    if (Object.keys(patch).length) await EnterpriseInquiry.updateOne({ _id: existing._id }, { $set: patch });
    if (enrollment?._id && !enrollment.inquiry_id) {
      await EmailCampaignEnrollment.updateOne({ _id: enrollment._id }, { $set: { inquiry_id: existing._id } });
    }
    await bumpSalesPipelineVersion();
    return existing;
  }

  const created = await EnterpriseInquiry.create({
    email: address,
    full_name: fullName,
    phone,
    preferred_contact: phone ? 'either' : 'email',
    interest_role: role,
    company_name: fullName || 'Campaign contact',
    message: kind === 'manual' ? 'Moved from a campaign contact.' : 'Engaged with a campaign email.',
    source: 'campaign',
    inquiry_topic: 'inquiry',
    status: 'pending',
    pipeline_stage: 'new',
    campaign_id: campaignId || enrollment?.campaign_key || '',
    campaign_step: stepId || '',
    campaign_variant: variant || enrollment?.variant || '',
    campaign_sales_ready: false,
    user_id: user?._id || null,
  });
  if (enrollment?._id) {
    await EmailCampaignEnrollment.updateOne({ _id: enrollment._id }, { $set: { inquiry_id: created._id } });
  }
  await bumpSalesPipelineVersion();
  return created;
}
