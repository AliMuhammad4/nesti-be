import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import ProspectContact from '../../models/ProspectContact.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import User from '../../models/User.js';
import { isSuppressed } from './campaignLedger.js';
import { IMPLIED_CONSENT_MS, MARKETING_SOURCES, consentIsCurrent } from './campaignCore.js';

export const PAID_STATUSES = ['active', 'past_due', 'trialing', 'unpaid', 'incomplete'];
export const OPEN_ENROLLMENT = ['active', 'paused'];
export const FREQUENCY_PER_DAY = 2;
const IMPORTED_INQUIRY_MESSAGE = 'Imported from a campaign list.';

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

export async function tokenEmail(data) {
  if (data?.email) return normal(data.email);
  const id = String(data?.enrollment_id || '');
  if (!/^[a-f0-9]{24}$/i.test(id)) return '';
  const row = await EmailCampaignEnrollment.findById(id).select('email').lean().catch(() => null);
  return normal(row?.email);
}

export async function underDailyCap(email, now = new Date()) {
  const address = normal(email);
  if (!address) return false;
  const count = await EmailDelivery.countDocuments({
    recipient: address,
    source: { $in: MARKETING_SOURCES },
    status: { $in: ['queued', 'sending', 'sent'] },
    createdAt: { $gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
  });
  return count < FREQUENCY_PER_DAY;
}

export async function hasPaidPlan(userId) {
  if (!userId) return false;
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: userId, status: { $in: PAID_STATUSES } }),
    ClientSubscription.exists({ user_id: userId, status: { $in: PAID_STATUSES } }),
  ]);
  return Boolean(pro || client);
}

export async function hasCurrentConsent(email, now = Date.now()) {
  const address = normal(email);
  if (!address) return false;
  const prospect = await ProspectContact.findOne({ email: address }).select('consent_basis consent_at').lean();
  if (prospect && consentIsCurrent(prospect, now)) return true;
  const inquiries = await EnterpriseInquiry.find({ email: address, email_opted_out: { $ne: true } }).select('follow_up_consent voice_pipeline.follow_up_consent message createdAt').lean();
  const fromInquiry = inquiries.some((row) => row.follow_up_consent
    || row.voice_pipeline?.follow_up_consent
    || (row.message !== IMPORTED_INQUIRY_MESSAGE && now - new Date(row.createdAt || 0).getTime() <= IMPLIED_CONSENT_MS));
  if (fromInquiry) return true;
  return Boolean(await NewsletterSubscriber.exists({ email: address, unsubscribed_at: null, consent: { $ne: false } }));
}

export async function activeElsewhere(email, campaignKey) {
  const address = normal(email);
  if (!address) return false;
  return Boolean(await EmailCampaignEnrollment.exists({ email: address, campaign_key: { $ne: campaignKey }, status: { $in: OPEN_ENROLLMENT } }));
}

export async function sendBlockReason({ email, userId = null, campaignKey = '', elsewhere = false } = {}, now = Date.now()) {
  const address = normal(email);
  if (!address) return 'invalid';
  if (await isSuppressed(address)) return 'suppressed';
  if (await EnterpriseInquiry.exists({ email: address, email_opted_out: true })) return 'opted_out';
  const account = await User.findOne({ email: address }).select('_id').lean();
  if (await hasPaidPlan(userId) || (account && await hasPaidPlan(account._id))) return 'paid';
  if (!userId && account) return 'signed_up';
  if (!userId && !(await hasCurrentConsent(address, now))) return 'no_consent';
  if (elsewhere && campaignKey && await activeElsewhere(address, campaignKey)) return 'in_other_campaign';
  return '';
}
