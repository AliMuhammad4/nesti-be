import crypto from 'crypto';
import User from '../../../models/User.js';
import Subscription from '../../../models/Subscription.js';
import ClientSubscription from '../../../models/ClientSubscription.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignRenewalConfig from '../../../models/CampaignRenewalConfig.js';
import CampaignRenewalState from '../../../models/CampaignRenewalState.js';
import { canonicalClientTier } from '../../client/plans.js';
import {
  ACTIVE_PAID_STATUS,
  DAY,
  EXPIRED_STATUSES,
  PAST_DUE_STATUSES,
  RENEWAL_CAMPAIGN_KEY,
  STEP_FROM_KEY,
  STEP_PHASE,
  TRIAL_KINDS,
  phaseMetaFor,
} from './renewalConstants.js';
import { reminderSwitches, renewalStatusOf, trialWinbackDays } from './renewalConfig.js';
import { prefixRange } from '../deliveryKeyRange.js';
import { isSignedUpAccount, isUserSuspendedOrBlocked } from './renewalAccountGuard.js';

export function billingPathFor(audience) {
  return audience === 'client' ? '/client-dashboard/billing' : '/billing';
}

export function periodTag(end) {
  const date = new Date(end);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

export function daysLeftUntil(end, now = new Date()) {
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(endMs)) return null;
  return Math.ceil((endMs - now.getTime()) / DAY);
}

export function renewalDedupeKey(step, audience, userId, tag) {
  return `renewal:${step}:${audience}:${userId}:${tag}`;
}

export function legacyRenewalMonthKey(key) {
  const parts = String(key || '').split(':');
  if (parts[0] !== 'renewal' || parts.length < 5 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[4])) return '';
  parts[4] = parts[4].slice(0, 7);
  return parts.join(':');
}

export async function renewalWinbackDelivered(audienceKey, userId, tag) {
  const key = renewalDedupeKey('winback', audienceKey, userId, tag);
  const legacy = legacyRenewalMonthKey(key);
  const keys = legacy ? [key, legacy] : [key];
  return Boolean(await EmailDelivery.exists({ idempotency_key: { $in: keys }, status: { $in: ['queued', 'sending', 'sent'] } }));
}

export function renewalPeriodTag(entry, fallback = '') {
  const tagged = entry?.expires_at ? periodTag(entry.expires_at) : '';
  return tagged || String(fallback || entry?.subscription_id || 'undated');
}

async function renewalEmailForUser(userId) {
  const user = await User.findById(userId).select('email').lean();
  return String(user?.email || '').trim().toLowerCase();
}

export async function renewalAnyWinbackDelivered(userId) {
  if (!userId) return false;
  const email = await renewalEmailForUser(userId);
  if (!email) return false;
  return Boolean(await EmailDelivery.exists({
    recipient: email,
    ...prefixRange('renewal:winback:'),
    status: { $in: ['queued', 'sending', 'sent'] },
  }));
}

export async function renewalExpiredDelivered(audienceKey, userId, tag) {
  const key = renewalDedupeKey('expired', audienceKey, userId, tag);
  const legacy = legacyRenewalMonthKey(key);
  const keys = legacy ? [key, legacy] : [key];
  return Boolean(await EmailDelivery.exists({ idempotency_key: { $in: keys }, status: { $in: ['queued', 'sending', 'sent'] } }));
}

export async function renewalAnyExpiredDelivered(userId) {
  if (!userId) return false;
  const email = await renewalEmailForUser(userId);
  if (!email) return false;
  return Boolean(await EmailDelivery.exists({
    recipient: email,
    ...prefixRange('renewal:expired:'),
    status: { $in: ['queued', 'sending', 'sent'] },
  }));
}

export function winbackDelayPassed(entry, cfg, now = new Date()) {
  if (!entry || entry.kind !== 'expired' || cfg?.winback_enabled === false) return false;
  const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
  if (!endedMs) return true;
  return now.getTime() - endedMs >= Number(cfg?.winback_days || 14) * DAY;
}

export function renewalCycle(period) {
  const tag = String(period || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(tag)) return Number(tag.replace(/-/g, ''));
  if (/^\d+$/.test(tag)) return Number(tag);
  if (!tag) return 0;
  return parseInt(crypto.createHash('sha1').update(tag).digest('hex').slice(0, 8), 16);
}

export function parseRenewalDeliveryKey(key) {
  const parts = String(key || '').split(':');
  if (parts[0] !== 'renewal' || !STEP_FROM_KEY[parts[1]]) return null;
  return {
    campaign_id: RENEWAL_CAMPAIGN_KEY,
    step_id: STEP_FROM_KEY[parts[1]],
    step: parts[1],
    audience: parts[2] === 'client' ? 'client' : 'professional',
    user_id: parts[3] || '',
    period: parts[4] || '',
    variant: 'a',
    cycle: renewalCycle(parts[4]),
    email: '',
  };
}

export function isRenewalDelivery(delivery) {
  return delivery?.source === 'campaign_journey' && String(delivery?.idempotency_key || '').startsWith('renewal:');
}

const PAID_EXPIRED_PLANS = new Set(['standard', 'enterprise', 'plus', 'premium', 'pro']);

export function membershipEndAt(sub) {
  const raw = sub?.current_period_end || sub?.last_period_end || null;
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function paidHistory(sub) {
  if (!sub) return false;
  if (sub.stripe_subscription_id) return true;
  if (sub.last_period_end) return true;
  if (sub.last_purchase?.plan_key || sub.last_purchase?.tier) return true;
  const status = String(sub.status || '');
  if (status === 'free_trial' || status === 'trialing') return false;
  if (sub.current_period_end) return true;
  const billing = String(sub.billing_period || '');
  if (billing === 'month' || billing === 'year') return true;
  const plan = String(sub.plan_key || sub.tier || '').toLowerCase();
  return EXPIRED_STATUSES.includes(status) && PAID_EXPIRED_PLANS.has(plan);
}

export function isPaidRenewalMail(key) {
  const text = String(key || '');
  if (!text.startsWith('renewal:')) return false;
  if (text.includes(':free_to_basic:') || text.includes(':trialwb:')) return false;
  const step = text.split(':')[1] || '';
  return ['expired', 'winback', '7d', '1d', 'past_due', 'cancel_feedback', 'upgrade', 'upgrade_pro_standard', 'upgrade_pro_enterprise', 'upgrade_client'].includes(step);
}

export function upgradeStepFor(entry) {
  if (!entry || entry.cancel_at_period_end) return null;
  const tier = String(entry.tier || '').toLowerCase();
  if (entry.audience === 'professional') {
    if (tier === 'basic') return 'pro_upgrade_basic_to_standard';
    if (tier === 'standard') return 'pro_upgrade_standard_to_enterprise';
    return null;
  }
  if (entry.audience === 'client') {
    if (['essential', 'basic', 'plus', 'standard'].includes(tier)) return 'client_upgrade';
    return null;
  }
  return null;
}

export function classifyPaidMembership({ audience, sub, now = new Date(), includePastDue = false, includeUpgrades = false }) {
  if (!sub) return null;
  const status = String(sub.status || '');
  if (status === 'trialing' || status === 'free_trial') return null;
  if (status === 'incomplete') return null;
  if (PAST_DUE_STATUSES.includes(status) && !includePastDue) return null;
  const end = membershipEndAt(sub);
  const endMs = end ? end.getTime() : null;
  const tier = audience === 'client' ? (canonicalClientTier(sub.tier) || String(sub.tier || '')) : String(sub.plan_key || '');
  const billingPeriod = String(sub.billing_period || sub.last_purchase?.billing_period || '');
  const cancelAtEnd = Boolean(sub.cancel_at_period_end);
  const base = {
    audience,
    status,
    tier: tier || String(sub.last_purchase?.plan_key || sub.last_purchase?.tier || ''),
    billing_period: billingPeriod,
    cancel_at_period_end: cancelAtEnd,
    expires_at: end,
    subscription_id: String(sub.stripe_subscription_id || sub._id || ''),
    paid: paidHistory(sub),
  };
  if (!base.paid) return null;
  if (PAST_DUE_STATUSES.includes(status)) {
    return { ...base, kind: 'past_due', days_left: end ? daysLeftUntil(end, now) : 0 };
  }
  if (status === ACTIVE_PAID_STATUS && endMs && endMs > now.getTime()) {
    const left = daysLeftUntil(end, now);
    if (left != null && left <= 7 && left >= 0) {
      return { ...base, kind: 'renewing', days_left: left };
    }
    if (includeUpgrades && upgradeStepFor(base)) {
      return { ...base, kind: 'active_upgrade', days_left: left };
    }
    if (includeUpgrades) {
      return { ...base, kind: 'active_paid', days_left: left };
    }
    return null;
  }
  if (endMs && endMs <= now.getTime() && (status === ACTIVE_PAID_STATUS || EXPIRED_STATUSES.includes(status))) {
    return { ...base, kind: 'expired', days_left: daysLeftUntil(end, now) };
  }
  if (!endMs && EXPIRED_STATUSES.includes(status)) {
    return { ...base, kind: 'expired', days_left: null };
  }
  return null;
}

export function paidRenewalFilter(now = new Date(), { includeAllPhases = false, sendWindow = false } = {}) {
  const horizon = new Date(now.getTime() + 7 * DAY);
  const branches = [
    { status: ACTIVE_PAID_STATUS, current_period_end: { $lte: horizon } },
    { status: { $in: EXPIRED_STATUSES }, current_period_end: { $lte: now } },
  ];
  if (includeAllPhases || sendWindow) {
    branches.push({ status: { $in: PAST_DUE_STATUSES } });
  }
  if (includeAllPhases) {
    branches.push({ status: ACTIVE_PAID_STATUS, current_period_end: { $gt: horizon } });
  } else if (sendWindow) {
    branches.push({ status: ACTIVE_PAID_STATUS, current_period_end: { $gt: horizon }, plan_key: { $in: ['basic', 'standard'] } });
    branches.push({ status: ACTIVE_PAID_STATUS, current_period_end: { $gt: horizon }, tier: { $in: ['essential', 'basic', 'plus', 'standard'] } });
  }
  return {
    stripe_subscription_id: { $exists: true, $nin: [null, ''] },
    $or: branches,
  };
}

function preferredAudiences(user) {
  return user?.role === 'client' ? ['client', 'professional'] : ['professional', 'client'];
}

export function resolvePaidMembership(user, proSub, clientSub, now = new Date(), options = {}) {
  for (const audience of preferredAudiences(user)) {
    const entry = classifyPaidMembership({
      audience,
      sub: audience === 'client' ? clientSub : proSub,
      now,
      includePastDue: Boolean(options.includePastDue || options.includeAllPhases),
      includeUpgrades: Boolean(options.includeUpgrades || options.includeAllPhases),
    });
    if (entry) return entry;
  }
  return null;
}

export function classifyTrialMembership({ audience, user, sub, now = new Date() }) {
  let start = null;
  let end = null;
  let status = '';
  if (audience === 'client') {
    if (sub?.stripe_subscription_id || String(sub?.status || '') === 'canceled' || user?.role !== 'client' || !user?.client_trial_ends_at) return null;
    start = user.client_trial_started_at || null;
    end = user.client_trial_ends_at;
    status = 'client_trial';
  } else {
    if (!sub?.trial_end || paidHistory(sub)) return null;
    if (!['free_trial', 'trialing', 'expired'].includes(String(sub.status || ''))) return null;
    start = sub.trial_start || null;
    end = sub.trial_end;
    status = String(sub.status || 'free_trial');
  }
  const endDate = new Date(end);
  if (Number.isNaN(endDate.getTime())) return null;
  const left = daysLeftUntil(endDate, now);
  const base = {
    audience,
    status,
    tier: 'trial',
    billing_period: '',
    cancel_at_period_end: false,
    expires_at: endDate,
    trial_started_at: start ? new Date(start) : null,
    subscription_id: '',
    paid: false,
    days_left: left,
  };
  if (endDate.getTime() > now.getTime()) {
    return left != null && left <= 7 ? { ...base, kind: 'trial_active' } : null;
  }
  return { ...base, kind: 'trial_ended' };
}

export function resolveRenewalMembership(user, proSub, clientSub, now = new Date(), options = {}) {
  const paid = resolvePaidMembership(user, proSub, clientSub, now, options);
  if (paid) return paid;
  const trialAudiences = user?.role === 'client' ? ['client'] : preferredAudiences(user);
  for (const audience of trialAudiences) {
    const entry = classifyTrialMembership({ audience, user, sub: audience === 'client' ? clientSub : proSub, now });
    if (entry) return entry;
  }
  return null;
}

export function hasPaidPlanRecord(proSub, clientSub) {
  if (paidHistory(proSub) || paidHistory(clientSub)) return true;
  if (proSub && ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(String(proSub.status || ''))) return true;
  return Boolean(clientSub && ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(String(clientSub.status || '')));
}

export function phaseForEntry(entry, stepId = '') {
  if (entry) {
    if (entry.kind === 'active_upgrade') return phaseMetaFor(3);
    if (entry.kind === 'active_paid') return { phase: 0, key: '', label: 'Active paid' };
    if (entry.kind === 'expired') return phaseMetaFor(2);
    return phaseMetaFor(1);
  }
  if (stepId) return phaseMetaFor(stepId);
  return phaseMetaFor(1);
}


export function pendingRenewalStep(stepId, lastStep) {
  if (!stepId) return null;
  return lastStep && lastStep === stepId ? null : stepId;
}

function torontoWeekday(date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', weekday: 'short' }).format(date);
}

export function oneDayReminderDue(entry, now = new Date()) {
  const left = Number(entry?.days_left);
  if (left === 0 || left === 1) return true;
  if (torontoWeekday(now) !== 'Fri' || !entry?.expires_at) return false;
  const end = new Date(entry.expires_at);
  const reminderDay = new Date(end.getTime() - DAY);
  const day = torontoWeekday(reminderDay);
  return day === 'Sat' || day === 'Sun';
}

export function nextRenewalAction(entry, cfg, now = new Date()) {
  if (!entry) return null;
  const switches = reminderSwitches(cfg);
  if (entry.kind === 'past_due') {
    return cfg?.past_due_enabled === false ? null : 'renewal_past_due';
  }
  if (entry.kind === 'renewing') {
    if (switches.seven && entry.days_left <= 7 && entry.days_left >= 5) return 'renewal_upcoming_7d';
    if (switches.one && oneDayReminderDue(entry, now)) return 'renewal_upcoming_1d';
    return null;
  }
  if (entry.kind === 'expired') {
    const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
    const expiredSent = Boolean(entry.expired_sent || entry.last_step === 'renewal_expired');
    if (!endedMs) {
      if (!expiredSent) return 'renewal_expired';
      return cfg?.winback_enabled === false ? null : 'cancellation_winback';
    }
    const elapsed = now.getTime() - endedMs;
    if (elapsed < DAY) return null;
    if (!expiredSent) return 'renewal_expired';
    const winbackMs = Number(cfg?.winback_days || 14) * DAY;
    if (cfg?.winback_enabled !== false && elapsed >= winbackMs) return 'cancellation_winback';
    if (cfg?.cancellation_feedback_enabled === true && (entry.status === 'canceled' || entry.cancel_at_period_end)) {
      return 'cancellation_feedback';
    }
    return null;
  }
  if (entry.kind === 'trial_ended') {
    if (cfg?.trial_winback_enabled === false) return null;
    const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
    if (!endedMs) return null;
    const cutoffMs = cfg?.trial_cutoff ? new Date(cfg.trial_cutoff).getTime() : NaN;
    if (!Number.isFinite(cutoffMs) || (endedMs < cutoffMs && !entry.display_only)) return null;
    return 'trial_winback';
  }
  if (entry.kind === 'active_upgrade') {
    const step = upgradeStepFor(entry);
    if (!step) return null;
    if (entry.audience === 'professional' && cfg?.pro_upgrades_enabled === false) return null;
    if (entry.audience === 'client' && cfg?.client_upgrades_enabled === false) return null;
    return step;
  }
  return null;
}

export function livePhaseOverride(state, currentKey = '') {
  const override = String(state?.phase_override || '').trim();
  if (!override) return '';
  const from = String(state?.phase_override_from || '').trim();
  if (from && currentKey && from !== currentKey) return '';
  return override;
}

export function applyPhaseOverride(phaseMeta, state) {
  const currentKey = phaseMeta?.key || '';
  const override = livePhaseOverride(state, currentKey);
  if (override === 'phase1') return phaseMetaFor(1);
  if (override === 'phase2') return phaseMetaFor(2);
  if (override === 'phase3') return phaseMetaFor(3);
  return phaseMeta;
}

export function isCurrentPhaseMember(entry, cfg = {}) {
  if (!entry) return false;
  if (entry.phase_override) return true;
  if (entry.kind !== 'trial_ended') return true;
  if (entry.last_step === 'trial_winback' || entry.trial_winback_sent) return true;
  if (entry.display_only) return entry.kind === 'trial_ended';
  const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
  const cutoffMs = cfg?.trial_cutoff ? new Date(cfg.trial_cutoff).getTime() : NaN;
  return Boolean(endedMs) && Number.isFinite(cutoffMs) && endedMs >= cutoffMs;
}

export function trialWinbackDue(entry, cfg, now = new Date()) {
  const endedMs = entry?.expires_at ? new Date(entry.expires_at).getTime() : 0;
  return Boolean(endedMs) && now.getTime() - endedMs >= trialWinbackDays(cfg) * DAY;
}

export function thresholdPassed(stepId, entry, cfg, cutoff) {
  if (!cutoff || !entry?.expires_at) return false;
  const endMs = new Date(entry.expires_at).getTime();
  if (!Number.isFinite(endMs)) return false;
  const cut = new Date(cutoff).getTime();
  if (stepId === 'renewal_upcoming_7d') return endMs - 7 * DAY < cut;
  if (stepId === 'renewal_upcoming_1d') return endMs - 1 * DAY < cut;
  if (stepId === 'renewal_expired') return false;
  if (stepId === 'cancellation_feedback') return endMs + DAY < cut;
  if (stepId === 'cancellation_winback') return endMs + Number(cfg?.winback_days || 14) * DAY < cut;
  if (stepId === 'trial_winback') return endMs + trialWinbackDays(cfg) * DAY < cut;
  return false;
}

export async function loadMembershipForUser(userId, options = { includeAllPhases: true }) {
  const [user, pro, client] = await Promise.all([
    User.findById(userId).select('email first_name last_name role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at').lean(),
    Subscription.findOne({ user_id: userId }).lean(),
    ClientSubscription.findOne({ user_id: userId }).lean(),
  ]);
  if (!isSignedUpAccount(user)) return null;
  const entry = resolveRenewalMembership(user, pro, client, new Date(), options);
  if (entry) return { user, audience: entry.audience, sub: entry.audience === 'client' ? client : pro, entry, pro, client };
  const audience = user.role === 'client' ? 'client' : 'professional';
  return { user, audience, sub: audience === 'client' ? client : pro, entry: null, pro, client };
}

export async function pendingRenewalCount() {
  return EmailDelivery.countDocuments({
    source: 'campaign_journey',
    status: { $in: ['queued', 'sending'] },
    ...prefixRange('renewal:'),
  });
}

export async function cancelPendingRenewalEmails({ reason = 'The renewal campaign was stopped.', now = new Date() } = {}) {
  const result = await EmailDelivery.updateMany(
    {
      source: 'campaign_journey',
      status: 'queued',
      ...prefixRange('renewal:'),
    },
    { $set: { status: 'failed', last_error: reason, lease_until: null, settled_at: now } },
  );
  return Number(result?.modifiedCount || result?.nModified || 0);
}

export async function reconcilePaidMembership({ userId, email = '', audience = 'professional', sub = null, now = new Date() } = {}) {
  if (!userId) return { updated: false, cancelled: 0 };
  const entry = classifyPaidMembership({ audience, sub, now, includePastDue: true, includeUpgrades: true });
  const active = String(sub?.status || '') === ACTIVE_PAID_STATUS && sub?.current_period_end && new Date(sub.current_period_end).getTime() > now.getTime();
  const idText = String(userId).replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const cancelRegex = new RegExp('^renewal:(expired|winback|trialwb|past_due|cancel_feedback):[^:]+:' + idText + ':');
  let cancelled = 0;
  if (active) {
    const res = await EmailDelivery.updateMany(
      {
        source: 'campaign_journey',
        status: { $in: ['queued', 'sending'] },
        idempotency_key: cancelRegex,
      },
      { $set: { status: 'failed', last_error: 'Membership is active again.', lease_until: null, settled_at: now } },
    ).catch(() => ({ modifiedCount: 0 }));
    cancelled = Number(res?.modifiedCount || res?.nModified || 0);
  }
  const tier = audience === 'client' ? (canonicalClientTier(sub?.tier) || String(sub?.tier || '')) : String(sub?.plan_key || '');
  const stage = entry ? entry.kind : (active ? 'active' : String(sub?.status || ''));
  await CampaignRenewalState.findOneAndUpdate(
    { user_id: userId },
    {
      $set: {
        email: String(email || '').toLowerCase(),
        audience,
        last_status: String(sub?.status || ''),
        last_tier: tier,
        last_cancel_at_period_end: Boolean(sub?.cancel_at_period_end),
        current_stage: stage,
        subscription_id: String(sub?.stripe_subscription_id || ''),
        paid_period_end: sub?.current_period_end ? new Date(sub.current_period_end) : null,
        last_paid_plan: tier,
        last_billing_period: String(sub?.billing_period || ''),
        exited_at: null,
        transitioned_at: now,
      },
    },
    { upsert: true },
  ).catch(() => null);
  return { updated: true, cancelled };
}

export async function renewalDispatchState(delivery, now = new Date()) {
  if (!isRenewalDelivery(delivery)) return { state: '' };
  const parsed = parseRenewalDeliveryKey(delivery.idempotency_key);
  if (!parsed) return { state: 'stale', reason: 'Unrecognized renewal email key.' };
  const cfg = await CampaignRenewalConfig.findOne({ key: RENEWAL_CAMPAIGN_KEY }).lean().catch(() => null);
  const status = renewalStatusOf(cfg || { enabled: true });
  if (status === 'stopped') return { state: 'stopped', reason: 'The renewal campaign is stopped.' };
  if (status === 'paused') return { state: 'paused', reason: 'The renewal campaign is paused.' };
  const loaded = await loadMembershipForUser(parsed.user_id, { includeAllPhases: true });
  if (!isSignedUpAccount(loaded?.user)) return { state: 'stale', reason: 'Renewal emails go only to signed-up accounts.' };
  const accountEmail = String(loaded.user.email || '').trim().toLowerCase();
  const recipient = String(delivery.recipient || '').trim().toLowerCase();
  if (recipient && accountEmail && recipient !== accountEmail) {
    return { state: 'stale', reason: 'Renewal emails go only to the signed-up account.' };
  }
  if (isUserSuspendedOrBlocked(loaded.user)) {
    return { state: 'stopped', reason: 'account_suspended_or_blocked' };
  }
  const held = await CampaignRenewalState.findOne({ user_id: parsed.user_id }).select('hold last_step').lean();
  if (held?.hold === 'stopped') return { state: 'stopped', reason: 'Renewal emails are stopped for this contact.' };
  if (held?.hold === 'paused') return { state: 'paused', reason: 'Renewal emails are paused for this contact.' };
  let entry = loaded.entry;
  if (!entry && parsed.step_id === 'trial_winback') {
    const { loadRenewalEntryForUser } = await import('./renewalContacts.js');
    const fallback = await loadRenewalEntryForUser(loaded.user, now);
    if (fallback?.display_only && fallback.kind === 'trial_ended') entry = fallback;
  }
  if (!entry) return { state: 'stale', reason: 'This member is no longer eligible for renewal emails.' };
  entry.last_step = held?.last_step || entry.last_step || '';
  entry.expired_sent = Boolean(
    entry.last_step === 'renewal_expired'
    || await renewalAnyExpiredDelivered(parsed.user_id),
  );
  if (parsed.step_id === 'trial_winback') {
    if (hasPaidPlanRecord(loaded.pro, loaded.client)) return { state: 'stale', reason: 'This member already subscribed to a paid plan.' };
    if (entry.kind !== 'trial_ended') return { state: 'stale', reason: 'This free trial has not ended.' };
    if (cfg?.trial_winback_enabled === false) return { state: 'stale', reason: 'Trial win-back emails are turned off.' };
    if (!trialWinbackDue(entry, cfg || {}, now)) return { state: 'stale', reason: 'The trial win-back delay has not finished.' };
    if (thresholdPassed('trial_winback', entry, cfg || {}, cfg?.trigger_cutoff)) {
      return { state: 'stale', reason: 'This reminder was missed before the campaign started again.' };
    }
    return { state: '', action: 'trial_winback', entry, parsed };
  }
  if (TRIAL_KINDS.includes(entry.kind)) return { state: 'stale', reason: 'This person is on a free trial, not a paid membership.' };
  if (parsed.step_id === 'renewal_past_due') {
    if (entry.kind !== 'past_due') return { state: 'stale', reason: 'Subscription is no longer past due.' };
    if (cfg?.past_due_enabled === false) return { state: 'stale', reason: 'Past due recovery emails are turned off.' };
    return { state: '', action: 'renewal_past_due', entry, parsed };
  }
  if (parsed.step_id === 'pro_upgrade_basic_to_standard' || parsed.step_id === 'pro_upgrade_standard_to_enterprise' || parsed.step_id === 'client_upgrade') {
    if (entry.kind !== 'active_upgrade') return { state: 'stale', reason: 'Member is no longer eligible for this upgrade offer.' };
    if (upgradeStepFor(entry) !== parsed.step_id) return { state: 'stale', reason: 'Member tier changed before upgrade email sent.' };
    if (entry.audience === 'professional' && cfg?.pro_upgrades_enabled === false) return { state: 'stale', reason: 'Professional upgrade emails are turned off.' };
    if (entry.audience === 'client' && cfg?.client_upgrades_enabled === false) return { state: 'stale', reason: 'Client upgrade emails are turned off.' };
    return { state: '', action: parsed.step_id, entry, parsed };
  }
  const expectedPeriod = renewalPeriodTag(entry);
  if (parsed.period && expectedPeriod && parsed.period !== expectedPeriod && parsed.period !== periodTag(entry.expires_at)) {
    return { state: 'stale', reason: 'This renewal email belongs to an earlier paid period.' };
  }
  const action = nextRenewalAction(entry, cfg || {}, now);
  if (parsed.step_id === 'renewal_upcoming_7d' && !(entry.kind === 'renewing' && entry.days_left <= 7 && entry.days_left >= 5)) {
    return { state: 'stale', reason: 'The 7-day reminder window has closed.' };
  }
  if (parsed.step_id === 'renewal_upcoming_1d' && !(entry.kind === 'renewing' && oneDayReminderDue(entry, now))) {
    return { state: 'stale', reason: 'The 1-day reminder window has closed.' };
  }
  if (parsed.step_id === 'renewal_expired' && entry.kind !== 'expired') {
    return { state: 'stale', reason: 'Paid access has not ended.' };
  }
  if (parsed.step_id === 'cancellation_feedback') {
    if (entry.kind !== 'expired') return { state: 'stale', reason: 'This membership is no longer canceled or expired.' };
    if (cfg?.cancellation_feedback_enabled === false) return { state: 'stale', reason: 'Cancellation feedback emails are turned off.' };
  }
  if (parsed.step_id === 'cancellation_winback') {
    if (entry.kind !== 'expired') return { state: 'stale', reason: 'This membership is no longer expired.' };
    if (!winbackDelayPassed(entry, cfg || {}, now)) return { state: 'stale', reason: 'The win-back delay has not finished.' };
    if (cfg?.winback_enabled === false) return { state: 'stale', reason: 'Win-back emails are turned off.' };
    const expiredSent = Boolean(entry.expired_sent || entry.last_step === 'renewal_expired');
    if (!expiredSent) return { state: 'paused', reason: 'Waiting because the expired note has not gone out yet.' };
  }
  if (thresholdPassed(parsed.step_id, entry, cfg || {}, cfg?.trigger_cutoff)) {
    return { state: 'stale', reason: 'This reminder was missed before the campaign started again.' };
  }
  return { state: '', action, entry, parsed };
}
