import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import ProspectContact from '../../models/ProspectContact.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import User from '../../models/User.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import CampaignFrequencyConfig from '../../models/CampaignFrequencyConfig.js';
import { isSuppressed } from './campaignLedger.js';
import { IMPLIED_CONSENT_MS, MARKETING_SOURCES, consentIsCurrent } from './campaignCore.js';

export const PAID_STATUSES = ['active', 'past_due', 'trialing', 'unpaid', 'incomplete'];
export const ACQUISITION_PAID_STATUSES = [...PAID_STATUSES, 'free_trial'];

export function canonicalCampaignRole(role) {
  const raw = String(role || '').trim().toLowerCase();
  if (raw === 'agent' || raw === 'realtor') return 'agent';
  if (raw === 'mortgage_broker' || raw === 'broker') return 'mortgage_broker';
  if (raw === 'lawyer') return 'lawyer';
  if (raw === 'client') return 'client';
  return '';
}

export function roleMismatch(userRole, campaignRole) {
  const u = canonicalCampaignRole(userRole);
  const c = canonicalCampaignRole(campaignRole);
  return Boolean(u && c && u !== c);
}
export const OPEN_ENROLLMENT = ['active', 'paused'];
export const FREQUENCY_PER_DAY = 2;
export const FREQUENCY_PER_WEEK = 3;
const IMPORTED_INQUIRY_MESSAGE = 'Imported from a campaign list.';
const DAY_MS = 24 * 60 * 60 * 1000;

let cachedConfig = null;
let cachedAt = 0;

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

export async function loadFrequencyConfig(force = false) {
  const now = Date.now();
  if (!force && cachedConfig && now - cachedAt < 60 * 1000) return cachedConfig;
  const doc = await CampaignFrequencyConfig.findOne({ key: 'default' }).lean().catch(() => null);
  cachedConfig = {
    key: 'default',
    daily_cap: Number(doc?.daily_cap ?? FREQUENCY_PER_DAY),
    weekly_cap: Number(doc?.weekly_cap ?? FREQUENCY_PER_WEEK),
    overlap_exclusion_enabled: doc?.overlap_exclusion_enabled !== false,
    onboarding_exclusion_days: Number(doc?.onboarding_exclusion_days ?? 35),
    trial_exclusion_days: Number(doc?.trial_exclusion_days ?? 3),
    updated_by: doc?.updated_by || '',
    updatedAt: doc?.updatedAt || null,
  };
  cachedAt = now;
  return cachedConfig;
}

export async function saveFrequencyConfig(patch = {}, updatedBy = '') {
  const current = await loadFrequencyConfig(true);
  const daily = patch.daily_cap === undefined ? current.daily_cap : Math.max(1, Math.min(20, parseInt(patch.daily_cap, 10) || FREQUENCY_PER_DAY));
  const weekly = patch.weekly_cap === undefined ? current.weekly_cap : Math.max(daily, Math.min(50, parseInt(patch.weekly_cap, 10) || FREQUENCY_PER_WEEK));
  const onboardingDays = patch.onboarding_exclusion_days === undefined ? current.onboarding_exclusion_days : Math.max(0, Math.min(90, parseInt(patch.onboarding_exclusion_days, 10) || 0));
  const trialDays = patch.trial_exclusion_days === undefined ? current.trial_exclusion_days : Math.max(0, Math.min(60, parseInt(patch.trial_exclusion_days, 10) || 0));
  const next = {
    daily_cap: daily,
    weekly_cap: weekly,
    overlap_exclusion_enabled: patch.overlap_exclusion_enabled === undefined ? current.overlap_exclusion_enabled : Boolean(patch.overlap_exclusion_enabled),
    onboarding_exclusion_days: onboardingDays,
    trial_exclusion_days: trialDays,
    updated_by: String(updatedBy || ''),
  };
  const saved = await CampaignFrequencyConfig.findOneAndUpdate(
    { key: 'default' },
    { $set: next },
    { upsert: true, new: true },
  ).lean();
  cachedConfig = null;
  cachedAt = 0;
  return saved;
}

export async function tokenEmail(data) {
  if (data?.email) return normal(data.email);
  const id = String(data?.enrollment_id || '');
  if (!/^[a-f0-9]{24}$/i.test(id)) return '';
  const row = await EmailCampaignEnrollment.findById(id).select('email').lean().catch(() => null);
  return normal(row?.email);
}

export function withinFrequencyCap(dailyCount, weeklyCount, dailyCap = FREQUENCY_PER_DAY, weeklyCap = FREQUENCY_PER_WEEK) {
  return Number(dailyCount) < Number(dailyCap) && Number(weeklyCount) < Number(weeklyCap);
}

export async function marketingCounts(email, now = new Date(), excludeId = null) {
  const address = normal(email);
  if (!address) return { dailyCount: 0, weeklyCount: 0 };
  if (EmailDelivery.db?.readyState !== 1) return { dailyCount: 0, weeklyCount: 0 };
  const exclude = excludeId && /^[a-f0-9]{24}$/i.test(String(excludeId)) ? { _id: { $ne: excludeId } } : {};
  const [dailyCount, weeklyCount] = await Promise.all([
    EmailDelivery.countDocuments({
      recipient: address,
      source: { $in: MARKETING_SOURCES },
      status: { $in: ['sending', 'sent'] },
      createdAt: { $gte: new Date(now.getTime() - DAY_MS) },
      ...exclude,
    }),
    EmailDelivery.countDocuments({
      recipient: address,
      source: { $in: MARKETING_SOURCES },
      status: { $in: ['sending', 'sent'] },
      createdAt: { $gte: new Date(now.getTime() - 7 * DAY_MS) },
      ...exclude,
    }),
  ]);
  return { dailyCount, weeklyCount };
}

export async function underDailyCap(email, now = new Date(), excludeId = null) {
  const address = normal(email);
  if (!address) return false;
  const cfg = await loadFrequencyConfig();
  const { dailyCount, weeklyCount } = await marketingCounts(address, now, excludeId);
  return withinFrequencyCap(dailyCount, weeklyCount, cfg.daily_cap, cfg.weekly_cap);
}

export async function openRoleEnrollment(email) {
  const address = normal(email);
  if (!address || EmailCampaignEnrollment.db?.readyState !== 1) return null;
  return EmailCampaignEnrollment.findOne({ email: address, status: 'active' }).select('campaign_key status').lean();
}

export const underFrequencyCap = underDailyCap;

export async function inOnboardingOrTrialOverlap(email, userId = null, now = new Date()) {
  const cfg = await loadFrequencyConfig();
  if (!cfg.overlap_exclusion_enabled) return false;
  const address = normal(email);
  if (address && await EmailCampaignEnrollment.exists({ email: address, status: 'active' })) return true;
  if (!userId) return false;
  const user = await User.findById(userId).select('createdAt client_trial_started_at').lean();
  if (!user) return false;
  const nowMs = now.getTime();
  if (cfg.onboarding_exclusion_days > 0 && user.createdAt && nowMs - new Date(user.createdAt).getTime() <= cfg.onboarding_exclusion_days * DAY_MS) return true;
  if (cfg.trial_exclusion_days > 0 && user.client_trial_started_at && nowMs - new Date(user.client_trial_started_at).getTime() <= cfg.trial_exclusion_days * DAY_MS) return true;
  if (cfg.trial_exclusion_days > 0) {
    const proSub = await Subscription.findOne({ user_id: userId }).select('status trial_start trial_end').lean();
    if (trialStillOpen(proSub, now)) return true;
    if (proSub?.trial_start && nowMs - new Date(proSub.trial_start).getTime() <= cfg.trial_exclusion_days * DAY_MS) return true;
  }
  return false;
}

export async function hasPaidPlan(userId, statuses = PAID_STATUSES) {
  if (!userId) return false;
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: userId, status: { $in: statuses } }),
    ClientSubscription.exists({ user_id: userId, status: { $in: statuses } }),
  ]);
  return Boolean(pro || client);
}

export async function hasCurrentConsent(email, now = Date.now()) {
  const address = normal(email);
  if (!address) return false;
  const prospect = await ProspectContact.findOne({ email: address }).select('consent_basis consent_at').lean();
  if (prospect && consentIsCurrent(prospect, now)) return true;
  const inquiries = await EnterpriseInquiry.find({ email: address, email_opted_out: { $ne: true } }).select('follow_up_consent voice_pipeline.follow_up_consent message createdAt source').lean();
  const fromInquiry = inquiries.some((row) => row.follow_up_consent
    || row.voice_pipeline?.follow_up_consent
    || (row.source !== 'campaign' && row.message !== IMPORTED_INQUIRY_MESSAGE && row.message !== 'Engaged with a campaign email.' && now - new Date(row.createdAt || 0).getTime() <= IMPLIED_CONSENT_MS));
  if (fromInquiry) return true;
  return Boolean(await NewsletterSubscriber.exists({ email: address, unsubscribed_at: null, consent: { $ne: false } }));
}

export async function activeElsewhere(email, campaignKey) {
  const address = normal(email);
  if (!address) return false;
  return Boolean(await EmailCampaignEnrollment.exists({ email: address, campaign_key: { $ne: campaignKey }, status: { $in: OPEN_ENROLLMENT } }));
}

export function roleAccountBlock({ hasAccount = false, paid = false, allowUnpaidAccount = false, userId = null } = {}) {
  if (paid) return 'paid';
  if (hasAccount && !(allowUnpaidAccount && userId)) return 'signed_up';
  return '';
}

export function trialStillOpen(subscription, now = new Date()) {
  if (!subscription || subscription.status !== 'free_trial' || !subscription.trial_end) return false;
  return new Date(subscription.trial_end).getTime() > new Date(now).getTime();
}

export async function sendBlockReasons(rows, { campaignKey = '', elsewhere = false, allowUnpaidAccount = false } = {}, now = Date.now()) {
  const reasons = new Map();
  const addresses = [...new Set((rows || []).map((row) => normal(row.email)).filter(Boolean))];
  if (!addresses.length) return reasons;
  const userIds = [...new Set((rows || []).map((row) => row.userId).filter(Boolean).map(String))];
  const [suppressed, optedOut, accounts, prospects, inquiries, subscribers, elsewhereRows, paidPro, paidClient] = await Promise.all([
    EmailSuppression.find({ email: { $in: addresses } }).select('email').lean(),
    EnterpriseInquiry.find({ email: { $in: addresses }, email_opted_out: true }).select('email').lean(),
    User.find({ email: { $in: addresses } }).select('_id email').lean(),
    ProspectContact.find({ email: { $in: addresses } }).select('email consent_basis consent_at').lean(),
    EnterpriseInquiry.find({ email: { $in: addresses }, email_opted_out: { $ne: true } }).select('email follow_up_consent voice_pipeline.follow_up_consent message createdAt source').lean(),
    NewsletterSubscriber.find({ email: { $in: addresses }, unsubscribed_at: null, consent: { $ne: false } }).select('email').lean(),
    elsewhere && campaignKey
      ? EmailCampaignEnrollment.find({ email: { $in: addresses }, campaign_key: { $ne: campaignKey }, status: { $in: OPEN_ENROLLMENT } }).select('email').lean()
      : [],
    Subscription.find({ user_id: { $in: userIds }, status: { $in: ACQUISITION_PAID_STATUSES } }).select('user_id').lean(),
    ClientSubscription.find({ user_id: { $in: userIds }, status: { $in: ACQUISITION_PAID_STATUSES } }).select('user_id').lean(),
  ]);
  const suppressedSet = new Set(suppressed.map((row) => normal(row.email)));
  const optedSet = new Set(optedOut.map((row) => normal(row.email)));
  const accountByEmail = new Map(accounts.map((row) => [normal(row.email), row]));
  const accountIds = accounts.map((row) => row._id);
  const [paidProAccounts, paidClientAccounts] = accountIds.length
    ? await Promise.all([
      Subscription.find({ user_id: { $in: accountIds }, status: { $in: ACQUISITION_PAID_STATUSES } }).select('user_id').lean(),
      ClientSubscription.find({ user_id: { $in: accountIds }, status: { $in: ACQUISITION_PAID_STATUSES } }).select('user_id').lean(),
    ])
    : [[], []];
  const paidIds = new Set([...paidPro, ...paidClient, ...paidProAccounts, ...paidClientAccounts].map((row) => String(row.user_id)));
  const prospectBy = new Map(prospects.map((row) => [normal(row.email), row]));
  const inquiriesBy = new Map();
  for (const row of inquiries) {
    const email = normal(row.email);
    if (!inquiriesBy.has(email)) inquiriesBy.set(email, []);
    inquiriesBy.get(email).push(row);
  }
  const subscriberSet = new Set(subscribers.map((row) => normal(row.email)));
  const elsewhereSet = new Set(elsewhereRows.map((row) => normal(row.email)));
  for (const row of rows || []) {
    const address = normal(row.email);
    if (!address) {
      reasons.set(address, 'invalid');
      continue;
    }
    if (suppressedSet.has(address)) reasons.set(address, 'suppressed');
    else if (optedSet.has(address)) reasons.set(address, 'opted_out');
    else {
      const account = accountByEmail.get(address);
      const paid = (row.userId && paidIds.has(String(row.userId))) || (account && paidIds.has(String(account._id)));
      const accountBlock = roleAccountBlock({ hasAccount: Boolean(account), paid, allowUnpaidAccount, userId: row.userId });
      if (accountBlock) reasons.set(address, accountBlock);
      else {
        const prospect = prospectBy.get(address);
        const consented = (prospect && consentIsCurrent(prospect, now))
          || (inquiriesBy.get(address) || []).some((inquiry) => inquiry.follow_up_consent
            || inquiry.voice_pipeline?.follow_up_consent
            || (inquiry.source !== 'campaign' && inquiry.message !== IMPORTED_INQUIRY_MESSAGE && inquiry.message !== 'Engaged with a campaign email.' && now - new Date(inquiry.createdAt || 0).getTime() <= IMPLIED_CONSENT_MS))
          || subscriberSet.has(address);
        if (!consented && !(allowUnpaidAccount && row.userId && account)) reasons.set(address, 'no_consent');
        else if (elsewhere && campaignKey && elsewhereSet.has(address)) reasons.set(address, 'in_other_campaign');
        else reasons.set(address, '');
      }
    }
  }
  return reasons;
}

export async function sendBlockReason({ email, userId = null, campaignKey = '', elsewhere = false, allowUnpaidAccount = false } = {}, now = Date.now()) {
  const address = normal(email);
  if (!address) return 'invalid';
  if (await isSuppressed(address)) return 'suppressed';
  if (await EnterpriseInquiry.exists({ email: address, email_opted_out: true })) return 'opted_out';
  const account = await User.findOne({ email: address }).select('_id').lean();
  const accountBlock = roleAccountBlock({
    hasAccount: Boolean(account),
    paid: await hasPaidPlan(userId, ACQUISITION_PAID_STATUSES) || (account && await hasPaidPlan(account._id, ACQUISITION_PAID_STATUSES)),
    allowUnpaidAccount,
    userId,
  });
  if (accountBlock) return accountBlock;
  if (!(allowUnpaidAccount && userId && account) && !(await hasCurrentConsent(address, now))) return 'no_consent';
  if (elsewhere && campaignKey && await activeElsewhere(address, campaignKey)) return 'in_other_campaign';
  return '';
}
