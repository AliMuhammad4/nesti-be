import crypto from 'crypto';
import mongoose from 'mongoose';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import LeadMatch from '../../models/LeadMatch.js';
import ConnectionRequest from '../../models/ConnectionRequest.js';
import ClientProfile from '../../models/ClientProfile.js';
import ChatConversation from '../../models/ChatConversation.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import WorkspaceAppointment from '../../models/WorkspaceAppointment.js';
import Referral from '../../models/Referral.js';
import ProfessionalChatThread from '../../models/ProfessionalChatThread.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import PendingSignup from '../../models/PendingSignup.js';
import { enqueueEmail, holdQueuedCampaignEmail } from '../email/emailDeliveryService.js';
import { campaignHoldReason } from './campaignSendStatus.js';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';
import { isSuppressed, recordCampaignEvent } from './campaignLedger.js';
import { consentIsCurrent, postalFooter, clickUrl, ctaButton, secondaryLink, unsubscribeUrlFor, preferencesUrlFor, readCampaignToken } from './campaignCore.js';
import { preferenceAllows } from './emailPreferences.js';
import ProfileViewEvent from '../../models/ProfileViewEvent.js';
import { renderBrandedContentEmail } from './campaignMail.js';
import { isUserSuspendedOrBlocked } from './renewal/renewalAccountGuard.js';
import { ROLE_BENEFITS, lifecycleCustomPath, lifecycleStepDays, lifecycleTemplateFor, renderLifecycleBrandedEmail } from './lifecycleTemplates.js';
import { greetingName } from './contactName.js';
import { CAMPAIGNS, importedBatches, resolveCampaign } from './campaignCatalog.js';
import { memberPath, signupPath, activeAnnualPercent } from './campaignMail.js';
import { MATCHING_ALLOWANCES } from '../billing/entitlements.js';
import { BILLING_PLANS } from '../billing/plans.js';
import { CLIENT_PLANS } from '../client/plans.js';
import { evaluateProfessionalProfileSetup } from '../../utils/professionalProfileSetup.js';
import { getClientProfileCompleteness } from '../matching/clientProfileMapper.js';
import { CREDENTIAL_STATUS } from '../../constants/credentialDocuments.js';
import { recoveryCopy } from './campaignSchedule.js';
import { sendBlockReason, sendBlockReasons, hasPaidPlan } from './campaignEligibility.js';
import { runBehavioralTriggers } from './behavioralTriggers.js';
import { lifecycleSendAllowed, lifecycleStepDisabled } from './lifecycleAdmin/lifecycleControl.js';
import logger from '../../utils/logger.js';

const PAID = ['active', 'past_due', 'trialing', 'unpaid', 'incomplete'];
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function variantFor(email) {
  const byte = crypto.createHash('sha256').update(String(email)).digest()[0];
  return byte % 2 === 0 ? 'a' : 'b';
}

function inquiryRole(row) {
  const raw = String(row.interest_role || row.voice_pipeline?.role || '').toLowerCase();
  if (raw.includes('broker')) return 'mortgage_broker';
  if (raw.includes('lawyer') || raw.includes('legal')) return 'lawyer';
  if (raw.includes('client') || raw.includes('investor') || raw.includes('buyer')) return 'client';
  if (raw.includes('agent') || raw.includes('realtor')) return 'agent';
  return '';
}

function campaignForRole(role) {
  return CAMPAIGNS.find((row) => row.role === role) || null;
}

function escapeText(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function safeName(value) {
  return escapeText(greetingName(value));
}

async function liveCampaigns() {
  const rows = await CampaignRelease.find({ status: 'live', ended: { $ne: true } }).select('key paused').lean();
  return new Map(rows.map((row) => [row.key, row]));
}

async function enrollOne({ email, role, firstName, userId, region, inquiryId }, live, imported = []) {
  const address = String(email || '').trim().toLowerCase();
  const campaign = campaignForRole(role);
  if (!address || !campaign) return false;
  const release = live.get(campaign.key);
  if (!release) return false;
  const named = greetingName(firstName);
  const storedName = named === 'there' ? '' : named;
  const existing = await EmailCampaignEnrollment.findOne({ campaign_key: campaign.key, email: address });
  if (existing) {
    const patch = {};
    if (!existing.first_name && storedName) patch.first_name = storedName;
    if (!existing.inquiry_id && inquiryId) patch.inquiry_id = inquiryId;
    if (!existing.user_id && userId) {
      patch.user_id = userId;
    }
    if (Object.keys(patch).length) await existing.updateOne({ $set: patch });
    return false;
  }
  if (imported.length && await ProspectContact.exists({ email: address, import_batch: { $in: imported } })) return false;
  if (await sendBlockReason({ email: address, userId, campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: Boolean(userId) })) return false;
  try {
    await EmailCampaignEnrollment.create({
      campaign_key: campaign.key,
      email: address,
      user_id: userId || null,
      inquiry_id: inquiryId || null,
      role,
      first_name: storedName,
      region: region || '',
      variant: variantFor(address),
      step_index: 0,
      status: release.paused ? 'paused' : 'active',
      journey: 'acquisition',
      next_send_at: new Date(),
    });
    if (inquiryId) {
      await EnterpriseInquiry.updateOne({ _id: inquiryId }, { $set: {
        campaign_id: campaign.key,
        campaign_step: 'd1',
        campaign_status: release.paused ? 'paused' : 'active',
      } });
    }
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
  return true;
}

const ENROLL_CURSOR = 'campaign-enroll-cursor';
const FREE_ONBOARDING_MS = 15 * DAY;

async function pageAfter(model, filter, after, limit, select = '') {
  let query = model.find(after ? { ...filter, _id: { $gt: after } } : filter).sort({ _id: 1 }).limit(limit);
  if (select) query = query.select(select);
  const rows = await query.lean();
  return { rows, next: rows.length === limit ? rows[rows.length - 1]._id : null };
}

export async function enrollAcquisitionBatch() {
  const live = await liveCampaigns();
  if (!live.size) return 0;
  const imported = await importedBatches();
  const locks = mongoose.connection.collection('job_locks');
  const cursor = (await locks.findOne({ _id: ENROLL_CURSOR })) || {};
  let enrolled = 0;
  const prospects = await pageAfter(ProspectContact, { consent_basis: { $in: ['express', 'implied', 'account'] } }, cursor.prospects, 100);
  const prospectEmails = prospects.rows.map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean);
  const prospectInquiries = prospectEmails.length
    ? await EnterpriseInquiry.find({ email: { $in: prospectEmails }, email_opted_out: { $ne: true } }).select('_id email').lean()
    : [];
  const inquiryByEmail = new Map(prospectInquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  for (const row of prospects.rows) {
    if (!consentIsCurrent(row)) continue;
    const inquiry = inquiryByEmail.get(String(row.email || '').trim().toLowerCase());
    if (await enrollOne({ email: row.email, role: row.role, firstName: row.first_name, region: row.region, inquiryId: inquiry?._id }, live, imported)) enrolled += 1;
  }
  const inquiries = await pageAfter(EnterpriseInquiry, {
    email: { $ne: '' },
    email_opted_out: { $ne: true },
    createdAt: { $gte: new Date(Date.now() - 183 * DAY) },
  }, cursor.inquiries, 50);
  for (const row of inquiries.rows) {
    const basis = row.follow_up_consent ? 'express' : 'implied';
    if (!consentIsCurrent({ consent_basis: basis, consent_at: row.createdAt })) continue;
    const role = inquiryRole(row);
    if (!role) continue;
    const first = String(row.full_name || '').trim().split(/\s+/)[0] || '';
    if (await enrollOne({ email: row.email, role, firstName: first, inquiryId: row._id }, live, imported)) enrolled += 1;
  }
  const subscribers = await pageAfter(NewsletterSubscriber, { unsubscribed_at: null, consent: { $ne: false } }, cursor.subscribers, 50);
  for (const row of subscribers.rows) {
    const account = await User.findOne({ email: String(row.email || '').trim().toLowerCase() }).select('role first_name').lean();
    const role = account?.role && account.role !== 'admin' ? account.role : 'client';
    if (await enrollOne({ email: row.email, role, firstName: account?.first_name || '' }, live, imported)) enrolled += 1;
  }
  const accounts = await pageAfter(User, { is_active: { $ne: false }, email: { $ne: '' } }, cursor.accounts, 100, 'email role first_name createdAt');
  const accountIds = accounts.rows.map((account) => account._id);
  const accountEmails = accounts.rows.map((account) => String(account.email || '').trim().toLowerCase()).filter(Boolean);
  const [trialRows, checkoutRows, existingRows] = accountIds.length ? await Promise.all([
    Subscription.find({ user_id: { $in: accountIds }, status: 'free_trial', trial_end: { $gt: new Date() } }).select('user_id').lean(),
    CheckoutIntent.find({ user_id: { $in: accountIds }, status: 'open' }).select('user_id').lean(),
    EmailCampaignEnrollment.find({ email: { $in: accountEmails } }).select('email campaign_key status first_name user_id inquiry_id').lean(),
  ]) : [[], [], []];
  const trialIds = new Set(trialRows.map((row) => String(row.user_id)));
  const checkoutIds = new Set(checkoutRows.map((row) => String(row.user_id)));
  const existingBy = new Map(existingRows.map((row) => [`${row.campaign_key}|${String(row.email || '').toLowerCase()}`, row]));
  const candidates = [];
  for (const account of accounts.rows) {
    if (account.createdAt && Date.now() - new Date(account.createdAt).getTime() < FREE_ONBOARDING_MS) continue;
    if (trialIds.has(String(account._id)) || checkoutIds.has(String(account._id))) continue;
    const campaign = campaignForRole(account.role);
    const address = String(account.email || '').trim().toLowerCase();
    if (!campaign || !address || !live.get(campaign.key)) continue;
    const existing = existingBy.get(`${campaign.key}|${address}`);
    if (existing) {
      const patch = {};
      if (!existing.user_id) patch.user_id = account._id;
      if (Object.keys(patch).length) await EmailCampaignEnrollment.updateOne({ _id: existing._id }, { $set: patch });
      continue;
    }
    candidates.push({ account, campaign, address });
  }
  const reasons = candidates.length
    ? await sendBlockReasons(candidates.map((row) => ({ email: row.address, userId: row.account._id })), { allowUnpaidAccount: true })
    : new Map();
  const importedEmails = imported.length && candidates.length
    ? new Set((await ProspectContact.find({ email: { $in: candidates.map((row) => row.address) }, import_batch: { $in: imported } }).select('email').lean()).map((row) => String(row.email || '').toLowerCase()))
    : new Set();
  for (const row of candidates) {
    if (importedEmails.has(row.address) || reasons.get(row.address)) continue;
    const release = live.get(row.campaign.key);
    const named = greetingName(row.account.first_name);
    try {
      await EmailCampaignEnrollment.create({
        campaign_key: row.campaign.key,
        email: row.address,
        user_id: row.account._id,
        role: row.account.role,
        first_name: named === 'there' ? '' : named,
        variant: variantFor(row.address),
        step_index: 0,
        status: release.paused ? 'paused' : 'active',
        journey: 'acquisition',
        next_send_at: new Date(),
      });
      enrolled += 1;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  await locks.updateOne(
    { _id: ENROLL_CURSOR },
    { $set: { prospects: prospects.next, inquiries: inquiries.next, subscribers: subscribers.next, accounts: accounts.next, updated_at: new Date() } },
    { upsert: true },
  );
  return enrolled;
}

function shell(title, inner, email) {
  const plain = String(inner || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const hrefMatch = String(inner || '').match(/href="([^"]+)"/);
  const ctaHref = hrefMatch ? hrefMatch[1] : (absoluteAppUrl('/dashboard') || 'https://www.nesti.ca/dashboard');
  return renderBrandedContentEmail({
    subject: title,
    preheader: plain.slice(0, 140),
    body: plain,
    cta: 'Continue on Nesti',
    ctaHref,
    email,
    preview: false,
  }).html;
}

async function sendJourney({ email, subject, html, text, key, source = 'campaign_journey', category = '' }) {
  if (await isSuppressed(email)) return false;
  if (category && !(await preferenceAllows(email, category))) return false;
  const holdReason = await campaignHoldReason(email, new Date(), { roleOverlap: true });
  const result = await enqueueEmail({
    email,
    subject,
    message: text,
    htmlMessage: html,
    idempotencyKey: key,
    source,
  });
  if (result?.queued && !result?.duplicate && holdReason) await holdQueuedCampaignEmail(key, holdReason);
  return Boolean(result?.queued || result?.duplicate || result?.alreadySent);
}

function checkoutPath(intent) {
  if (intent.audience === 'client') {
    return `/client-dashboard/billing?tier=${encodeURIComponent(intent.plan_key || 'plus')}&billing_period=${encodeURIComponent(intent.billing_period || 'month')}&checkout=1`;
  }
  return `/checkout?plan=${encodeURIComponent(intent.plan_key || 'standard')}&billing_period=${encodeURIComponent(intent.billing_period || 'month')}`;
}

export async function sendCheckoutRecovery(now = new Date()) {
  const open = await CheckoutIntent.find({
    status: 'open',
    recovery_sent: { $ne: '72h' },
    createdAt: { $gte: new Date(now.getTime() - 7 * DAY) },
  }).sort({ createdAt: 1 }).limit(100);
  const marks = [
    ['1h', HOUR],
    ['24h', 24 * HOUR],
    ['72h', 72 * HOUR],
  ];
  let sent = 0;
  for (const intent of open) {
    const age = now.getTime() - new Date(intent.createdAt).getTime();
    const due = marks.find(([id, wait]) => age >= wait && !(intent.recovery_sent || []).includes(id));
    if (!due) continue;
    const user = await User.findById(intent.user_id).select('email first_name role is_active suspended_at status').lean();
    if (!user?.email || isUserSuspendedOrBlocked(user)) continue;
    if (!(await lifecycleSendAllowed('behavioral_automation', { userId: user._id, email: user.email, stepId: 'abandoned_checkout' }))) continue;
    if (intent.audience !== 'client') {
      const profile = await ProfessionalProfile.findOne({ user_id: intent.user_id }).select('credential_status').lean();
      if (profile?.credential_status !== CREDENTIAL_STATUS.APPROVED) continue;
    }
    const path = checkoutPath(intent);
    const annual = intent.billing_period === 'year'
      ? path
      : checkoutPath({ ...intent.toObject(), billing_period: 'year' });
    const chosen = due[0] === '24h' ? annual : path;
    const persona = await personaFor(user);
    const tpl = await lifecycleTemplateFor('behavioral_automation', 'abandoned_checkout');
    const resolvedPath = lifecycleCustomPath('behavioral_automation', tpl) || chosen;
    const rendered = tpl
      ? renderLifecycleBrandedEmail({
        groupKey: 'behavioral_automation',
        stepId: 'abandoned_checkout',
        template: tpl,
        email: user.email,
        firstName: user.first_name,
        persona,
        ctaPath: resolvedPath,
        preview: false,
      })
      : null;
    const ok = rendered
      ? await sendJourney({
        email: user.email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        key: `checkout-recovery:${intent._id}:${due[0]}`,
        category: 'promotional',
      })
      : false;
    if (!ok) continue;
    await recordCampaignEvent({ campaign_id: 'checkout_recovery', step_id: due[0], email: user.email, kind: 'queued', detail: `checkout-recovery:${intent._id}:${due[0]}` }).catch(() => null);
    intent.recovery_sent = [...new Set([...(intent.recovery_sent || []), due[0]])];
    await intent.save();
    sent += 1;
  }
  return sent;
}

const FREE_PROFILE_MS = 35 * DAY;
const TRIAL_DAYS = 3;
const TRIAL_WINBACK_DAYS = 3;
const TRIAL_LOOKBACK_MS = (TRIAL_DAYS + TRIAL_WINBACK_DAYS) * DAY;
const CLIENT_PAID = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'];

const LEGACY_TRIAL_IDS = { day0: 'start', day2: 'day2', day3: 'ending' };

export const TRIAL_STEPS = [
  ['day0', 0],
  ['day1', 1],
  ['day2', 2],
  ['day3', 3],
];

const PROFILE_STEPS = [
  ['now', 0],
  ['day2', 2],
  ['day4', 4],
  ['day7', 7],
  ['day10', 10],
  ['day14', 14],
  ['day21', 21],
  ['day30', 30],
];

function liveUrl(path) {
  return absoluteAppUrl(path) || `https://www.nesti.ca${path}`;
}

async function alreadySentKey(key) {
  if (await EmailDelivery.exists({ idempotency_key: key })) return true;
  return Boolean(await CampaignEvent.exists({ kind: 'queued', detail: key }));
}

async function emailedSince(email, pattern, since) {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return false;
  return Boolean(await EmailDelivery.exists({
    recipient: address,
    idempotency_key: { $regex: pattern },
    status: { $in: ['queued', 'sending', 'sent'] },
    createdAt: { $gte: since },
  }));
}

async function rememberSentKey(email, key, campaignId, stepId) {
  await recordCampaignEvent({ campaign_id: campaignId, step_id: stepId, email, kind: 'queued', detail: key }).catch(() => null);
}

async function clientPersona(user) {
  const profile = await ClientProfile.findOne({ user_id: user._id }).select('home_goal home_goals purchase_purpose motivation_reason').lean();
  const text = [profile?.home_goal, ...(profile?.home_goals || []), profile?.purchase_purpose, profile?.motivation_reason]
    .map((value) => String(value || '').toLowerCase())
    .join(' ');
  if (/invest|rental|commercial/.test(text)) return 'investor';
  if (/sell|sale|valuation/.test(text)) return 'seller';
  return 'buyer';
}

async function personaFor(user) {
  if (user.role === 'client') return clientPersona(user);
  if (user.role === 'mortgage_broker') return 'mortgage_broker';
  if (user.role === 'lawyer') return 'lawyer';
  return 'realtor';
}

const PERSONA_COPY = {
  realtor: {
    label: 'realtor',
    matches: 'Nesti matches you with buyers, sellers and investors who are already looking for a realtor like you.',
    ecosystem: 'Your storefront, leads, CRM and RAVI work together, so every inquiry reaches you in one place.',
    value: 'One more closed deal can cover a full year of Nesti, and the follow-up runs while you are with clients.',
    ravi: 'RAVI answers questions, qualifies leads and keeps conversations moving while you are busy.',
  },
  mortgage_broker: {
    label: 'mortgage broker',
    matches: 'Nesti matches you with buyers and homeowners who need mortgage guidance right now.',
    ecosystem: 'Your storefront, borrower leads, CRM and RAVI work together, so no borrower reply gets lost.',
    value: 'One more funded mortgage can cover a full year of Nesti, and follow-ups run while you work on files.',
    ravi: 'RAVI answers borrower questions, collects details and keeps follow-ups moving while you are busy.',
  },
  lawyer: {
    label: 'real estate lawyer',
    matches: 'Nesti matches you with buyers, sellers and investors who need trusted legal help with their transaction.',
    ecosystem: 'Your storefront, client inquiries, CRM and RAVI work together, so every inquiry reaches you in one place.',
    value: 'One more closed file can cover a full year of Nesti, and client intake runs while you focus on closings.',
    ravi: 'RAVI answers common client questions, collects intake details and keeps follow-ups moving while you are busy.',
  },
  buyer: {
    label: 'buyer',
    matches: 'Nesti matches you with realtors, mortgage brokers and real estate lawyers who fit what you are looking for.',
    ecosystem: 'Property planning, affordability tools and trusted professionals come together in one place.',
    value: 'Clear planning and the right professionals can save you time and money on your purchase.',
    ravi: 'RAVI helps you understand affordability, plan your purchase and prepare the right questions.',
  },
  seller: {
    label: 'seller',
    matches: 'Nesti matches you with realtors and real estate lawyers who can help you sell with confidence.',
    ecosystem: 'Planning tools, property insights and trusted professionals come together in one place.',
    value: 'The right professionals and clear planning can help you sell faster and keep more of your sale.',
    ravi: 'RAVI helps you prepare your sale, understand your options and plan your next steps.',
  },
  investor: {
    label: 'investor',
    matches: 'Nesti matches you with professionals who understand investment properties and financing.',
    ecosystem: 'Investment planning, financial tools and trusted professionals come together in one place.',
    value: 'Better planning and the right professionals can help you find and evaluate stronger opportunities.',
    ravi: 'RAVI helps you evaluate opportunities, plan financing and compare your options.',
  },
};

function planInfo(user, persona) {
  const client = user.role === 'client';
  const emailed = /^[a-z_]+$/.test(String(user.acquisition?.tier || '')) ? user.acquisition.tier : '';
  const key = client
    ? (emailed && CLIENT_PLANS[emailed] ? emailed : persona === 'investor' ? 'premium' : 'plus')
    : (emailed && BILLING_PLANS[emailed] ? emailed : 'standard');
  const plan = client ? CLIENT_PLANS[key] : BILLING_PLANS[key];
  return { client, key, plan };
}

function plansPath(user, key, annual = false) {
  const period = annual ? 'year' : 'month';
  return user.role === 'client'
    ? `/client-dashboard/billing?tier=${encodeURIComponent(key)}&billing_period=${period}&checkout=1`
    : `/checkout?plan=${encodeURIComponent(key)}&billing_period=${period}`;
}

function dashboardPath(user) {
  return user.role === 'client' ? '/client-dashboard' : '/dashboard';
}

function matchesPath(user) {
  return user.role === 'client' ? '/client-dashboard/properties' : '/leads';
}

function ctaLink(user, cta, key) {
  if (cta === 'dashboard') return dashboardPath(user);
  if (cta === 'ravi') return '/meet-ravi';
  if (cta === 'matches') return matchesPath(user);
  if (cta === 'savings') return plansPath(user, key, true);
  return plansPath(user, key, false);
}

function priceSentence(plan, percent) {
  if (!plan) return '';
  return `${escapeText(plan.name)} is ${plan.display_amount || ''} USD a month, or ${plan.annual_display_amount || ''} USD a year. Annual billing saves ${percent}% for your first year.`;
}

function featureSentence(plan) {
  const list = Array.isArray(plan?.features) ? plan.features.filter(Boolean).slice(0, 3) : [];
  return list.length ? ` ${escapeText(plan.name)} includes ${escapeText(list.join(', '))}.` : '';
}

async function activitySummary(user, since) {
  const client = user.role === 'client';
  const [profileViews, leads, chats, calls, appointments, referrals, threads] = await Promise.all([
    client ? 0 : ProfileViewEvent.countDocuments({ user_id: user._id, event_type: 'profile_view', timestamp: { $gte: since } }).catch(() => 0),
    LeadMatch.countDocuments({ user_id: user._id, createdAt: { $gte: since } }),
    ChatConversation.countDocuments({ user_id: user._id, createdAt: { $gte: since } }),
    client ? 0 : ProfessionalCall.countDocuments({ user_id: String(user._id), createdAt: { $gte: since } }),
    WorkspaceAppointment.countDocuments({ user_id: user._id, createdAt: { $gte: since } }),
    client ? 0 : Referral.countDocuments({ user_id: user._id, createdAt: { $gte: since } }),
    ProfessionalChatThread.countDocuments({ participants: user._id, createdAt: { $gte: since } }),
  ]);
  const allowance = client ? (MATCHING_ALLOWANCES.free_client_requests || 5) : (MATCHING_ALLOWANCES.free_peer_requests || 5);
  const remaining = Math.max(0, allowance - leads);
  const connections = threads + referrals;
  const matchingActivity = leads + chats + appointments + calls;
  const hasActivity = (profileViews + connections + matchingActivity) > 0;
  return { profileViews, connections, matchingActivity, remaining, allowance, hasActivity };
}

async function clientTrialActive(user, now) {
  if (user.role !== 'client' || !user.client_trial_ends_at) return false;
  return new Date(user.client_trial_ends_at).getTime() > now.getTime();
}

async function sendTrialStep({ user, persona, id, key, trialEnd, now, legacy }) {
  if (isUserSuspendedOrBlocked(user) || user.role === 'admin') return false;
  if (!(await lifecycleSendAllowed('trial_sequence', { userId: user._id, email: user.email, stepId: id }))) return false;
  if (await alreadySentKey(key)) return false;
  if (legacy && await EmailDelivery.exists({ idempotency_key: legacy })) return false;
  if (await hasPaidPlan(user._id)) return false;
  if (await CheckoutIntent.exists({ user_id: user._id, status: 'open' })) return false;
  const { key: planKey, plan } = planInfo(user, persona);
  const percent = await activeAnnualPercent();
  const ended = new Date(trialEnd).getTime() <= now.getTime();
  if (id === 'day3' && ended && await EmailDelivery.exists({ idempotency_key: `trial-ended-${user._id}-${new Date(trialEnd).getTime()}` })) return false;
  const tpl = await lifecycleTemplateFor('trial_sequence', id);
  if (!tpl) return false;
  const targetByStep = { day0: 'dashboard', day1: 'ravi', day2: 'plans', day3: 'plans', day5: 'plans', day7: 'plans', day14: 'savings' };
  const resolvedPath = lifecycleCustomPath('trial_sequence', tpl) || ctaLink(user, targetByStep[id] || 'plans', planKey);
  const extraPrice = (id === 'day3' || id === 'day14') && !tpl.customized && plan ? `\n\n${priceSentence(plan, percent)}` : '';
  const rendered = renderLifecycleBrandedEmail({
    groupKey: 'trial_sequence',
    stepId: id,
    template: { ...tpl, body: `${tpl.body}${extraPrice}` },
    email: user.email,
    firstName: user.first_name,
    persona,
    ctaPath: resolvedPath,
    preview: false,
  });
  const ok = await sendJourney({
    email: user.email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    key,
    category: 'behavioral',
  });
  if (!ok) return false;
  await rememberSentKey(user.email, key, 'trial_sequence', id);
  if (id === 'day3') {
    await User.updateOne({ _id: user._id }, { $set: { [ended ? 'trial_notices.ended_queued_at' : 'trial_notices.ending_queued_at']: new Date() } });
  }
  return true;
}

export function dueSteps(steps, start, now) {
  const age = now.getTime() - start;
  return steps.filter(([, day]) => age >= day * DAY).map(([id]) => id);
}

async function earliestUnsentStep(steps, start, now, keyFor, legacyFor = null) {
  for (const id of dueSteps(steps, start, now)) {
    if (await lifecycleStepDisabled('trial_sequence', id)) continue;
    const key = keyFor(id);
    if (await alreadySentKey(key)) continue;
    const legacy = legacyFor ? legacyFor(id) : '';
    if (legacy && await EmailDelivery.exists({ idempotency_key: legacy })) continue;
    return id;
  }
  return '';
}

export async function sendProfessionalTrialSequence(now = new Date()) {
  let sent = 0;
  const trialSteps = await lifecycleStepDays('trial_sequence', TRIAL_STEPS);
  const subs = await Subscription.find({ status: { $in: ['free_trial', 'expired'] }, trial_end: { $gte: new Date(now.getTime() - TRIAL_LOOKBACK_MS) } }).sort({ trial_end: 1 }).limit(500).lean();
  for (const sub of subs) {
    const start = new Date(sub.trial_start || sub.createdAt || now).getTime();
    const end = new Date(sub.trial_end).getTime();
    if (end <= now.getTime() || sub.status === 'expired') continue;
    const user = await User.findById(sub.user_id).select('email first_name role acquisition is_active suspended_at status').lean();
    if (!user?.email || user.is_active === false) continue;
    const id = await earliestUnsentStep(
      trialSteps,
      start,
      now,
      (stepId) => `trial-pro-${stepId}-${sub.user_id}-${end}`,
      (stepId) => (LEGACY_TRIAL_IDS[stepId] ? `trial-pro-${LEGACY_TRIAL_IDS[stepId]}-${sub.user_id}-${end}` : ''),
    );
    if (!id) continue;
    if (await emailedSince(user.email, '^trial-(pro|client|ended|ending)-', new Date(now.getTime() - DAY))) continue;
    if (await EmailDelivery.exists({ recipient: String(user.email).trim().toLowerCase(), idempotency_key: { $regex: '^(renewal:trialwb:|trial-ended-)' }, status: { $in: ['queued', 'sending', 'sent'] } })) continue;
    const persona = await personaFor(user);
    const legacyId = LEGACY_TRIAL_IDS[id];
    const legacy = legacyId ? `trial-pro-${legacyId}-${sub.user_id}-${end}` : '';
    if (await sendTrialStep({ user, persona, id, key: `trial-pro-${id}-${sub.user_id}-${end}`, trialEnd: end, now, legacy })) sent += 1;
  }
  const clients = await User.find({
    role: 'client',
    is_active: { $ne: false },
    client_trial_ends_at: { $gte: new Date(now.getTime() - TRIAL_LOOKBACK_MS) },
  }).sort({ client_trial_ends_at: 1 }).select('email first_name role acquisition client_trial_started_at client_trial_ends_at is_active suspended_at status').limit(500).lean();
  for (const user of clients) {
    if (!user.email) continue;
    const end = new Date(user.client_trial_ends_at).getTime();
    const start = user.client_trial_started_at ? new Date(user.client_trial_started_at).getTime() : end - 3 * DAY;
    if (end <= now.getTime()) continue;
    if (await ClientSubscription.exists({ user_id: user._id, status: { $in: CLIENT_PAID } })) continue;
    const id = await earliestUnsentStep(
      trialSteps,
      start,
      now,
      (stepId) => `trial-client-${stepId}-${user._id}-${end}`,
    );
    if (!id) continue;
    if (await emailedSince(user.email, '^trial-(pro|client|ended|ending)-', new Date(now.getTime() - DAY))) continue;
    if (await EmailDelivery.exists({ recipient: String(user.email).trim().toLowerCase(), idempotency_key: { $regex: '^(renewal:trialwb:|trial-ended-)' }, status: { $in: ['queued', 'sending', 'sent'] } })) continue;
    const persona = await clientPersona(user);
    if (await sendTrialStep({ user, persona, id, key: `trial-client-${id}-${user._id}-${end}`, trialEnd: end, now })) sent += 1;
  }
  return sent;
}

export async function sendInactiveRecovery(now = new Date()) {
  const users = await User.find({
    last_login_at: { $gte: new Date(now.getTime() - 14 * DAY), $lte: new Date(now.getTime() - 7 * DAY) },
    is_active: { $ne: false },
    role: { $ne: 'admin' },
  }).sort({ last_login_at: 1 }).select('email first_name role last_login_at').limit(200).lean();
  let sent = 0;
  for (const user of users) {
    const email = String(user.email || '').trim().toLowerCase();
    if (!email) continue;
    if (!(await lifecycleSendAllowed('behavioral_automation', { userId: user._id, email }))) continue;
    const since = new Date(user.last_login_at);
    const link = clickUrl({ email, step_id: 'inactive', campaign_id: 'inactive' }, user.role === 'client' ? '/client-dashboard' : '/dashboard');
    const first = await CampaignEvent.exists({ email, step_id: 'inactive', kind: 'queued', createdAt: { $gt: since } })
      || await EmailDelivery.exists({ idempotency_key: `inactive:${user._id}`, createdAt: { $gt: since } });
    if (!first) {
      if (await CheckoutIntent.exists({ user_id: user._id, status: 'open' })) continue;
      const trial = await Subscription.findOne({ user_id: user._id, status: 'free_trial' }).select('trial_end').lean();
      if (trial?.trial_end && new Date(trial.trial_end).getTime() - now.getTime() <= DAY && new Date(trial.trial_end).getTime() > now.getTime()) continue;
      const subject = 'Your next opportunity starts at Nesti';
      const html = shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>It has been a week since you signed in. Your dashboard is ready when you are.</p>${ctaButton(link, 'Return to my dashboard')}`, email);
      const ok = await sendJourney({
        email,
        subject,
        html,
        text: `${subject}\n${link}`,
        key: `inactive:${user._id}:${since.getTime()}`,
        category: 'behavioral',
      });
      if (ok) {
        await recordCampaignEvent({ campaign_id: 'inactive', step_id: 'inactive', email, kind: 'queued' });
        sent += 1;
      }
      continue;
    }
    if (await CampaignEvent.exists({ email, step_id: 'inactive_return', kind: 'queued', createdAt: { $gt: since } })) continue;
    if (!(await CampaignEvent.exists({ email, step_id: 'inactive', kind: 'clicked', createdAt: { $gt: since } }))) continue;
    const again = await sendJourney({
      email,
      subject: 'Your Nesti dashboard is still open',
      html: shell('Your Nesti dashboard is still open', `<p>Hi ${safeName(user.first_name)},</p><p>You opened the last note and have not been back yet.</p>${ctaButton(link, 'Return to my dashboard')}`, email),
      text: `Return to my dashboard\n${link}`,
      key: `inactive-return:${user._id}:${since.getTime()}`,
      category: 'behavioral',
    });
    if (again) {
      await recordCampaignEvent({ campaign_id: 'inactive', step_id: 'inactive_return', email, kind: 'queued' });
      sent += 1;
    }
  }
  return sent;
}

export async function sendPaidOnboarding(now = new Date()) {
  const payments = await SubscriptionPayment.find({ paid_at: { $gte: new Date(now.getTime() - 8 * DAY) } }).sort({ paid_at: -1 }).limit(200).lean();
  const steps = [
    ['now', 0, 'Welcome to your Nesti membership'],
    ['day3', 3 * DAY, 'Three days with your Nesti membership'],
    ['day7', 7 * DAY, 'Your first week on Nesti'],
  ];
  let sent = 0;
  for (const payment of payments) {
    if (!payment.user_id) continue;
    if (payment.billing_reason === 'subscription_cycle') continue;
    if (!(Number(payment.amount_cents) > 0)) continue;
    const age = now.getTime() - new Date(payment.paid_at).getTime();
    const current = steps.filter(([, wait]) => age >= wait).pop();
    if (!current) continue;
    const [id, , subject] = current;
    const key = `paid-onboarding:${payment.stripe_invoice_id}:${id}`;
    if (await EmailDelivery.exists({ idempotency_key: key })) continue;
    if (await SubscriptionPayment.exists({ user_id: payment.user_id, amount_cents: { $gt: 0 }, paid_at: { $lt: payment.paid_at } })) continue;
    const user = await User.findById(payment.user_id).select('email first_name role').lean();
    if (!user?.email) continue;
    const home = absoluteAppUrl(user.role === 'client' ? '/client-dashboard' : '/dashboard');
    const html = shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>Your membership is active.</p>${ctaButton(home, 'Open your dashboard')}`, user.email);
    const ok = await sendJourney({
      email: user.email,
      subject,
      html,
      text: `${subject}\n${home}`,
      key,
    });
    if (ok) sent += 1;
  }
  return sent;
}

export async function sendMonthlyReports(now = new Date()) {
  if (now.getUTCDate() !== 1) return 0;
  const locks = mongoose.connection.collection('job_locks');
  const key = `campaign-report:${now.toISOString().slice(0, 7)}`;
  const state = await locks.findOne({ _id: key });
  if (state?.finished_at) return 0;
  if (!state) {
    try {
      await locks.insertOne({ _id: key, started_at: now, after: null });
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  const cursor = (await locks.findOne({ _id: key })) || {};
  const match = { amount_cents: { $gt: 0 }, user_id: { $ne: null } };
  if (cursor.after) match.user_id = { $gt: cursor.after };
  const groups = await SubscriptionPayment.aggregate([
    { $match: match },
    { $group: { _id: '$user_id' } },
    { $sort: { _id: 1 } },
    { $limit: 50 },
  ]);
  let sent = 0;
  for (const group of groups) {
    const id = String(group._id || '');
    if (!id) continue;
    const user = await User.findById(group._id).select('email first_name').lean();
    if (!user?.email) continue;
    const since = new Date(now.getTime() - 31 * DAY);
    const [leads, chats, calls, appointments, referrals, threads] = await Promise.all([
      LeadMatch.countDocuments({ user_id: group._id, createdAt: { $gte: since } }),
      ChatConversation.countDocuments({ user_id: group._id, createdAt: { $gte: since } }),
      ProfessionalCall.countDocuments({ user_id: id, createdAt: { $gte: since } }),
      WorkspaceAppointment.countDocuments({ user_id: group._id, createdAt: { $gte: since } }),
      Referral.countDocuments({ user_id: group._id, createdAt: { $gte: since } }),
      ProfessionalChatThread.countDocuments({ participants: group._id, createdAt: { $gte: since } }),
    ]);
    const sections = [
      leads ? `${leads} lead matches` : '',
      chats ? `${chats} chats` : '',
      calls ? `${calls} calls` : '',
      (chats || calls) ? `${chats + calls} AI interactions` : '',
      appointments ? `${appointments} appointments` : '',
      referrals ? `${referrals} referrals` : '',
      threads ? `${threads} connections` : '',
    ].filter(Boolean);
    if (!sections.length) continue;
    const subject = 'Your monthly Nesti activity report';
    const html = shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>Here is the activity on your account over the last month.</p><ul>${sections.map((line) => `<li>${line}</li>`).join('')}</ul>`, user.email);
    const ok = await sendJourney({
      email: user.email,
      subject,
      html,
      text: `${subject}\n${sections.join('\n')}`,
      key: `monthly-report:${id}:${now.toISOString().slice(0, 7)}`,
    });
    if (ok) sent += 1;
  }
  const after = groups.length ? groups[groups.length - 1]._id : cursor.after || null;
  if (groups.length < 50) {
    await locks.updateOne({ _id: key }, { $set: { after, finished_at: now, updated_at: now } }, { upsert: true });
  } else {
    await locks.updateOne({ _id: key }, { $set: { after, updated_at: now } }, { upsert: true });
  }
  return sent;
}

export async function notifyMatchAllowance() {
  return true;
}

export async function recordPeerRequest() {
  return true;
}

async function profileStillOpen(user) {
  if (user.role === 'client') {
    const profile = await ClientProfile.findOne({ user_id: user._id }).lean();
    return getClientProfileCompleteness(profile || {}).percentage < 100;
  }
  const profile = await ProfessionalProfile.findOne({ user_id: user._id }).lean();
  const setup = evaluateProfessionalProfileSetup(user, profile);
  return !(setup.personal_complete && setup.business_complete);
}

export async function sendFreeOnboarding(user, now = new Date(), steps = null) {
  if (!user?.email || !user._id) return false;
  const account = await User.findById(user._id).select('email first_name last_name phone role createdAt acquisition client_trial_started_at client_trial_ends_at is_active suspended_at status').lean();
  if (!account?.email || isUserSuspendedOrBlocked(account) || account.role === 'admin') return false;
  if (!(await lifecycleSendAllowed('free_profile', { userId: account._id, email: account.email }))) return false;
  const created = new Date(account.createdAt || user.createdAt || now).getTime();
  if (await Subscription.exists({ user_id: account._id, status: 'free_trial', trial_end: { $gt: now } })) return false;
  if (await clientTrialActive(account, now)) return false;
  const trialHoldMs = (TRIAL_WINBACK_DAYS + 1) * DAY;
  if (account.role === 'client' && account.client_trial_ends_at && now.getTime() < new Date(account.client_trial_ends_at).getTime() + trialHoldMs) return false;
  const trialSub = account.role === 'client' ? null : await Subscription.findOne({ user_id: account._id, status: { $in: ['free_trial', 'expired'] }, trial_end: { $ne: null } }).select('trial_end').lean();
  if (trialSub?.trial_end && now.getTime() < new Date(trialSub.trial_end).getTime() + trialHoldMs) return false;
  if (await CheckoutIntent.exists({ user_id: account._id, status: 'open' })) return false;
  if (await hasPaidPlan(account._id)) return false;
  const profileSteps = steps || await lifecycleStepDays('free_profile', PROFILE_STEPS);
  let id = '';
  for (const stepId of dueSteps(profileSteps, created, now)) {
    if (await lifecycleStepDisabled('free_profile', stepId)) continue;
    if (await alreadySentKey(`onboarding:${account._id}:${stepId}`)) continue;
    if (stepId === 'day2' && !(await profileStillOpen(account))) continue;
    id = stepId;
    break;
  }
  if (!id) return false;
  if (await emailedSince(account.email, '^onboarding:', new Date(now.getTime() - DAY))) return false;
  if (await emailedSince(account.email, '^renewal:trialwb:', new Date(now.getTime() - DAY))) return false;
  const key = `onboarding:${account._id}:${id}`;
  if (!(await lifecycleSendAllowed('free_profile', { userId: account._id, email: account.email, stepId: id }))) return false;
  const persona = await personaFor(account);
  const { key: planKey, plan } = planInfo(account, persona);
  const percent = await activeAnnualPercent();
  const tpl = await lifecycleTemplateFor('free_profile', id);
  if (!tpl) return false;
  let body = tpl.body;
  const benefitsToken = '[Dynamic subscription benefits based on user role]';
  if (id === 'day14' && (!tpl.customized || body.includes(benefitsToken))) {
    const benefits = (ROLE_BENEFITS[persona] || ROLE_BENEFITS.realtor).map((b) => `- ${b}`).join('\n');
    body = body.includes(benefitsToken)
      ? body.replace(benefitsToken, `${benefits}\n\n${priceSentence(plan, percent)}`)
      : `${body}\n\n${benefits}\n\n${priceSentence(plan, percent)}`;
  } else if (!tpl.customized && id === 'day21') {
    body = `${body}\n\n${priceSentence(plan, percent)}`;
  } else if (id === 'day30' && (!tpl.customized || body.includes('[Actual '))) {
    const stats = await activitySummary(account, new Date(created));
    if (stats.hasActivity) {
      body = body
        .replace('[Actual Profile Views]', String(stats.profileViews))
        .replace('[Actual Connections]', String(stats.connections))
        .replace('[Actual Matching Activity]', String(stats.matchingActivity))
        .replace('[Actual Remaining Requests]', `${stats.remaining} of ${stats.allowance}`);
    } else if (tpl.customized) {
      body = body.split('\n').filter((line) => !line.includes('[Actual ')).join('\n');
    } else {
      const suggestions = [
        '- Complete your profile bio, service areas, and photo so clients and partners recognize your expertise',
        '- Update your matching preferences so Nesti can surface the most relevant connections',
        '- Start a conversation with RAVI inside your dashboard to unlock personalized recommendations',
      ].join('\n');
      body = `Here’s a personalized look at how to get more from your Nesti profile this month:\n\n${suggestions}\n\nYou’ve started building your presence within Nesti. Discover how upgrading could help you take your experience further.`;
    }
  }
  const targetByStep = { now: 'dashboard', day2: 'dashboard', day4: 'matches', day7: 'plans', day10: 'ravi', day14: 'plans', day21: 'savings', day30: 'plans' };
  const resolvedPath = lifecycleCustomPath('free_profile', tpl) || ctaLink(account, targetByStep[id] || 'dashboard', planKey);
  const rendered = renderLifecycleBrandedEmail({
    groupKey: 'free_profile',
    stepId: id,
    template: { ...tpl, body },
    email: account.email,
    firstName: account.first_name,
    persona,
    ctaPath: resolvedPath,
    preview: false,
  });
  const ok = await sendJourney({
    email: account.email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    key,
    category: 'behavioral',
  });
  if (ok) await rememberSentKey(account.email, key, 'free_profile', id);
  return ok;
}

export async function sendFreeOnboardingBatch(now = new Date()) {
  const steps = await lifecycleStepDays('free_profile', PROFILE_STEPS);
  const lookback = Math.max(FREE_PROFILE_MS, (steps[steps.length - 1][1] + 5) * DAY);
  const users = await User.find({
    createdAt: { $gte: new Date(now.getTime() - lookback) },
    is_active: { $ne: false },
    role: { $ne: 'admin' },
  }).sort({ createdAt: -1 }).select('email first_name role createdAt acquisition').limit(500);
  let sent = 0;
  for (const user of users) {
    if (await sendFreeOnboarding(user, now, steps)) sent += 1;
  }
  return sent;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function sendSignupRecovery(now = new Date()) {
  const rows = await PendingSignup.find({
    started_at: { $gte: new Date(now.getTime() - 23 * HOUR), $lte: new Date(now.getTime() - HOUR) },
  }).select('email first_name role acquisition started_at').limit(200).lean();
  let sent = 0;
  for (const row of rows) {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email) continue;
    if (await EmailDelivery.exists({ idempotency_key: { $regex: `^signup-recovery:${escapeRegex(email)}:` } })) continue;
    if (await User.exists({ email })) continue;
    const blocked = await sendBlockReason({ email });
    if (blocked && blocked !== 'no_consent') continue;
    const role = ['agent', 'mortgage_broker', 'lawyer', 'client'].includes(row.role) ? row.role : 'agent';
    const params = new URLSearchParams(role === 'client' ? { userType: 'client' } : { userType: 'professional', role });
    if (/^[a-z_]+$/.test(String(row.acquisition?.tier || ''))) params.set('tier', row.acquisition.tier);
    if (row.acquisition?.billing_period === 'year') params.set('billing_period', 'year');
    if (row.acquisition?.token && readCampaignToken(row.acquisition.token)) params.set('ct', row.acquisition.token);
    const link = absoluteAppUrl(`/sign-up?${params.toString()}`);
    const subject = 'Finish creating your Nesti account';
    const ok = await sendJourney({
      email,
      subject,
      html: shell(subject, `<p>Hi ${safeName(row.first_name)},</p><p>You started creating your Nesti account but did not finish. It takes about a minute.</p>${ctaButton(link, 'Finish my account')}`, email),
      text: `${subject}\n${link}`,
      key: `signup-recovery:${email}:${new Date(row.started_at).getTime()}`,
      category: 'behavioral',
    });
    if (ok) sent += 1;
  }
  return sent;
}

export async function sendClickFollowup(now = new Date()) {
  const clicks = await CampaignEvent.find({
    kind: 'clicked',
    link: 'paid',
    campaign_id: { $nin: ['', 'inactive'] },
    createdAt: { $gte: new Date(now.getTime() - 7 * DAY), $lte: new Date(now.getTime() - DAY) },
  }).sort({ createdAt: -1 }).select('campaign_id email').limit(300).lean();
  const seen = new Set();
  const live = await liveCampaigns();
  let sent = 0;
  for (const click of clicks) {
    const email = String(click.email || '').toLowerCase();
    const pair = `${click.campaign_id}|${email}`;
    if (!email || seen.has(pair)) continue;
    seen.add(pair);
    const release = live.get(click.campaign_id);
    if (!release || release.paused) continue;
    const key = `click-followup:${click.campaign_id}:${email}`;
    if (await EmailDelivery.exists({ idempotency_key: key })) continue;
    const enrollment = await EmailCampaignEnrollment.findOne({ campaign_key: click.campaign_id, email, status: { $in: ['active', 'completed'] } })
      .select('_id user_id first_name variant enrollment_cycle')
      .lean();
    if (!enrollment) continue;
    const account = await User.findOne({ email }).select('_id').lean();
    if (account && await CheckoutIntent.exists({ user_id: account._id })) continue;
    if (account && await SubscriptionPayment.exists({ user_id: account._id, amount_cents: { $gt: 0 } })) continue;
    if (await sendBlockReason({ email, userId: enrollment.user_id || null, campaignKey: click.campaign_id, allowUnpaidAccount: Boolean(enrollment.user_id) })) continue;
    const campaign = await resolveCampaign(click.campaign_id);
    if (!campaign) continue;
    const path = enrollment.user_id ? memberPath(campaign) : signupPath(campaign);
    const link = clickUrl({
      campaign_id: campaign.key,
      step_id: 'followup',
      variant: enrollment.variant || 'a',
      link: 'paid',
      enrollment_id: String(enrollment._id),
      ...(Number(enrollment.enrollment_cycle) > 0 ? { cycle: Number(enrollment.enrollment_cycle) } : {}),
    }, path);
    const subject = 'Still deciding on a Nesti membership?';
    const ok = await sendJourney({
      email,
      subject,
      html: shell(subject, `<p>Hi ${safeName(enrollment.first_name)},</p><p>You looked at Nesti memberships recently. Your recommended plan is still ready, and monthly plans can be cancelled anytime.</p>${ctaButton(link, 'See my membership')}`, email),
      text: `${subject}\n${link}`,
      key,
      category: 'promotional',
    });
    if (ok) sent += 1;
  }
  return sent;
}

async function safeLifecycleStep(name, fn) {
  try {
    return await fn();
  } catch (error) {
    logger.warn(`${name} skipped`, { error: error?.message });
    return 0;
  }
}

export function planLifecycleCursor(stepCount, startStep, timeLeftMs) {
  const count = Math.max(1, Number(stepCount) || 1);
  const start = Math.max(0, Math.min(count - 1, Number(startStep) || 0));
  if (timeLeftMs <= 0) return { start, nextStep: start, skipped: true };
  return { start, nextStep: 0, skipped: false };
}

export async function runCampaignLifecycle(now = new Date(), deadline = Date.now() + 25 * 1000, startStep = 0) {
  const steps = [
    ['Acquisition enrollment', () => enrollAcquisitionBatch()],
    ['Checkout recovery', () => sendCheckoutRecovery(now)],
    ['Trial sequence', () => sendProfessionalTrialSequence(now)],
    ['Inactive recovery', () => sendInactiveRecovery(now)],
    ['Paid onboarding', () => sendPaidOnboarding(now)],
    ['Monthly reports', () => sendMonthlyReports(now)],
    ['Free onboarding', () => sendFreeOnboardingBatch(now)],
    ['Signup recovery', () => sendSignupRecovery(now)],
    ['Click follow-up', () => sendClickFollowup(now)],
    ['Behavioral triggers', () => runBehavioralTriggers(now)],
  ];
  const results = {};
  const cursor = planLifecycleCursor(steps.length, startStep, deadline - Date.now());
  let index = cursor.start;
  let nextStep = cursor.nextStep;
  if (cursor.skipped) {
    logger.warn('Campaign lifecycle ran out of time', { skipped_from: steps[index][0] });
    return { enrolled: 0, recovery: 0, trials: 0, inactive: 0, paid: 0, reports: 0, onboarding: 0, signupRecovery: 0, followups: 0, attributed: 0, nextStep };
  }
  for (; index < steps.length; index += 1) {
    if (Date.now() >= deadline) {
      nextStep = index;
      logger.warn('Campaign lifecycle ran out of time', { skipped_from: steps[index][0] });
      break;
    }
    results[steps[index][0]] = await safeLifecycleStep(steps[index][0], steps[index][1]);
  }
  const { backfillPaymentAttribution } = await import('./campaignJourney.js');
  const attributed = Date.now() < deadline ? await backfillPaymentAttribution().catch(() => 0) : 0;
  const enrolled = results['Acquisition enrollment'] || 0;
  const recovery = results['Checkout recovery'] || 0;
  const trials = results['Trial sequence'] || 0;
  const inactive = results['Inactive recovery'] || 0;
  const paid = results['Paid onboarding'] || 0;
  const reports = results['Monthly reports'] || 0;
  const onboarding = results['Free onboarding'] || 0;
  const signupRecovery = results['Signup recovery'] || 0;
  const followups = results['Click follow-up'] || 0;
  if (enrolled || recovery || trials || inactive || paid || reports || onboarding || signupRecovery || followups || attributed) {
    logger.info('Campaign lifecycle tick', { enrolled, recovery, trials, inactive, paid, reports, onboarding, signupRecovery, followups, attributed, nextStep });
  }
  return { enrolled, recovery, trials, inactive, paid, reports, onboarding, signupRecovery, followups, attributed, nextStep };
}
