import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CampaignRenewalState from '../../models/CampaignRenewalState.js';
import { BILLING_PLANS } from '../billing/plans.js';
import { CLIENT_PLANS } from '../client/plans.js';
import { renewalSteps } from '../campaign/renewal/renewalTemplates.js';

const DAY = 24 * 60 * 60 * 1000;
const PAID = ['active', 'trialing', 'past_due', 'unpaid'];

const STATUS_LABELS = {
  free_trial: 'Free trial',
  trialing: 'Free trial',
  active: 'Active',
  past_due: 'Past due',
  unpaid: 'Past due',
  canceled: 'Cancelled',
  cancelled: 'Cancelled',
  expired: 'Expired',
  incomplete: 'Incomplete',
  incomplete_expired: 'Expired',
};

const TRIAL_STEP_LABELS = { day0: 'Day 0', start: 'Day 0', day1: 'Day 1', day2: 'Day 2', day3: 'Day 3', ending: 'Day 3', ended: 'Trial ended' };
const PROFILE_STEP_LABELS = { now: 'Day 0', day2: 'Day 2', day4: 'Day 4', day7: 'Day 7', day10: 'Day 10', day14: 'Day 14', day21: 'Day 21', day30: 'Day 30' };
const PAID_STEP_LABELS = { now: 'Welcome', day3: 'Day 3', day7: 'Day 7' };
const RENEWAL_KEY_STEPS = { '7d': 'renewal_upcoming_7d', '1d': 'renewal_upcoming_1d', trialwb: 'trial_winback', expired: 'renewal_expired', winback: 'cancellation_winback', pastdue: 'renewal_past_due', past_due: 'renewal_past_due' };
const ROLE_NAMES = { realtors: 'Agents campaign', mortgage_brokers: 'Brokers campaign', lawyers: 'Lawyers campaign', clients: 'Clients campaign' };

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function time(value) {
  const t = value ? new Date(value).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

function renewalLabel(stepId) {
  const step = renewalSteps().find((item) => item.id === stepId);
  if (step?.label) return step.label;
  if (String(stepId || '').includes('upgrade')) return 'Upgrade offer';
  return stepId ? String(stepId).replaceAll('_', ' ') : '';
}

function planName(key, client) {
  const value = String(key || '').toLowerCase();
  if (client) {
    const hit = Object.values(CLIENT_PLANS).find((plan) => plan.tier === value || plan.plan_key === value);
    return hit?.name || (value ? value.replaceAll('_', ' ') : '');
  }
  return BILLING_PLANS[value]?.name || (value ? value.replaceAll('_', ' ') : '');
}

function planAmount(key, period, client) {
  const value = String(key || '').toLowerCase();
  const plan = client
    ? Object.values(CLIENT_PLANS).find((item) => item.tier === value || item.plan_key === value)
    : BILLING_PLANS[value];
  if (!plan) return null;
  return period === 'year' || period === 'annual' ? plan.annual_amount : plan.amount;
}

function deliveryInfo(row) {
  const key = String(row.idempotency_key || '');
  const parts = key.split(':');
  if (row.source === 'trial_ending' || row.source === 'trial_ended' || key.startsWith('trial-')) {
    const step = row.source === 'trial_ended' || key.startsWith('trial-ended-') ? 'ended' : row.source === 'trial_ending' ? 'ending' : (key.split('-')[2] || '');
    return { group: 'trial_sequence', name: 'Free trial conversion', step, step_label: TRIAL_STEP_LABELS[step] || step };
  }
  if (key.startsWith('onboarding:')) {
    const step = parts[2] || '';
    return { group: 'free_profile', name: 'Free profile conversion', step, step_label: PROFILE_STEP_LABELS[step] || step };
  }
  if (key.startsWith('paid-onboarding:')) {
    const step = parts[2] || '';
    return { group: 'paid_onboarding', name: 'Paid onboarding', step, step_label: PAID_STEP_LABELS[step] || step };
  }
  if (key.startsWith('renewal:')) {
    const raw = parts[1] || '';
    const step = RENEWAL_KEY_STEPS[raw] || raw;
    return { group: 'subscription_renewal', name: 'Subscription renewal', step, step_label: renewalLabel(step) };
  }
  if (key.startsWith('weekly:')) {
    const step = parts[1] === 'founder' ? 'monthly_founder' : parts[1] || '';
    return { group: 'weekly_marketing', name: 'Weekly & founder emails', step, step_label: step === 'monthly_founder' ? 'Monthly founder email' : step.replaceAll('_', ' ') };
  }
  if (key.startsWith('campaign:')) {
    const role = parts[1] || '';
    return { group: role, name: ROLE_NAMES[role] || role.replaceAll('_', ' '), step: parts[2] || '', step_label: parts[2] ? 'Step ' + String(parts[2]).replace(/^d/i, '') : '', role: true };
  }
  return null;
}

function describe(row, fallback) {
  return row
    ? { key: row.info.group, name: row.info.name, step: row.info.step, step_label: row.info.step_label, last_email_at: row.sent_at || row.createdAt || null, last_email_status: row.status || '' }
    : fallback;
}

function roleCampaign(row) {
  const role = String(row.campaign_key || '');
  const step = Number(row.step_index || 0) + 1;
  const active = ['active', 'paused'].includes(String(row.status || ''));
  const reason = row.stop_reason ? ' (' + String(row.stop_reason).replaceAll('_', ' ') + ')' : '';
  return {
    key: role,
    name: ROLE_NAMES[role] || role.replaceAll('_', ' '),
    step: String(step),
    step_label: 'Step ' + step,
    last_email_at: null,
    last_email_status: '',
    state: active ? (row.status === 'paused' ? 'Role campaign paused' : 'Role campaign active') : 'Role campaign ' + (row.status || 'stopped') + reason,
    next_send_at: active ? (row.next_send_at || null) : null,
  };
}

function pickCampaign({ pro, client, user, deliveries, enrollments, renewal, now }) {
  const paidSub = [pro, client].find((sub) => sub && PAID.includes(String(sub.status || '')));
  const trialEnd = pro?.trial_end || (user.role === 'client' ? user.client_trial_ends_at : null);
  const trialOpen = !paidSub && ((pro && pro.status === 'free_trial' && time(pro.trial_end) > now) || (user.role === 'client' && time(user.client_trial_ends_at) > now));
  const latest = (group) => deliveries.find((row) => row.info.group === group) || null;
  if (trialOpen) {
    return { ...describe(latest('trial_sequence'), { key: 'trial_sequence', name: 'Free trial conversion', step: '', step_label: 'No trial email sent yet', last_email_at: null }), state: 'In trial' };
  }
  if (paidSub) {
    const paid = latest('paid_onboarding');
    const renewalMail = latest('subscription_renewal');
    if (paid && (!renewalMail || time(paid.createdAt) > time(renewalMail.createdAt)) && now - time(paid.createdAt) <= 8 * DAY) {
      return { ...describe(paid), state: 'Paid plan' };
    }
    const step = renewalMail?.info.step || renewal?.last_step || '';
    return {
      key: 'subscription_renewal',
      name: 'Subscription renewal',
      step,
      step_label: step ? renewalLabel(step) : 'No renewal email sent yet',
      last_email_at: renewalMail ? (renewalMail.sent_at || renewalMail.createdAt) : null,
      last_email_status: renewalMail?.status || '',
      state: 'Paid plan',
    };
  }
  const winback = latest('subscription_renewal');
  const profile = latest('free_profile');
  const activeRole = enrollments.find((row) => ['active', 'paused'].includes(String(row.status || ''))) || null;
  if (activeRole) return roleCampaign(activeRole);
  if (profile && (!winback || time(profile.createdAt) > time(winback.createdAt))) {
    return { ...describe(profile), state: 'Free account' };
  }
  if (winback || renewal?.last_step) {
    const step = winback?.info.step || renewal?.last_step || '';
    return {
      key: 'subscription_renewal',
      name: 'Subscription renewal',
      step,
      step_label: renewalLabel(step),
      last_email_at: winback ? (winback.sent_at || winback.createdAt) : null,
      last_email_status: winback?.status || '',
      state: trialEnd ? 'Trial ended' : 'Free account',
    };
  }
  if (enrollments[0]) return roleCampaign(enrollments[0]);
  return { key: '', name: 'None', step: '', step_label: '', state: '' };
}

export async function loadLeadSubscription(row) {
  const email = String(row?.email || '').trim().toLowerCase();
  const select = 'email role createdAt client_trial_started_at client_trial_ends_at';
  let user = row?.user_id ? await User.findById(row.user_id).select(select).lean() : null;
  if (!user && email) user = await User.findOne({ email }).collation({ locale: 'en', strength: 2 }).select(select).lean();
  if (!user) return null;
  const address = String(user.email || email).trim().toLowerCase();
  const rx = new RegExp('^\\s*' + escapeRegex(address) + '\\s*$', 'i');
  const [pro, client, payments, deliveries, enrollments, renewal] = await Promise.all([
    Subscription.findOne({ user_id: user._id }).sort({ updatedAt: -1 }).lean(),
    ClientSubscription.findOne({ user_id: user._id }).sort({ updatedAt: -1 }).lean(),
    SubscriptionPayment.find({ user_id: user._id, purchase_type: { $ne: 'storefront_template' } }).select('amount_cents currency plan_key billing_period billing_reason paid_at refunded_cents audience').sort({ paid_at: -1 }).limit(20).lean(),
    EmailDelivery.find({ recipient: rx, source: { $in: ['campaign', 'campaign_journey', 'trial_ending', 'trial_ended'] } }).select('idempotency_key source status sent_at createdAt').sort({ createdAt: -1 }).limit(60).lean(),
    EmailCampaignEnrollment.find({ email: rx }).select('campaign_key status stop_reason step_index next_send_at updatedAt').sort({ updatedAt: -1 }).lean(),
    CampaignRenewalState.findOne({ user_id: user._id }).select('current_stage last_step last_status last_tier transitioned_at').lean(),
  ]);
  const now = Date.now();
  const proPaid = pro && PAID.includes(String(pro.status || ''));
  const clientPaid = client && PAID.includes(String(client.status || ''));
  const clientPlan = Boolean(client && (!pro || (clientPaid && !proPaid) || (user.role === 'client' && !proPaid)));
  const sub = clientPlan ? client : (pro || client);
  const status = String(sub?.status || '');
  const paid = PAID.includes(status);
  const period = String(sub?.billing_period || '');
  const planKey = clientPlan ? String(sub?.tier || '') : String(sub?.plan_key || '');
  const trialStart = clientPlan ? (user.client_trial_started_at || null) : (pro?.trial_start || null);
  const trialEnd = clientPlan ? (user.client_trial_ends_at || null) : (pro?.trial_end || null);
  const trialOpen = status === 'free_trial' && time(trialEnd) > now;
  let statusLabel = STATUS_LABELS[status] || (status ? status.replaceAll('_', ' ') : 'No subscription');
  if (status === 'free_trial' && !trialOpen) statusLabel = 'Trial ended';
  if (paid && sub?.cancel_at_period_end) statusLabel = 'Cancelled at period end';
  const lastPaid = payments.find((p) => Number(p.amount_cents) > 0) || null;
  const amount = paid ? (lastPaid ? Number(lastPaid.amount_cents) : planAmount(planKey, period, clientPlan)) : null;
  const withInfo = deliveries.map((d) => ({ ...d, info: deliveryInfo(d) })).filter((d) => d.info);
  const campaign = pickCampaign({ pro, client, user, deliveries: withInfo, enrollments, renewal, now });
  return {
    account_created_at: user.createdAt || null,
    account_role: String(user.role || ''),
    audience: clientPlan ? 'client' : 'professional',
    plan_key: planKey,
    plan_name: sub ? planName(planKey, clientPlan) : '',
    status,
    status_label: statusLabel,
    billing_period: period,
    trial_start: trialStart,
    trial_end: trialEnd,
    trial_open: Boolean(trialOpen),
    current_period_end: paid ? (sub?.current_period_end || null) : null,
    cancel_at_period_end: Boolean(sub?.cancel_at_period_end),
    amount_cents: amount,
    currency: 'usd',
    payments: payments.map((p) => ({
      id: String(p._id),
      paid_at: p.paid_at || null,
      amount_cents: Number(p.amount_cents) || 0,
      refunded_cents: Number(p.refunded_cents) || 0,
      currency: String(p.currency || 'usd'),
      plan_name: planName(p.plan_key, p.audience === 'client'),
      billing_period: String(p.billing_period || ''),
      reason: String(p.billing_reason || ''),
    })),
    campaign,
  };
}
