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
import { enqueueEmail } from '../email/emailDeliveryService.js';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';
import { isSuppressed, recordCampaignEvent } from './campaignLedger.js';
import { consentIsCurrent, postalFooter, clickUrl, ctaButton, secondaryLink, unsubscribeUrlFor, readCampaignToken } from './campaignCore.js';
import { renderBrandedEmailShell } from '../email/emailTheme.js';
import { greetingName } from './contactName.js';
import { CAMPAIGNS, importedBatches, resolveCampaign } from './campaignCatalog.js';
import { memberPath, signupPath } from './campaignMail.js';
import { MATCHING_ALLOWANCES } from '../billing/entitlements.js';
import { BILLING_PLANS } from '../billing/plans.js';
import { evaluateProfessionalProfileSetup } from '../../utils/professionalProfileSetup.js';
import { getClientProfileCompleteness } from '../matching/clientProfileMapper.js';
import { CREDENTIAL_STATUS } from '../../constants/credentialDocuments.js';
import { recoveryCopy } from './campaignSchedule.js';
import { sendBlockReason, underDailyCap } from './campaignEligibility.js';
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
      if (existing.stopped_by_admin) {
        patch.status = 'stopped';
        patch.stopped_by_admin = false;
      }
    }
    if (Object.keys(patch).length) await existing.updateOne({ $set: patch });
    return false;
  }
  if (imported.length && await ProspectContact.exists({ email: address, import_batch: { $in: imported } })) return false;
  if (await sendBlockReason({ email: address, userId, campaignKey: campaign.key, elsewhere: true })) return false;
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
  for (const row of prospects.rows) {
    if (!consentIsCurrent(row)) continue;
    const inquiry = await EnterpriseInquiry.findOne({ email: String(row.email || '').trim().toLowerCase(), email_opted_out: { $ne: true } }).select('_id').lean();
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
    if (await enrollOne({ email: row.email, role: 'client', firstName: '' }, live, imported)) enrolled += 1;
  }
  const accounts = await pageAfter(User, { is_active: { $ne: false }, email: { $ne: '' } }, cursor.accounts, 100, 'email role first_name createdAt');
  for (const account of accounts.rows) {
    if (account.createdAt && Date.now() - new Date(account.createdAt).getTime() < FREE_ONBOARDING_MS) continue;
    if (await Subscription.exists({ user_id: account._id, status: 'free_trial' })) continue;
    if (await CheckoutIntent.exists({ user_id: account._id, status: 'open' })) continue;
    if (await enrollOne({ email: account.email, role: account.role, firstName: account.first_name, userId: account._id }, live, imported)) enrolled += 1;
  }
  await locks.updateOne(
    { _id: ENROLL_CURSOR },
    { $set: { prospects: prospects.next, inquiries: inquiries.next, subscribers: subscribers.next, accounts: accounts.next, updated_at: new Date() } },
    { upsert: true },
  );
  return enrolled;
}

function shell(title, inner, email) {
  return renderBrandedEmailShell({
    kicker: 'Nesti',
    title,
    innerHtml: inner,
    footerHtml: postalFooter({ unsubscribeUrl: unsubscribeUrlFor(email) }),
    headerFrom: '#0a6b3a',
    headerTo: '#004b25',
    headerBgColor: '#0a6b3a',
  });
}

async function sendJourney({ email, subject, html, text, key, source = 'campaign_journey', skipCap = false }) {
  if (await isSuppressed(email)) return false;
  if (!skipCap && !(await underDailyCap(email))) return false;
  const result = await enqueueEmail({
    email,
    subject,
    message: text,
    htmlMessage: html,
    idempotencyKey: key,
    source,
  });
  return Boolean(result?.queued) && !result?.duplicate;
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
    const position = marks.reduce((found, [, wait], index) => (age >= wait ? index : found), -1);
    if (position < 0) continue;
    const due = marks[position];
    if ((intent.recovery_sent || []).includes(due[0])) continue;
    const user = await User.findById(intent.user_id).select('email first_name role').lean();
    if (!user?.email) continue;
    if (intent.audience !== 'client') {
      const profile = await ProfessionalProfile.findOne({ user_id: intent.user_id }).select('credential_status').lean();
      if (profile?.credential_status !== CREDENTIAL_STATUS.APPROVED) continue;
    }
    const path = checkoutPath(intent);
    const annual = intent.billing_period === 'year'
      ? path
      : checkoutPath({ ...intent.toObject(), billing_period: 'year' });
    const chosen = due[0] === '24h' ? annual : path;
    const link = absoluteAppUrl(chosen);
    const freeLink = absoluteAppUrl(intent.audience === 'client'
      ? '/sign-up?userType=client'
      : `/sign-up?userType=professional&role=${encodeURIComponent(user.role || 'agent')}`);
    const copy = recoveryCopy(due[0], escapeText(user.first_name), link, freeLink);
    const html = shell(copy.subject, copy.html, user.email);
    const ok = await sendJourney({
      email: user.email,
      subject: copy.subject,
      html,
      text: `${copy.subject}\n${copy.text}`,
      key: `checkout-recovery:${intent._id}:${due[0]}`,
    });
    if (!ok) continue;
    const done = marks.slice(0, position + 1).map(([id]) => id);
    intent.recovery_sent = [...new Set([...(intent.recovery_sent || []), ...done])];
    await intent.save();
    sent += 1;
  }
  return sent;
}

export async function sendProfessionalTrialSequence(now = new Date()) {
  const subs = await Subscription.find({ status: { $in: ['free_trial', 'expired'] }, trial_end: { $gte: new Date(now.getTime() - 3 * DAY) } }).sort({ trial_end: 1 }).limit(300).lean();
  const subjects = {
    start: 'Your Nesti trial has officially begun. Let\'s make it count',
    day2: 'Have you unlocked the full potential of your Nesti trial?',
    ending: 'Your Nesti trial ends tomorrow',
    ended: 'Your Nesti journey does not have to end here',
  };
  let sent = 0;
  for (const sub of subs) {
    const start = new Date(sub.trial_start || sub.createdAt || now).getTime();
    const end = new Date(sub.trial_end).getTime();
    const clock = now.getTime();
    const timeline = [
      ['start', clock >= start],
      ['day2', clock >= start + 2 * DAY],
      ['ending', end - clock <= DAY && end > clock],
      ['ended', end <= clock],
    ];
    const current = timeline.filter(([, due]) => due).pop();
    if (!current) continue;
    const id = current[0];
    if (sub.status === 'expired' && id !== 'ended') continue;
    const key = `trial-pro-${id}-${sub.user_id}-${end}`;
    if (await EmailDelivery.exists({ idempotency_key: key })) continue;
    const user = await User.findById(sub.user_id).select('email first_name role acquisition').lean();
    if (!user?.email) continue;
    if (await CheckoutIntent.exists({ user_id: user._id, status: 'open' })) continue;
    if (id === 'ended' && await Subscription.exists({ user_id: user._id, status: { $in: PAID } })) continue;
    const planPath = user.acquisition?.tier
      ? `/checkout?plan=${encodeURIComponent(user.acquisition.tier)}&billing_period=${encodeURIComponent(user.acquisition.billing_period || 'month')}`
      : '/checkout?plan=standard&billing_period=month';
    const planKey = user.acquisition?.tier || 'standard';
    const plan = BILLING_PLANS[planKey] || BILLING_PLANS.standard;
    const priceLine = plan
      ? `${plan.display_amount || ''} a month, or ${plan.annual_display_amount || ''} a year. Save 20% with annual billing. The annual price renews at the same amount.`
      : '';
    const link = absoluteAppUrl(planPath);
    const freeLink = absoluteAppUrl(`/sign-up?userType=professional&role=${encodeURIComponent(user.role || 'agent')}`);
    const subject = subjects[id];
    const extra = id === 'day2'
      ? '<p>Open the features on your plan that you have not used yet.</p>'
      : id === 'ending'
        ? '<p>Cancel from Settings before the trial ends if you do not want the membership to continue.</p>'
        : id === 'ended'
          ? secondaryLink(freeLink, 'Keep a free account')
          : '';
    const endLabel = `${new Date(end).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
    const html = shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>Your saved plan is <strong>${plan?.name || 'Standard'}</strong>.</p><p>${priceLine}</p><p>Your trial ${id === 'ended' ? 'ended' : 'ends'} ${endLabel}.</p>${id === 'ended' ? '' : extra}${ctaButton(link, 'Continue my membership')}${id === 'ended' ? extra : ''}`, user.email);
    const ok = await sendJourney({
      email: user.email,
      subject,
      html,
      text: `${subject}\n${link}\n${freeLink}`,
      key,
      source: 'campaign_journey',
    });
    if (ok && (id === 'ending' || id === 'ended')) {
      const flag = id === 'ending' ? 'trial_notices.ending_queued_at' : 'trial_notices.ended_queued_at';
      await User.updateOne({ _id: user._id }, { $set: { [flag]: new Date() } });
    }
    if (ok) sent += 1;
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

async function claimMonth(now) {
  const key = `campaign-report:${now.toISOString().slice(0, 7)}`;
  try {
    await mongoose.connection.collection('job_locks').insertOne({ _id: key, started_at: now });
    return true;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

export async function sendMonthlyReports(now = new Date()) {
  if (now.getUTCDate() !== 1) return 0;
  if (!(await claimMonth(now))) return 0;
  const payments = await SubscriptionPayment.find({}).sort({ paid_at: -1 }).limit(50).lean();
  const seen = new Set();
  let sent = 0;
  for (const payment of payments) {
    const id = String(payment.user_id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const user = await User.findById(payment.user_id).select('email first_name').lean();
    if (!user?.email) continue;
    const since = new Date(now.getTime() - 31 * DAY);
    const [leads, chats, calls, appointments, referrals, threads] = await Promise.all([
      LeadMatch.countDocuments({ user_id: payment.user_id, createdAt: { $gte: since } }),
      ChatConversation.countDocuments({ user_id: payment.user_id, createdAt: { $gte: since } }),
      ProfessionalCall.countDocuments({ user_id: String(payment.user_id), createdAt: { $gte: since } }),
      WorkspaceAppointment.countDocuments({ user_id: payment.user_id, createdAt: { $gte: since } }),
      Referral.countDocuments({ user_id: payment.user_id, createdAt: { $gte: since } }),
      ProfessionalChatThread.countDocuments({ participants: payment.user_id, createdAt: { $gte: since } }),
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
  return sent;
}

export async function notifyMatchAllowance(userId) {
  const user = await User.findById(userId).select('email first_name').lean();
  if (!user?.email || await isSuppressed(user.email)) return false;
  const match = await LeadMatch.findOne({ user_id: userId }).select('_id').lean();
  if (!match) return false;
  const sub = await Subscription.findOne({ user_id: userId }).select('plan_key status').lean();
  const plan = String(sub?.plan_key || '');
  const paid = PAID.includes(String(sub?.status || ''));
  const kind = 'client_opportunity';
  const allowance = !paid ? null
    : plan === 'basic' ? MATCHING_ALLOWANCES.basic_client_opportunities
      : plan === 'standard' ? MATCHING_ALLOWANCES.standard_client_opportunities
        : MATCHING_ALLOWANCES.enterprise_client_opportunities;
  const year = new Date();
  year.setUTCMonth(0, 1);
  year.setUTCHours(0, 0, 0, 0);
  await ConnectionRequest.create({ from_user_id: userId, kind });
  const used = await ConnectionRequest.countDocuments({ from_user_id: userId, kind, createdAt: { $gte: year } });
  const link = absoluteAppUrl(match ? `/dashboard?lead=${match._id}` : '/dashboard');
  await sendJourney({
    email: user.email,
    subject: 'A new connection matches your preferences',
    html: shell('A new connection matches your preferences', `<p>Hi ${safeName(user.first_name)},</p><p>A new match is ready for you.</p>${ctaButton(link, 'View my match')}`, user.email),
    text: `A new connection matches your preferences\n${link}`,
    key: `match-live:${match._id}`,
  });
  if (allowance == null || (used !== allowance && used !== allowance - 1)) return true;
  const subject = used >= allowance
    ? 'You have reached your free connection limit'
    : 'Your network is growing. Why stop now?';
  const upgrade = absoluteAppUrl('/checkout?plan=standard&billing_period=month');
  const cards = Object.values(BILLING_PLANS).map((item) => `${item.name}: ${item.display_amount} a month`).join('. ');
  return sendJourney({
    email: user.email,
    subject,
    html: shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>You have used ${used} of ${allowance} client opportunities this year.</p><p>${cards}. Allowances are ${MATCHING_ALLOWANCES.free_peer_requests} free peer requests, ${MATCHING_ALLOWANCES.basic_client_opportunities} on Basic, and ${MATCHING_ALLOWANCES.standard_client_opportunities} on Standard. Enterprise is unlimited.</p>${ctaButton(upgrade, 'Upgrade my membership')}`, user.email),
    text: `${subject}\n${used} of ${allowance}\n${cards}\n${upgrade}`,
    key: `match-allowance:${userId}:${year.getUTCFullYear()}:${used}`,
  });
}

export async function recordPeerRequest(fromUserId, toUserId) {
  if (!fromUserId || !toUserId || String(fromUserId) === String(toUserId)) return false;
  await ConnectionRequest.create({ from_user_id: fromUserId, to_user_id: toUserId, kind: 'peer' });
  const user = await User.findById(fromUserId).select('email first_name').lean();
  if (!user?.email || await isSuppressed(user.email)) return true;
  const year = new Date();
  year.setUTCMonth(0, 1);
  year.setUTCHours(0, 0, 0, 0);
  const used = await ConnectionRequest.countDocuments({ from_user_id: fromUserId, kind: 'peer', createdAt: { $gte: year } });
  const allowance = MATCHING_ALLOWANCES.free_peer_requests;
  if (used !== allowance && used !== allowance - 1) return true;
  const subject = used >= allowance
    ? 'You have reached your free connection limit'
    : 'Your network is growing. Why stop now?';
  const upgrade = absoluteAppUrl('/checkout?plan=standard&billing_period=month');
  return sendJourney({
    email: user.email,
    subject,
    html: shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>You have used ${used} of ${allowance} peer requests this year.</p>${ctaButton(upgrade, 'Expand my network')}`, user.email),
    text: `${subject}\n${used} of ${allowance}\n${upgrade}`,
    key: `peer-allowance:${fromUserId}:${year.getUTCFullYear()}:${used}`,
  });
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

export async function sendFreeOnboarding(user, now = new Date()) {
  if (!user?.email) return false;
  const created = new Date(user.createdAt || now).getTime();
  const age = now.getTime() - created;
  const current = [
    ['now', 0],
    ['day2', 2 * DAY],
    ['day4', 4 * DAY],
    ['day7', 7 * DAY],
    ['day14', 14 * DAY],
  ].filter(([, wait]) => age >= wait).pop();
  if (!current) return false;
  const id = current[0];
  const key = `onboarding:${user._id}:${id}`;
  if (await EmailDelivery.exists({ idempotency_key: key })) return false;
  if (await Subscription.exists({ user_id: user._id, status: 'free_trial' })) return false;
  if (await CheckoutIntent.exists({ user_id: user._id, status: 'open' })) return false;
  if (id === 'day2' && !(await profileStillOpen(user))) return false;
  const home = absoluteAppUrl(user.role === 'client' ? '/client-dashboard' : '/dashboard');
  let link = home;
  if (id === 'day7' || id === 'day14') {
    const calls = user.role === 'client' ? 0 : await ProfessionalCall.countDocuments({ user_id: String(user._id) });
    const visits = user.role === 'client' ? await WorkspaceAppointment.countDocuments({ user_id: user._id }) : 0;
    const emailed = /^[a-z_]+$/.test(String(user.acquisition?.tier || '')) ? user.acquisition.tier : '';
    const emailedPeriod = user.acquisition?.billing_period === 'year' ? 'year' : 'month';
    const proPlan = emailed || (calls > 0 ? 'enterprise' : 'standard');
    const clientTier = emailed || (visits > 0 ? 'premium' : 'plus');
    link = absoluteAppUrl(user.role === 'client'
      ? `/client-dashboard/billing?tier=${clientTier}&billing_period=${emailedPeriod}&checkout=1`
      : `/checkout?plan=${proPlan}&billing_period=${emailedPeriod}`);
  }
  const subject = {
    now: 'Welcome to Nesti. Your next chapter starts here',
    day2: 'Better connections start with a better profile',
    day4: 'Your next connection starts here',
    day7: 'Your free membership is only the beginning',
    day14: 'We found a Nesti membership worth exploring',
  }[id];
  return sendJourney({
    email: user.email,
    subject,
    html: shell(subject, `<p>Hi ${safeName(user.first_name)},</p><p>${{ now: 'Welcome to Nesti. Complete your profile so the right people can find you.', day2: 'A complete profile leads to better connections.', day4: 'Your next connection is waiting on Nesti.', day7: 'Your free membership is only the beginning. A paid membership opens more of Nesti.', day14: 'Based on how you use Nesti, here is a membership worth exploring.' }[id]}</p>${ctaButton(link, id === 'now' || id === 'day2' ? 'Complete my profile' : id === 'day4' ? 'Open Nesti' : 'Explore memberships')}`, user.email),
    text: `${subject}\n${link}`,
    key,
    skipCap: id === 'now',
  });
}

export async function sendFreeOnboardingBatch(now = new Date()) {
  const users = await User.find({
    createdAt: { $gte: new Date(now.getTime() - FREE_ONBOARDING_MS) },
    is_active: { $ne: false },
    role: { $ne: 'admin' },
  }).sort({ createdAt: -1 }).select('email first_name role createdAt acquisition').limit(300);
  let sent = 0;
  for (const user of users) {
    if (await sendFreeOnboarding(user, now)) sent += 1;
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
    if (await sendBlockReason({ email, userId: enrollment.user_id || null })) continue;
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

export async function runCampaignLifecycle(now = new Date()) {
  const enrolled = await safeLifecycleStep('Acquisition enrollment', () => enrollAcquisitionBatch());
  const recovery = await safeLifecycleStep('Checkout recovery', () => sendCheckoutRecovery(now));
  const trials = await safeLifecycleStep('Trial sequence', () => sendProfessionalTrialSequence(now));
  const inactive = await safeLifecycleStep('Inactive recovery', () => sendInactiveRecovery(now));
  const paid = await safeLifecycleStep('Paid onboarding', () => sendPaidOnboarding(now));
  const reports = await safeLifecycleStep('Monthly reports', () => sendMonthlyReports(now));
  const onboarding = await safeLifecycleStep('Free onboarding', () => sendFreeOnboardingBatch(now));
  const signupRecovery = await safeLifecycleStep('Signup recovery', () => sendSignupRecovery(now));
  const followups = await safeLifecycleStep('Click follow-up', () => sendClickFollowup(now));
  const { backfillPaymentAttribution } = await import('./campaignJourney.js');
  const attributed = await backfillPaymentAttribution().catch(() => 0);
  if (enrolled || recovery || trials || inactive || paid || reports || onboarding || signupRecovery || followups || attributed) {
    logger.info('Campaign lifecycle tick', { enrolled, recovery, trials, inactive, paid, reports, onboarding, signupRecovery, followups, attributed });
  }
  return { enrolled, recovery, trials, inactive, paid, reports, onboarding, signupRecovery, followups, attributed };
}
