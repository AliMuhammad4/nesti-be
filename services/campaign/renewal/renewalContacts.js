import mongoose from 'mongoose';
import User from '../../../models/User.js';
import Subscription from '../../../models/Subscription.js';
import ClientSubscription from '../../../models/ClientSubscription.js';
import SubscriptionPayment from '../../../models/SubscriptionPayment.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignEvent from '../../../models/CampaignEvent.js';
import CampaignRenewalState from '../../../models/CampaignRenewalState.js';
import EmailPreference from '../../../models/EmailPreference.js';
import EmailSuppression from '../../../models/EmailSuppression.js';
import EmailCampaignEnrollment from '../../../models/EmailCampaignEnrollment.js';
import ProfessionalProfile from '../../../models/ProfessionalProfile.js';
import { canonicalClientTier } from '../../client/plans.js';
import { clearCampaignStatsCache } from '../campaignStats.js';
import {
  CLIENT_SUB_FIELDS,
  DAY,
  EXPIRED_STATUSES,
  LEGACY_STEPS,
  NO_STRIPE_SUBSCRIPTION,
  PRO_SUB_FIELDS,
  RENEWAL_CAMPAIGN_KEY,
  ROLE_LABELS,
  TRIAL_KINDS,
  phaseMetaFor,
  stepLabelFor,
} from './renewalConstants.js';
import { activeUserFilter, isSignedUpAccount, isUserSuspendedOrBlocked } from './renewalAccountGuard.js';
import { loadContactIdentities } from '../contactIdentity.js';
import { loadSendStatus, renewalSendNote } from '../campaignSendStatus.js';
import { loadRenewalConfig, trialWinbackDays } from './renewalConfig.js';
import { prefixRange } from '../deliveryKeyRange.js';
import {
  daysLeftUntil,
  isPaidRenewalMail,
  membershipEndAt,
  nextRenewalAction,
  isCurrentPhaseMember,
  legacyRenewalMonthKey,
  periodTag,
  renewalDedupeKey,
  pendingRenewalStep,
  hasPaidPlanRecord,
  paidHistory,
  paidRenewalFilter,
  parseRenewalDeliveryKey,
  phaseForEntry,
  resolveRenewalMembership,
  thresholdPassed,
  trialWinbackDue,
} from './renewalMembership.js';
import { legacyUpgradeSteps } from './renewalSentEmails.js';

function shortDay(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString('en-US', { timeZone: 'Asia/Karachi', month: 'short', day: 'numeric' }) : '';
}

const HOLD_LABELS = { paused: 'Paused for this contact', stopped: 'Stopped for this contact' };

function trialWinbackKeys(entry, state) {
  const audience = entry?.audience || state?.audience;
  const key = renewalDedupeKey('trialwb', audience === 'client' ? 'client' : 'pro', entry?.user?._id || state?.user_id, periodTag(entry?.expires_at));
  const legacy = legacyRenewalMonthKey(key);
  return legacy ? [key, legacy] : [key];
}

function trialWinbackLabel(entry, state, statuses) {
  for (const key of trialWinbackKeys(entry, state)) {
    if (!statuses?.has(key)) continue;
    const status = statuses.get(key);
    if (status === 'sent') return 'Trial win-back sent';
    if (status === 'queued' || status === 'sending') return 'Trial win-back queued';
    if (status === 'failed') return 'Trial win-back failed';
    if (status === 'uncertain') return 'Trial win-back uncertain';
    break;
  }
  return 'Trial win-back status unavailable';
}

function trialWinbackStatusMap(deliveries, sentEvents) {
  const statuses = new Map(sentEvents.map((event) => [String(event.detail), 'sent']));
  for (const delivery of deliveries) statuses.set(String(delivery.idempotency_key), delivery.status);
  return statuses;
}

function nurtureStageFor(entry, state, cfg, now, trialWinbackStatuses = null) {
  const { kind, days_left: daysLeft } = entry;
  if (kind === 'past_due') return cfg?.past_due_enabled === false ? 'Payment past due (paused)' : 'Payment recovery queued';
  if (kind === 'active_upgrade') {
    const step = nextRenewalAction(entry, cfg, now);
    if (!step) return 'Active paid member';
    if (state?.last_step === step) return `Upgrade sent · ${stepLabelFor(step)}`;
    return `Phase 3 · ${stepLabelFor(step)}`;
  }
  if (kind === 'active_paid') return 'Active paid member';
  if (kind === 'trial_active') {
    const endDay = shortDay(entry.expires_at);
    return endDay ? `Free trial ends ${endDay}` : 'Free trial active';
  }
  if (kind === 'trial_ended') {
    if (state?.last_step === 'trial_winback') return trialWinbackLabel(entry, state, trialWinbackStatuses);
    if (cfg?.trial_winback_enabled === false) return 'Trial ended';
    const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
    const cutoffMs = cfg?.trial_cutoff ? new Date(cfg.trial_cutoff).getTime() : NaN;
    if (!endedMs || !Number.isFinite(cutoffMs) || (endedMs < cutoffMs && !entry.display_only)) return 'Trial ended before tracking';
    if (trialWinbackDue(entry, cfg, now)) return 'Trial win-back ready';
    const sendDay = shortDay(new Date(endedMs + trialWinbackDays(cfg) * DAY));
    return sendDay ? `Trial win-back on ${sendDay}` : 'Waiting for trial win-back';
  }
  if (kind === 'renewing') {
    if (daysLeft <= 1) return state?.last_step === 'renewal_upcoming_1d' ? '1-day reminder sent' : '1-day reminder ready';
    if (daysLeft <= 7) return state?.last_step === 'renewal_upcoming_7d' ? '7-day reminder sent' : '7-day reminder ready';
    return 'Expiring soon';
  }
  if (kind === 'expired') {
    if (entry.winback_sent || state?.last_step === 'cancellation_winback') return 'Win-back sent';
    const expiredSent = Boolean(entry.expired_sent || state?.last_step === 'renewal_expired');
    const next = nextRenewalAction({ ...entry, expired_sent: expiredSent }, cfg, now);
    if (!expiredSent) return next ? 'Expired note ready' : 'No email due';
    if (next === 'cancellation_winback') return 'Win-back ready';
    if (next === 'cancellation_feedback') return state?.last_step === 'cancellation_feedback' ? 'Feedback email sent' : 'Cancellation feedback ready';
    return 'Expired note sent';
  }
  return 'In renewal flow';
}

export function lastPlanFor({ audience, sub, payment, state } = {}) {
  if (payment?.plan_key) {
    return {
      plan: audience === 'client' ? (canonicalClientTier(payment.plan_key) || payment.plan_key) : payment.plan_key,
      billing_period: payment.billing_period || sub?.billing_period || '',
      paid_at: payment.paid_at || payment.createdAt || null,
      amount: payment.amount_cents ? payment.amount_cents / 100 : null,
      source: 'payment',
    };
  }
  if (sub?.last_purchase?.plan_key || sub?.last_purchase?.tier) {
    const raw = sub.last_purchase.plan_key || sub.last_purchase.tier;
    return {
      plan: audience === 'client' ? (canonicalClientTier(raw) || raw) : raw,
      billing_period: sub.last_purchase.billing_period || sub.billing_period || '',
      paid_at: sub.last_purchase.confirmed_at || sub.last_purchase.paid_at || null,
      amount: Number(sub.last_purchase.amount) > 0 ? Number(sub.last_purchase.amount) / 100 : (sub.last_purchase.amount_cents ? sub.last_purchase.amount_cents / 100 : null),
      source: 'last_purchase',
    };
  }
  if (state?.last_paid_plan) {
    return {
      plan: state.last_paid_plan,
      billing_period: state.last_billing_period || sub?.billing_period || '',
      paid_at: null,
      amount: null,
      source: 'state',
    };
  }
  const subTier = audience === 'client' ? (canonicalClientTier(sub?.tier) || sub?.tier || '') : (sub?.plan_key || '');
  if (sub?.stripe_subscription_id) {
    return { plan: subTier, billing_period: sub?.billing_period || '', paid_at: null, amount: null, source: subTier ? 'subscription' : '' };
  }
  if (paidHistory(sub) && subTier && subTier !== 'trial') {
    return { plan: subTier, billing_period: sub?.billing_period || '', paid_at: null, amount: null, source: 'subscription' };
  }
  return null;
}

export async function loadEligibleRenewalEntries(now = new Date(), { history = false } = {}) {
  const cfgPromise = loadRenewalConfig();
  const paidProPromise = Subscription.find(paidRenewalFilter(now, history ? { includeAllPhases: true } : { sendWindow: true })).select(PRO_SUB_FIELDS).lean().exec();
  const paidClientPromise = ClientSubscription.find(paidRenewalFilter(now, history ? { includeAllPhases: true } : { sendWindow: true })).select(CLIENT_SUB_FIELDS).lean().exec();
  paidProPromise.catch(() => {});
  paidClientPromise.catch(() => {});
  const cfg = await cfgPromise;
  const horizon = new Date(now.getTime() + 7 * DAY);
  const trialFloor = new Date(now.getTime() - (trialWinbackDays(cfg) + 7) * DAY);
  const trialProFilter = {
    ...NO_STRIPE_SUBSCRIPTION,
    status: { $in: ['free_trial', 'trialing', 'expired'] },
    trial_end: history ? { $lte: horizon } : { $lte: horizon, $gte: trialFloor },
  };
  const trialClientUserFilter = {
    ...activeUserFilter(),
    role: 'client',
    client_trial_ends_at: history ? { $lte: horizon } : { $lte: horizon, $gte: trialFloor },
  };

  const expiredPaidFilter = {
    status: { $in: EXPIRED_STATUSES },
    $or: [
      { last_period_end: { $ne: null } },
      { current_period_end: { $lte: now } },
      { 'last_purchase.plan_key': { $nin: [null, ''] } },
      { 'last_purchase.tier': { $nin: [null, ''] } },
      { plan_key: { $in: ['basic', 'standard', 'enterprise'] } },
      { tier: { $in: ['essential', 'plus', 'premium', 'pro', 'standard', 'basic'] } },
    ],
  };

  const [paidProSubs, paidClientSubs, expiredProSubs, expiredClientSubs, trialProSubs, trialClientUsers, paidMail, endedClientsPrefetch, endedClientSubsPrefetch] = await Promise.all([
    paidProPromise,
    paidClientPromise,
    Subscription.find(expiredPaidFilter).select(PRO_SUB_FIELDS).lean(),
    ClientSubscription.find(expiredPaidFilter).select(CLIENT_SUB_FIELDS).lean(),
    Subscription.find(trialProFilter).select(PRO_SUB_FIELDS).lean(),
    User.find(trialClientUserFilter).select('_id').lean(),
    history
      ? EmailDelivery.find({ source: 'campaign_journey', ...prefixRange('renewal:') }).select('recipient idempotency_key').lean()
      : Promise.resolve([]),
    history
      ? User.find({
        ...activeUserFilter(),
        role: 'client',
        client_trial_ends_at: { $lte: now },
      }).select('email first_name last_name phone role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at profile_image createdAt').lean()
      : Promise.resolve([]),
    history
      ? Subscription.find({
        ...NO_STRIPE_SUBSCRIPTION,
        status: { $in: ['free_trial', 'trialing', 'expired'] },
        trial_end: { $lte: now },
      }).select(PRO_SUB_FIELDS).lean()
      : Promise.resolve([]),
  ]);

  const paidMailUsers = new Set();
  for (const delivery of paidMail) {
    if (!isPaidRenewalMail(delivery.idempotency_key)) continue;
    const userId = String(delivery.idempotency_key || '').split(':').find((part) => /^[a-fA-F0-9]{24}$/.test(part));
    if (userId) paidMailUsers.add(userId);
  }

  const userIdSet = new Set();
  for (const s of paidProSubs) if (s.user_id) userIdSet.add(String(s.user_id));
  for (const s of paidClientSubs) if (s.user_id) userIdSet.add(String(s.user_id));
  for (const s of expiredProSubs) if (s.user_id) userIdSet.add(String(s.user_id));
  for (const s of expiredClientSubs) if (s.user_id) userIdSet.add(String(s.user_id));
  for (const s of trialProSubs) if (s.user_id) userIdSet.add(String(s.user_id));
  for (const u of trialClientUsers) if (u._id) userIdSet.add(String(u._id));
  for (const id of paidMailUsers) userIdSet.add(id);

  const userIds = [...userIdSet].filter((id) => mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id);
  if (!userIds.length) return [];

  const endedClientPrefetchIds = endedClientsPrefetch.map((user) => user._id).filter(Boolean);
  const endedSubPrefetchIds = endedClientSubsPrefetch.map((sub) => sub.user_id).filter(Boolean);
  const [users, allProSubs, allClientSubs, extraSubsPrefetch, endedClientUsersPrefetch, endedClientPaidPrefetch] = await Promise.all([
    User.find({ _id: { $in: userIds }, ...activeUserFilter() })
      .select('email first_name last_name phone role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at profile_image createdAt')
      .lean(),
    Subscription.find({ user_id: { $in: userIds } }).select(PRO_SUB_FIELDS).lean(),
    ClientSubscription.find({ user_id: { $in: userIds } }).select(CLIENT_SUB_FIELDS).lean(),
    history && endedClientPrefetchIds.length
      ? ClientSubscription.find({ user_id: { $in: endedClientPrefetchIds } }).select(CLIENT_SUB_FIELDS).lean()
      : Promise.resolve([]),
    history && endedSubPrefetchIds.length
      ? User.find({ ...activeUserFilter(), _id: { $in: endedSubPrefetchIds }, role: 'client' })
        .select('email first_name last_name phone role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at profile_image createdAt')
        .lean()
      : Promise.resolve([]),
    history && endedSubPrefetchIds.length
      ? ClientSubscription.find({ user_id: { $in: endedSubPrefetchIds } }).select(CLIENT_SUB_FIELDS).lean()
      : Promise.resolve([]),
  ]);

  const proByUser = new Map(allProSubs.map((s) => [String(s.user_id), s]));
  const clientByUser = new Map(allClientSubs.map((s) => [String(s.user_id), s]));
  const entries = [];

  for (const user of users) {
    if (!isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) continue;
    const uid = String(user._id);
    const proSub = proByUser.get(uid) || null;
    const clientSub = clientByUser.get(uid) || null;
    let entry = resolveRenewalMembership(user, proSub, clientSub, now, { includeAllPhases: true });
    if ((!entry || TRIAL_KINDS.includes(entry.kind)) && paidMailUsers.has(uid) && (paidHistory(proSub) || paidHistory(clientSub) || hasPaidPlanRecord(proSub, clientSub))) {
      const audience = user.role === 'client' && clientSub ? 'client' : (entry?.audience || (user.role === 'client' ? 'client' : 'professional'));
      const sub = audience === 'client' ? clientSub : proSub;
      const end = membershipEndAt(sub) || entry?.expires_at || null;
      entry = {
        audience,
        status: String(sub?.status || 'expired'),
        tier: audience === 'client' ? (canonicalClientTier(sub?.tier) || sub?.tier || '') : String(sub?.plan_key || sub?.last_purchase?.plan_key || ''),
        billing_period: String(sub?.billing_period || ''),
        cancel_at_period_end: Boolean(sub?.cancel_at_period_end),
        expires_at: end,
        subscription_id: String(sub?.stripe_subscription_id || sub?._id || ''),
        paid: true,
        kind: 'expired',
        days_left: end ? daysLeftUntil(end, now) : null,
      };
    }
    if (!entry) continue;
    entries.push({
      ...entry,
      user,
      sub: entry.audience === 'client' ? clientSub : proSub,
      proSub,
      clientSub,
    });
  }
  if (history) {
    const listed = new Set(entries.map((entry) => String(entry.user._id)));
    const endedClients = endedClientsPrefetch;
    const extraIds = endedClients.filter((user) => !listed.has(String(user._id)) && !isUserSuspendedOrBlocked(user)).map((user) => user._id);
    const extraIdSet = new Set(extraIds.map((id) => String(id)));
    const extraSubs = extraIds.length
      ? extraSubsPrefetch.filter((sub) => extraIdSet.has(String(sub.user_id)))
      : [];
    const extraByUser = new Map(extraSubs.map((sub) => [String(sub.user_id), sub]));
    for (const user of endedClients) {
      const uid = String(user._id);
      if (listed.has(uid) || !isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) continue;
      const clientSub = extraByUser.get(uid) || null;
      if (paidHistory(clientSub) || ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(String(clientSub?.status || ''))) continue;
      const end = user.client_trial_ends_at ? new Date(user.client_trial_ends_at) : null;
      if (!end || Number.isNaN(end.getTime())) continue;
      entries.push({
        audience: 'client',
        status: 'client_trial',
        tier: 'trial',
        billing_period: '',
        cancel_at_period_end: false,
        expires_at: end,
        trial_started_at: user.client_trial_started_at || null,
        subscription_id: '',
        paid: false,
        kind: 'trial_ended',
        days_left: daysLeftUntil(end, now),
        display_only: true,
        user,
        sub: clientSub,
        proSub: null,
        clientSub,
      });
    }
    const listedAfterClients = new Set(entries.map((entry) => String(entry.user._id)));
    const endedClientSubs = endedClientSubsPrefetch;
    const endedClientIds = endedClientSubs.map((sub) => sub.user_id).filter((id) => id && !listedAfterClients.has(String(id)));
    const endedClientIdSet = new Set(endedClientIds.map((id) => String(id)));
    const endedClientUsers = endedClientIds.length
      ? endedClientUsersPrefetch.filter((user) => endedClientIdSet.has(String(user._id)))
      : [];
    const endedClientSubBy = new Map(endedClientSubs.map((sub) => [String(sub.user_id), sub]));
    const endedClientUserIds = new Set(endedClientUsers.map((user) => String(user._id)));
    const endedClientPaid = endedClientUsers.length
      ? endedClientPaidPrefetch.filter((sub) => endedClientUserIds.has(String(sub.user_id)))
      : [];
    const endedClientPaidBy = new Map(endedClientPaid.map((sub) => [String(sub.user_id), sub]));
    for (const user of endedClientUsers) {
      const uid = String(user._id);
      if (listedAfterClients.has(uid) || !isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) continue;
      const proSub = endedClientSubBy.get(uid) || null;
      const clientSub = endedClientPaidBy.get(uid) || null;
      if (paidHistory(proSub) || paidHistory(clientSub) || ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(String(clientSub?.status || ''))) continue;
      const end = proSub?.trial_end ? new Date(proSub.trial_end) : null;
      if (!end || Number.isNaN(end.getTime()) || end.getTime() > now.getTime()) continue;
      entries.push({
        audience: 'client',
        status: String(proSub.status || 'expired'),
        tier: 'trial',
        billing_period: '',
        cancel_at_period_end: false,
        expires_at: end,
        trial_started_at: proSub.trial_start || null,
        subscription_id: '',
        paid: false,
        kind: 'trial_ended',
        days_left: daysLeftUntil(end, now),
        display_only: true,
        user,
        sub: proSub,
        proSub,
        clientSub,
      });
    }
  }
  return entries;
}

export function renewalEntryFromLoaded(user, proSub, clientSub, paidMail = [], now = new Date()) {
  if (!user?._id || !isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) return null;
  const uid = String(user._id);
  const paidMailUsers = new Set();
  for (const delivery of paidMail) {
    if (!isPaidRenewalMail(delivery.idempotency_key)) continue;
    paidMailUsers.add(uid);
  }
  let entry = resolveRenewalMembership(user, proSub, clientSub, now, { includeAllPhases: true });
  if ((!entry || TRIAL_KINDS.includes(entry.kind)) && paidMailUsers.has(uid) && (paidHistory(proSub) || paidHistory(clientSub) || hasPaidPlanRecord(proSub, clientSub))) {
    const audience = user.role === 'client' && clientSub ? 'client' : (entry?.audience || (user.role === 'client' ? 'client' : 'professional'));
    const sub = audience === 'client' ? clientSub : proSub;
    const end = membershipEndAt(sub) || entry?.expires_at || null;
    entry = {
      audience,
      status: String(sub?.status || 'expired'),
      tier: audience === 'client' ? (canonicalClientTier(sub?.tier) || sub?.tier || '') : String(sub?.plan_key || sub?.last_purchase?.plan_key || ''),
      billing_period: String(sub?.billing_period || ''),
      cancel_at_period_end: Boolean(sub?.cancel_at_period_end),
      expires_at: end,
      subscription_id: String(sub?.stripe_subscription_id || sub?._id || ''),
      paid: true,
      kind: 'expired',
      days_left: end ? daysLeftUntil(end, now) : null,
    };
  }
  if (entry) {
    return {
      ...entry,
      user,
      sub: entry.audience === 'client' ? clientSub : proSub,
      proSub,
      clientSub,
    };
  }
  if (user.role === 'client') {
    if (paidHistory(clientSub) || ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(String(clientSub?.status || ''))) return null;
    const clientEnd = user.client_trial_ends_at ? new Date(user.client_trial_ends_at) : null;
    if (clientEnd && !Number.isNaN(clientEnd.getTime()) && clientEnd.getTime() <= now.getTime()) {
      return {
        audience: 'client',
        status: 'client_trial',
        tier: 'trial',
        billing_period: '',
        cancel_at_period_end: false,
        expires_at: clientEnd,
        trial_started_at: user.client_trial_started_at || null,
        subscription_id: '',
        paid: false,
        kind: 'trial_ended',
        days_left: daysLeftUntil(clientEnd, now),
        display_only: true,
        user,
        sub: clientSub,
        proSub: null,
        clientSub,
      };
    }
    if (paidHistory(proSub) || paidHistory(clientSub) || ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(String(clientSub?.status || ''))) return null;
    const proEnd = proSub?.trial_end ? new Date(proSub.trial_end) : null;
    if (proEnd && !Number.isNaN(proEnd.getTime()) && proEnd.getTime() <= now.getTime() && ['free_trial', 'trialing', 'expired'].includes(String(proSub?.status || '')) && !proSub?.stripe_subscription_id) {
      return {
        audience: 'client',
        status: String(proSub.status || 'expired'),
        tier: 'trial',
        billing_period: '',
        cancel_at_period_end: false,
        expires_at: proEnd,
        trial_started_at: proSub.trial_start || null,
        subscription_id: '',
        paid: false,
        kind: 'trial_ended',
        days_left: daysLeftUntil(proEnd, now),
        display_only: true,
        user,
        sub: proSub,
        proSub,
        clientSub,
      };
    }
  }
  return null;
}

export async function loadRenewalEntryForUser(user, now = new Date()) {
  if (!user?._id || !isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) return null;
  const email = String(user.email || '').trim().toLowerCase();
  const [proSub, clientSub, paidMail] = await Promise.all([
    Subscription.findOne({ user_id: user._id }).select(PRO_SUB_FIELDS).lean(),
    ClientSubscription.findOne({ user_id: user._id }).select(CLIENT_SUB_FIELDS).lean(),
    email
      ? EmailDelivery.find({ source: 'campaign_journey', recipient: email, ...prefixRange('renewal:') }).select('idempotency_key').lean()
      : Promise.resolve([]),
  ]);
  return renewalEntryFromLoaded(user, proSub, clientSub, paidMail, now);
}

export function countKinds(entries, cfg = {}) {
  const counts = {
    all: entries.length,
    renewing: 0,
    past_due: 0,
    expired: 0,
    trial_active: 0,
    trial_ended: 0,
    active_upgrade: 0,
    active_paid: 0,
    phase1: 0,
    phase2: 0,
    phase3: 0,
    history: 0,
    agent: 0,
    mortgage_broker: 0,
    lawyer: 0,
    client: 0,
  };
  for (const row of entries) {
    if (counts[row.kind] !== undefined) counts[row.kind] += 1;
    const pm = row.phase_key ? { key: row.phase_key } : phaseForEntry(row, row.next_action || '');
    if (counts[pm.key] !== undefined && isCurrentPhaseMember(row, cfg)) counts[pm.key] += 1;
    if (row.sent_count > 0) counts.history += 1;
    const roleKey = row.role === 'realtor' ? 'agent' : row.role;
    if (counts[roleKey] !== undefined) counts[roleKey] += 1;
  }
  return counts;
}

function roleKeyOf(role) {
  return role === 'realtor' ? 'agent' : String(role || '');
}

async function sentCountsByEmail(emails) {
  if (!emails.length) return new Map();
  const deliveryAgg = await EmailDelivery.aggregate([
    { $match: { source: 'campaign_journey', ...prefixRange('renewal:'), recipient: { $in: emails }, status: 'sent' } },
    { $group: { _id: '$recipient', count: { $sum: 1 }, last_at: { $max: '$updatedAt' } } },
  ]);
  return new Map(deliveryAgg.map((row) => [String(row._id || '').trim().toLowerCase(), { count: row.count || 0, last_at: row.last_at || null }]));
}

const RENEWAL_LIST_MS = 15 * 1000;
const RENEWAL_DETAIL_MS = 20 * 1000;
let renewalListCache = null;
const renewalDetailCache = new Map();

export function clearRenewalSnapshots() {
  renewalListCache = null;
  renewalDetailCache.clear();
  clearCampaignStatsCache();
}

function renewalListState(now) {
  if (renewalListCache && Date.now() - renewalListCache.at < RENEWAL_LIST_MS) return renewalListCache.value;
  const value = buildRenewalListState(now);
  const entry = { at: Infinity, value };
  renewalListCache = entry;
  value.then(() => {
    entry.at = Date.now();
  }, () => {
    if (renewalListCache === entry) renewalListCache = null;
  });
  return value;
}

export async function renewalContactCounts(now = new Date()) {
  const data = await renewalContacts({ filter: 'all', page: 1, limit: 1, counts_only: true }, now);
  return data.counts;
}

export async function renewalCurrentEmails(now = new Date()) {
  const data = await renewalContacts({ filter: 'all', page: 1, limit: 100, emails_only: true }, now);
  return data.emails || [];
}

async function buildRenewalListState(now = new Date()) {
  const [cfg, entries] = await Promise.all([loadRenewalConfig(), loadEligibleRenewalEntries(now, { history: true })]);
  const userIds = entries.map((e) => e.user._id);
  const statesPromise = userIds.length ? CampaignRenewalState.find({ user_id: { $in: userIds } }).lean().exec() : Promise.resolve([]);
  const entryEmails = entries.map((entry) => String(entry.user.email || '').trim().toLowerCase()).filter(Boolean);
  const sentPromise = sentCountsByEmail(entryEmails);
  const suppressionPromise = entryEmails.length
    ? Promise.all([
      EmailSuppression.find({ email: { $in: entryEmails } }).select('email').lean(),
      EmailCampaignEnrollment.find({ email: { $in: entryEmails }, status: { $in: ['active', 'paused'] } }).select('email').lean(),
    ])
    : Promise.resolve([[], []]);
  const winbackPromise = entries.length
    ? EmailDelivery.find({
      ...prefixRange('renewal:winback:'),
      recipient: { $in: entryEmails },
      status: { $in: ['queued', 'sending', 'sent'] },
    }).select('idempotency_key').lean().exec()
    : Promise.resolve([]);
  const expiredPromise = entries.length
    ? EmailDelivery.find({
      ...prefixRange('renewal:expired:'),
      recipient: { $in: entryEmails },
      status: { $in: ['queued', 'sending', 'sent'] },
    }).select('idempotency_key status').lean().exec()
    : Promise.resolve([]);
  const hasEndedTrials = entries.some((entry) => entry.kind === 'trial_ended');
  const trialWinbackPromise = hasEndedTrials
    ? EmailDelivery.find(prefixRange('renewal:trialwb:')).select('idempotency_key status').lean().exec()
    : Promise.resolve([]);
  const trialWinbackSentPromise = hasEndedTrials
    ? CampaignEvent.find({ campaign_id: RENEWAL_CAMPAIGN_KEY, kind: 'sent', detail: { $regex: '^renewal:trialwb:' } }).select('detail').lean().exec()
    : Promise.resolve([]);
  for (const pending of [statesPromise, sentPromise, suppressionPromise, winbackPromise, expiredPromise, trialWinbackPromise, trialWinbackSentPromise]) Promise.resolve(pending).catch(() => {});
  const states = await statesPromise;

  const stateByUser = new Map(states.map((s) => [String(s.user_id), s]));
  const entryByUser = new Map(entries.map((entry) => [String(entry.user._id), entry]));

  let rows = entries.map((entry) => {
    const user = entry.user;
    const uid = String(user._id);
    const email = String(user.email || '').trim().toLowerCase();
    const state = stateByUser.get(uid) || null;
    const trial = TRIAL_KINDS.includes(entry.kind);
    const last = trial ? null : lastPlanFor({ audience: entry.audience, sub: entry.sub, payment: null, state });
    const daysLeft = entry.expires_at ? daysLeftUntil(entry.expires_at, now) : entry.days_left;
    const autoAction = nextRenewalAction({ ...entry, days_left: daysLeft }, cfg, now);
    const autoPhase = phaseForEntry({ ...entry, days_left: daysLeft }, autoAction || state?.last_step || '');
    const phaseMeta = autoPhase;
    const nextAction = pendingRenewalStep(autoAction, state?.last_step);
    const trialStart = entry.audience === 'client' ? user.client_trial_started_at : entry.sub?.trial_start || null;
    const trialEnd = entry.audience === 'client' ? user.client_trial_ends_at : entry.sub?.trial_end || null;
    return {
      user_id: uid,
      email,
      name: [user.first_name, user.last_name].filter(Boolean).join(' ').trim(),
      role: user.role,
      role_label: ROLE_LABELS[user.role] || user.role || 'Member',
      audience: entry.audience,
      kind: entry.kind,
      status: entry.kind === 'expired' ? 'expired' : entry.status,
      phase: phaseMeta.phase,
      phase_key: phaseMeta.key,
      phase_label: phaseMeta.label,
      plan: entry.tier,
      billing_period: entry.billing_period,
      last_plan: last?.plan || '',
      last_billing_period: last?.billing_period || '',
      last_paid_at: last?.paid_at || null,
      last_amount: last?.amount ?? null,
      last_plan_source: last?.source || '',
      trial_started_at: trialStart,
      trial_ended_at: trialEnd,
      cancel_at_period_end: entry.cancel_at_period_end,
      expires_at: entry.expires_at || (!trial && entry.sub?.last_period_end) || state?.paid_period_end || null,
      days_left: daysLeft,
      hold: state?.hold || '',
      last_step: state?.last_step || '',
      display_only: Boolean(entry.display_only),
      nurture_stage: state?.hold ? HOLD_LABELS[state.hold] : nurtureStageFor({ ...entry, days_left: daysLeft }, state, cfg, now),
      next_action: state?.hold ? null : nextAction,
      next_action_label: !state?.hold && nextAction ? stepLabelFor(nextAction) : '',
      renewal_state: state?.current_stage || '',
      sent_count: 0,
      last_sent_at: null,
      signed_up_at: user.createdAt || null,
      profile_image: user.profile_image || '',
      phone: user.phone || '',
    };
  });

  const sentByEmailAll = await sentPromise;
  for (const row of rows) {
    const sentInfo = sentByEmailAll.get(row.email) || { count: 0, last_at: null };
    row.sent_count = sentInfo.count;
    row.last_sent_at = sentInfo.last_at;
  }

  const [suppressedDocs, openRoleDocs] = await suppressionPromise;
  const suppressedRenewal = new Set(suppressedDocs.map((row) => String(row.email || '').trim().toLowerCase()));
  const openRoleEmails = new Set(openRoleDocs.map((row) => String(row.email || '').trim().toLowerCase()));
  const winbackRows = await winbackPromise;
  const expiredRows = await expiredPromise;
  const [trialWinbackRows, trialWinbackSentEvents] = await Promise.all([trialWinbackPromise, trialWinbackSentPromise]);
  const trialWinbackStatuses = trialWinbackStatusMap(trialWinbackRows, trialWinbackSentEvents);
  const winbackUsers = new Set();
  for (const delivery of winbackRows) {
    const userId = String(delivery.idempotency_key || '').split(':')[3] || '';
    if (userId) winbackUsers.add(userId);
  }
  const expiredUsers = new Set();
  const expiredSentUsers = new Set();
  for (const delivery of expiredRows) {
    const userId = String(delivery.idempotency_key || '').split(':')[3] || '';
    if (!userId) continue;
    expiredUsers.add(userId);
    if (delivery.status === 'sent') expiredSentUsers.add(userId);
  }
  for (const row of rows) {
    const entry = entryByUser.get(row.user_id);
    const state = stateByUser.get(row.user_id) || null;
    if (entry) {
      entry.winback_sent = winbackUsers.has(row.user_id);
      entry.expired_sent = expiredSentUsers.has(row.user_id) || state?.last_step === 'renewal_expired';
      entry.last_step = state?.last_step || '';
      const nextAction = pendingRenewalStep(nextRenewalAction({ ...entry, days_left: row.days_left }, cfg, now), state?.last_step);
      row.next_action = nextAction;
      row.next_action_label = nextAction ? stepLabelFor(nextAction) : '';
    }
    if (row.hold === 'paused') row.nurture_stage = 'Paused';
    else if (row.hold === 'stopped') row.nurture_stage = 'Stopped';
    else if (suppressedRenewal.has(row.email)) row.nurture_stage = 'Unsubscribed';
    else if (entry?.winback_sent && row.kind === 'expired') row.nurture_stage = 'Win-back sent';
    else if (entry?.display_only) row.nurture_stage = nurtureStageFor({ ...entry, days_left: row.days_left }, state, cfg, now, trialWinbackStatuses);
    else row.nurture_stage = nurtureStageFor({ ...entry, days_left: row.days_left, winback_sent: entry?.winback_sent, expired_sent: entry?.expired_sent }, state, cfg, now, trialWinbackStatuses);
    if (row.hold || suppressedRenewal.has(row.email) || entry?.winback_sent) {
      row.next_action = null;
      row.next_action_label = '';
    }
    if (!isCurrentPhaseMember(row, cfg)) {
      row.phase = 0;
      row.phase_key = '';
      row.phase_label = row.kind === 'trial_ended' ? 'Trial ended before tracking' : 'Not in a send phase';
      if (row.kind === 'trial_ended') row.nurture_stage = 'Trial ended before tracking, no win-back';
    } else if (row.display_only && row.kind === 'trial_ended') {
      const pm = phaseMetaFor(2);
      row.phase = pm.phase;
      row.phase_key = pm.key;
      row.phase_label = pm.label;
    }
    if (openRoleEmails.has(row.email)) row.in_role_campaign = true;
  }
  const counts = countKinds(rows, cfg);
  // A role campaign no longer hides someone from renewal. The row says which campaign they are in.
  const listed = (row) => row.kind !== 'trial_active' && (
    row.display_only
    || (['phase1', 'phase2', 'phase3'].includes(row.phase_key) && isCurrentPhaseMember(row, cfg))
  );
  const listedRows = rows.filter(listed);
  const historyCount = counts.history;
  const phaseRows = listedRows.filter((row) => row.kind !== 'trial_active' && isCurrentPhaseMember(row, cfg));
  Object.assign(counts, countKinds(listedRows, cfg), { history: historyCount });
  const phaseCounts = countKinds(phaseRows, cfg);
  counts.phase1 = phaseCounts.phase1;
  counts.phase2 = phaseCounts.phase2;
  counts.phase3 = phaseCounts.phase3;
  counts.all = listedRows.length;
  counts.in_role_campaign = listedRows.filter((row) => openRoleEmails.has(row.email)).length;
  return { cfg, rows, listedRows, counts, entryByUser, stateByUser };
}

export async function renewalContacts({ search = '', filter = 'all', phase = 'all', role = 'all', page = 1, limit = 25, emails_only = false, counts_only = false } = {}, now = new Date()) {
  const { cfg, rows: builtRows, listedRows, counts, entryByUser, stateByUser } = await renewalListState(now);
  let rows = builtRows;
  if (filter === 'history') {
    rows = rows.filter((r) => r.sent_count > 0);
  } else {
    rows = [...listedRows];
    if (filter && filter !== 'all') {
      rows = filter === 'canceled' || filter === 'expired'
        ? rows.filter((r) => r.kind === 'expired')
        : rows.filter((r) => r.kind === filter);
    }
  }
  const phaseFilter = String(phase || 'all').trim().toLowerCase();
  if (phaseFilter && phaseFilter !== 'all') {
    rows = rows.filter((r) => (r.phase_key === phaseFilter || String(r.phase) === phaseFilter) && r.kind !== 'trial_active' && isCurrentPhaseMember(r, cfg));
  }
  const roleFilter = String(role || 'all').trim().toLowerCase();
  if (roleFilter && roleFilter !== 'all') {
    rows = rows.filter((r) => roleKeyOf(r.role) === roleFilter);
  }
  const term = String(search || '').trim().toLowerCase();
  if (term) {
    rows = rows.filter((r) => r.email.includes(term) || r.name.toLowerCase().includes(term));
  }
  rows.sort((a, b) => {
    const av = a.days_left == null ? 9999 : Math.abs(a.days_left);
    const bv = b.days_left == null ? 9999 : Math.abs(b.days_left);
    if (av !== bv) return av - bv;
    return new Date(b.signed_up_at || 0).getTime() - new Date(a.signed_up_at || 0).getTime();
  });

  const total = rows.length;
  if (counts_only) {
    return {
      campaign_key: RENEWAL_CAMPAIGN_KEY,
      counts,
      total,
    };
  }
  if (emails_only) {
    return {
      campaign_key: RENEWAL_CAMPAIGN_KEY,
      emails: rows.map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean),
      counts,
      total,
    };
  }
  const size = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(totalPages, Math.max(1, parseInt(page, 10) || 1));
  const pageRows = rows.slice((current - 1) * size, current * size).map((row) => ({ ...row }));
  const pageIds = pageRows.map((row) => entryByUser.get(row.user_id)?.user?._id).filter(Boolean);
  const payments = pageIds.length
    ? await SubscriptionPayment.aggregate([
      { $match: { user_id: { $in: pageIds }, amount_cents: { $gt: 0 } } },
      { $sort: { paid_at: -1, createdAt: -1 } },
      { $group: { _id: '$user_id', plan_key: { $first: '$plan_key' }, billing_period: { $first: '$billing_period' }, amount_cents: { $first: '$amount_cents' }, paid_at: { $first: '$paid_at' }, createdAt: { $first: '$createdAt' } } },
    ])
    : [];
  const paymentByUser = new Map(payments.map((payment) => [String(payment._id), { ...payment, user_id: payment._id }]));
  for (const row of pageRows) {
    const entry = entryByUser.get(row.user_id);
    const trial = TRIAL_KINDS.includes(row.kind);
    const last = trial || !entry ? null : lastPlanFor({
      audience: entry.audience,
      sub: entry.sub,
      payment: paymentByUser.get(row.user_id) || null,
      state: stateByUser.get(row.user_id) || null,
    });
    row.last_plan = last?.plan || '';
    row.last_billing_period = last?.billing_period || '';
    row.last_paid_at = last?.paid_at || null;
    row.last_amount = last?.amount ?? null;
    row.last_plan_source = last?.source || '';
  }
  const pageEmails = pageRows.map((row) => row.email).filter(Boolean);
  const [identities, sendStatuses] = await Promise.all([loadContactIdentities(pageEmails), loadSendStatus(pageEmails, now)]);
  for (const row of pageRows) {
    const identity = identities.get(String(row.email || '').trim().toLowerCase());
    const sendStatus = sendStatuses.get(String(row.email || '').trim().toLowerCase());
    if (identity?.name) row.name = identity.name;
    if (identity?.phone) row.phone = identity.phone;
    row.campaigns = sendStatus?.campaigns || [];
    row.marketing_week_count = sendStatus?.marketing_week_count || 0;
    row.marketing_week_cap = sendStatus?.marketing_week_cap || 3;
    row.status_note = renewalSendNote(row, sendStatus);
  }

  return {
    campaign_key: RENEWAL_CAMPAIGN_KEY,
    contacts: pageRows,
    counts,
    total,
    page: current,
    pageSize: size,
    limit: size,
    totalPages,
    pages: totalPages,
  };
}

export async function renewalContactDetail(userId, now = new Date()) {
  const key = String(userId || '');
  const held = renewalDetailCache.get(key);
  if (held && Date.now() - held.at < RENEWAL_DETAIL_MS) return held.value;
  const value = loadRenewalContactDetail(userId, now);
  renewalDetailCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    renewalDetailCache.delete(key);
  });
  return value;
}

async function loadRenewalContactDetail(userId, now = new Date()) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return null;
  const user = await User.findById(userId)
    .select('email first_name last_name phone role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at last_login_at profile_image cover_image cover_image_position cover_image_zoom createdAt updatedAt')
    .lean();
  if (!isSignedUpAccount(user)) return null;

  const email = String(user.email || '').trim().toLowerCase();
  const idText = String(user._id);

  const deliveriesPromise = email
    ? EmailDelivery.find({
      source: 'campaign_journey',
      recipient: email,
      ...prefixRange('renewal:'),
    }).sort({ createdAt: -1 }).limit(50).lean().exec()
    : Promise.resolve([]);
  const legacyPromise = deliveriesPromise.then((rows) => legacyUpgradeSteps(rows));
  const [cfg, proSub, clientSub, state, payments, deliveries, events, pref, suppression, professionalProfile, identities, sendStatuses] = await Promise.all([
    loadRenewalConfig(),
    Subscription.findOne({ user_id: user._id }).select(PRO_SUB_FIELDS).lean(),
    ClientSubscription.findOne({ user_id: user._id }).select(CLIENT_SUB_FIELDS).lean(),
    CampaignRenewalState.findOne({ user_id: user._id }).lean(),
    SubscriptionPayment.find({ user_id: user._id }).sort({ paid_at: -1, createdAt: -1 }).limit(15).lean(),
    deliveriesPromise,
    email
      ? CampaignEvent.find({ campaign_id: RENEWAL_CAMPAIGN_KEY, email }).sort({ occurred_at: -1, createdAt: -1 }).limit(80).lean()
      : Promise.resolve([]),
    email ? EmailPreference.findOne({ email }).lean().catch(() => null) : Promise.resolve(null),
    email ? EmailSuppression.findOne({ email }).lean().catch(() => null) : Promise.resolve(null),
    user.phone ? Promise.resolve(null) : ProfessionalProfile.findOne({ user_id: user._id }).select('phone').lean().catch(() => null),
    loadContactIdentities([email]),
    loadSendStatus([email], now),
  ]);

  const suspended = isUserSuspendedOrBlocked(user);
  const listed = suspended ? null : renewalEntryFromLoaded(user, proSub, clientSub, deliveries, now);
  const entry = listed;
  const audience = entry?.audience || (user.role === 'client' ? 'client' : 'professional');
  const activeSub = audience === 'client' ? clientSub : proSub;
  const latestPayment = payments.find((p) => Number(p.amount_cents || 0) > 0) || null;
  const lastPlan = lastPlanFor({ audience, sub: activeSub, payment: latestPayment, state }) || { plan: '', billing_period: '', paid_at: null, amount: null, source: '' };
  if (entry) {
    entry.last_step = state?.last_step || '';
    entry.expired_sent = state?.last_step === 'renewal_expired' || deliveries.some((row) => String(row.idempotency_key || '').startsWith('renewal:expired:') && row.status === 'sent');
  }
  const autoAction = entry ? nextRenewalAction(entry, cfg, now) : null;
  const autoPhase = entry ? phaseForEntry(entry, autoAction || state?.last_step || '') : phaseMetaFor(state?.last_step || 1);
  const nextAction = pendingRenewalStep(autoAction, state?.last_step);
  let phaseMeta = autoPhase;
  if (entry && !isCurrentPhaseMember({ ...entry, last_step: state?.last_step || '', display_only: Boolean(entry.display_only) }, cfg)) {
    phaseMeta = { phase: 0, key: '', label: entry.kind === 'trial_ended' ? 'Trial ended before tracking' : 'Not in a send phase' };
  } else if (entry?.display_only && entry.kind === 'trial_ended') {
    phaseMeta = phaseMetaFor(2);
  }

  let detailTrialWinbackStatuses = null;
  if (entry?.kind === 'trial_ended' && state?.last_step === 'trial_winback') {
    const keys = trialWinbackKeys(entry, state);
    const [trialDeliveries, trialSentEvents] = await Promise.all([
      deliveries.some((delivery) => delivery.idempotency_key === keys[0])
        ? deliveries
        : EmailDelivery.find({ idempotency_key: { $in: keys } }).select('idempotency_key status').lean(),
      deliveries.some((delivery) => delivery.idempotency_key === keys[0])
        ? []
        : CampaignEvent.find({ campaign_id: RENEWAL_CAMPAIGN_KEY, kind: 'sent', detail: { $in: keys } }).select('detail').lean(),
    ]);
    detailTrialWinbackStatuses = trialWinbackStatusMap(trialDeliveries, trialSentEvents);
  }
  const legacySteps = await legacyPromise;
  const sentEmails = deliveries.map((d) => {
    const parsed = parseRenewalDeliveryKey(d.idempotency_key);
    const stepId = legacySteps.get(String(d.idempotency_key)) || parsed?.step_id || '';
    const pm = phaseMetaFor(stepId);
    return {
      id: String(d._id),
      idempotency_key: d.idempotency_key,
      subject: d.subject || '',
      step_id: stepId,
      step: stepLabelFor(stepId),
      phase: pm.phase,
      phase_label: pm.label,
      status: d.status,
      sent_at: d.status === 'sent' ? (d.settled_at || d.updatedAt || d.createdAt) : null,
      created_at: d.createdAt,
      error: d.status === 'failed' || d.status === 'uncertain' ? String(d.last_error || '').slice(0, 220) : '',
    };
  });

  const timeline = [];
  if (user.createdAt) {
    timeline.push({ id: 'signup', kind: 'account_created', label: 'Account created', detail: `Signed up as ${ROLE_LABELS[user.role] || user.role}`, at: user.createdAt });
  }
  if (suspended && user.suspended_at) {
    timeline.push({ id: 'suspended', kind: 'suspended', label: 'Account suspended by admin', detail: user.suspended_reason || 'Removed from subscription renewal campaign', at: user.suspended_at });
  }
  if (state?.last_upgraded_at) {
    timeline.push({ id: 'upgraded', kind: 'upgraded', label: 'Subscription upgraded', detail: state.last_tier || '', at: state.last_upgraded_at });
  }
  if (state?.last_canceled_at) {
    timeline.push({ id: 'canceled', kind: 'canceled', label: 'Subscription canceled', detail: state.last_tier || '', at: state.last_canceled_at });
  }
  for (const p of payments) {
    timeline.push({
      id: `pay-${p._id}`,
      kind: 'paid',
      label: 'Payment recorded',
      detail: `${p.plan_key || 'Subscription'} · $${(Number(p.amount_cents || 0) / 100).toFixed(2)} USD`,
      at: p.paid_at || p.createdAt,
    });
  }
  for (const ev of events) {
    timeline.push({
      id: `ev-${ev._id}`,
      kind: ev.kind,
      label: stepLabelFor(LEGACY_STEPS[ev.step_id] || ev.step_id || ev.kind),
      detail: ev.kind === 'stopped' ? String(ev.detail || '') : ev.kind,
      step_id: ev.step_id || '',
      at: ev.occurred_at || ev.createdAt,
    });
  }
  timeline.sort((a, b) => new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime());

  const trialStart = audience === 'client' ? user.client_trial_started_at : proSub?.trial_start || null;
  const trialEnd = audience === 'client' ? user.client_trial_ends_at : proSub?.trial_end || null;

  return {
    campaign_key: RENEWAL_CAMPAIGN_KEY,
    profile: {
      user_id: idText,
      first_name: user.first_name || '',
      last_name: user.last_name || '',
      name: identities.get(email)?.name || [user.first_name, user.last_name].filter(Boolean).join(' ').trim(),
      email,
      phone: identities.get(email)?.phone || user.phone || professionalProfile?.phone || '',
      role: user.role || '',
      role_label: ROLE_LABELS[user.role] || user.role || 'Member',
      is_active: user.is_active !== false,
      suspended,
      suspended_at: user.suspended_at || null,
      suspended_reason: user.suspended_reason || '',
      created_at: user.createdAt || null,
      last_login_at: user.last_login_at || null,
      profile_image: user.profile_image || '',
      cover_image: user.cover_image || '',
      cover_image_position: user.cover_image_position || { x: 50, y: 50 },
      cover_image_zoom: user.cover_image_zoom || 1,
      unsubscribed: Boolean(suppression || pref?.unsubscribed_all),
      preferences: pref || null,
    },
    subscription: {
      audience,
      status: entry?.kind === 'expired' ? 'expired' : (activeSub?.status || (trialEnd ? 'free_trial' : 'none')),
      tier: entry?.tier || lastPlan.plan || '',
      billing_period: activeSub?.billing_period || lastPlan.billing_period || '',
      cancel_at_period_end: Boolean(activeSub?.cancel_at_period_end),
      current_period_end: activeSub?.current_period_end || entry?.expires_at || state?.paid_period_end || null,
      trial_started_at: trialStart,
      trial_ended_at: trialEnd,
      stripe_subscription_id: activeSub?.stripe_subscription_id || '',
      last_paid_at: lastPlan.paid_at,
      last_amount: lastPlan.amount,
      payments: payments.map((p) => ({
        id: String(p._id),
        plan_key: p.plan_key || '',
        billing_period: p.billing_period || '',
        amount: Number(p.amount_cents || 0) / 100,
        revenue_kind: p.revenue_kind || p.billing_reason || '',
        paid_at: p.paid_at || p.createdAt,
      })),
    },
    renewal: {
      enrolled: Boolean(entry) && !suspended,
      kind: suspended ? 'suspended' : (entry?.kind || 'not_enrolled'),
      phase: phaseMeta.phase,
      phase_key: phaseMeta.key,
      phase_label: phaseMeta.label,
      days_left: entry?.expires_at ? daysLeftUntil(entry.expires_at, now) : null,
      hold: state?.hold || '',
      nurture_stage: suspended ? 'Removed (account suspended)' : (state?.hold ? HOLD_LABELS[state.hold] : (entry ? nurtureStageFor(entry, state, cfg, now, detailTrialWinbackStatuses) : 'Not currently enrolled')),
      next_action: suspended || state?.hold ? null : nextAction,
      next_action_label: suspended || state?.hold || !nextAction ? '' : stepLabelFor(nextAction),
      status_note: renewalSendNote({ hold: state?.hold || '' }, sendStatuses.get(email)),
      campaigns: sendStatuses.get(email)?.campaigns || [],
      marketing_week_count: sendStatuses.get(email)?.marketing_week_count || 0,
      marketing_week_cap: sendStatuses.get(email)?.marketing_week_cap || 3,
      current_stage: state?.current_stage || '',
      last_step: state?.last_step || '',
      exited_at: state?.exited_at || null,
      last_upgraded_at: state?.last_upgraded_at || null,
      last_canceled_at: state?.last_canceled_at || null,
      threshold_blocked: Boolean(entry && nextAction && thresholdPassed(nextAction, entry, cfg, cfg.trigger_cutoff)),
    },
    sent_emails: sentEmails,
    timeline,
  };
}

