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
import ProfessionalProfile from '../../../models/ProfessionalProfile.js';
import { canonicalClientTier } from '../../client/plans.js';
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
import { activeUserFilter, isUserSuspendedOrBlocked } from './renewalAccountGuard.js';
import { loadRenewalConfig, trialWinbackDays } from './renewalConfig.js';
import {
  daysLeftUntil,
  isPaidRenewalMail,
  membershipEndAt,
  nextRenewalAction,
  paidHistory,
  paidRenewalFilter,
  parseRenewalDeliveryKey,
  applyPhaseOverride,
  phaseForEntry,
  phaseOverrideKey,
  resolveRenewalMembership,
  stepForPhase,
  thresholdPassed,
  trialWinbackDue,
} from './renewalMembership.js';
import { legacyUpgradeSteps } from './renewalSentEmails.js';

function shortDay(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString('en-US', { timeZone: 'Asia/Karachi', month: 'short', day: 'numeric' }) : '';
}

const HOLD_LABELS = { paused: 'Paused for this contact', stopped: 'Stopped for this contact' };

function nurtureStageFor(entry, state, cfg, now) {
  const { kind, days_left: daysLeft } = entry;
  if (kind === 'past_due') return cfg?.past_due_enabled === false ? 'Payment past due (paused)' : 'Payment recovery queued';
  if (kind === 'active_upgrade') {
    const step = nextRenewalAction(entry, cfg, now);
    if (!step) return 'Active paid member';
    if (state?.last_step === step) return `Upgrade sent · ${stepLabelFor(step)}`;
    return `Phase 3 · ${stepLabelFor(step)}`;
  }
  if (kind === 'trial_active') {
    const endDay = shortDay(entry.expires_at);
    return endDay ? `Free trial ends ${endDay}` : 'Free trial active';
  }
  if (kind === 'trial_ended') {
    if (state?.last_step === 'trial_winback') return 'Trial win-back sent';
    if (cfg?.trial_winback_enabled === false) return 'Trial ended';
    const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
    const cutoffMs = cfg?.trial_cutoff ? new Date(cfg.trial_cutoff).getTime() : NaN;
    if (!endedMs || !Number.isFinite(cutoffMs) || endedMs < cutoffMs) return 'Trial ended before tracking';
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
    if (state?.last_step === 'cancellation_winback') return 'Win-back sent';
    const next = nextRenewalAction(entry, cfg, now);
    if (next === 'cancellation_winback') return 'Win-back ready';
    if (next === 'cancellation_feedback') return state?.last_step === 'cancellation_feedback' ? 'Feedback email sent' : 'Cancellation feedback ready';
    if (state?.last_step === 'renewal_expired') return 'Expired note sent';
    return 'Expired note ready';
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
  if (paidHistory(sub) && subTier && subTier !== 'basic' && subTier !== 'trial') {
    return { plan: subTier, billing_period: sub?.billing_period || '', paid_at: null, amount: null, source: 'subscription' };
  }
  return null;
}

export async function loadEligibleRenewalEntries(now = new Date(), { history = false } = {}) {
  const cfg = await loadRenewalConfig();
  const paidFilter = paidRenewalFilter(now, history
    ? { includeAllPhases: true }
    : { sendWindow: true, winbackDays: cfg.winback_days });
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
      { plan_key: { $in: ['standard', 'enterprise'] } },
      { tier: { $in: ['plus', 'premium', 'pro', 'standard'] } },
    ],
  };

  const [paidProSubs, paidClientSubs, expiredProSubs, expiredClientSubs, trialProSubs, trialClientUsers, paidMail] = await Promise.all([
    Subscription.find(paidFilter).select(PRO_SUB_FIELDS).lean(),
    ClientSubscription.find(paidFilter).select(CLIENT_SUB_FIELDS).lean(),
    history ? Subscription.find(expiredPaidFilter).select(PRO_SUB_FIELDS).lean() : Promise.resolve([]),
    history ? ClientSubscription.find(expiredPaidFilter).select(CLIENT_SUB_FIELDS).lean() : Promise.resolve([]),
    Subscription.find(trialProFilter).select(PRO_SUB_FIELDS).lean(),
    User.find(trialClientUserFilter).select('_id').lean(),
    history
      ? EmailDelivery.find({ source: 'campaign_journey', idempotency_key: { $regex: /^renewal:/ } }).select('recipient idempotency_key').lean()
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

  const [users, allProSubs, allClientSubs] = await Promise.all([
    User.find({ _id: { $in: userIds }, ...activeUserFilter() })
      .select('email first_name last_name phone role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at profile_image createdAt')
      .lean(),
    Subscription.find({ user_id: { $in: userIds } }).select(PRO_SUB_FIELDS).lean(),
    ClientSubscription.find({ user_id: { $in: userIds } }).select(CLIENT_SUB_FIELDS).lean(),
  ]);

  const proByUser = new Map(allProSubs.map((s) => [String(s.user_id), s]));
  const clientByUser = new Map(allClientSubs.map((s) => [String(s.user_id), s]));
  const entries = [];

  for (const user of users) {
    if (isUserSuspendedOrBlocked(user)) continue;
    const uid = String(user._id);
    const proSub = proByUser.get(uid) || null;
    const clientSub = clientByUser.get(uid) || null;
    let entry = resolveRenewalMembership(user, proSub, clientSub, now, { includeAllPhases: true });
    if ((!entry || TRIAL_KINDS.includes(entry.kind)) && paidMailUsers.has(uid)) {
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
  return entries;
}

export function countKinds(entries) {
  const counts = {
    all: entries.length,
    renewing: 0,
    past_due: 0,
    expired: 0,
    trial_active: 0,
    trial_ended: 0,
    active_upgrade: 0,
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
    if (counts[pm.key] !== undefined) counts[pm.key] += 1;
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
    { $match: { source: 'campaign_journey', idempotency_key: { $regex: /^renewal:/ }, recipient: { $in: emails }, status: 'sent' } },
    { $group: { _id: '$recipient', count: { $sum: 1 }, last_at: { $max: '$updatedAt' } } },
  ]);
  return new Map(deliveryAgg.map((row) => [String(row._id || '').trim().toLowerCase(), { count: row.count || 0, last_at: row.last_at || null }]));
}

export async function renewalContactCounts(now = new Date()) {
  const data = await renewalContacts({ filter: 'all', page: 1, limit: 1 }, now);
  return data.counts;
}

export async function renewalContacts({ search = '', filter = 'all', phase = 'all', role = 'all', page = 1, limit = 25 } = {}, now = new Date()) {
  const [cfg, entries] = await Promise.all([loadRenewalConfig(), loadEligibleRenewalEntries(now, { history: true })]);
  const userIds = entries.map((e) => e.user._id);
  const states = userIds.length ? await CampaignRenewalState.find({ user_id: { $in: userIds } }).lean() : [];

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
    const override = phaseOverrideKey(state);
    const nextAction = override ? stepForPhase(override, { ...entry, days_left: daysLeft }, cfg, now, autoAction) : autoAction;
    const phaseMeta = applyPhaseOverride(phaseForEntry({ ...entry, days_left: daysLeft }, autoAction || state?.last_step || ''), state);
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
      status: entry.status,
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
      phase_override: override,
      auto_phase_key: phaseForEntry({ ...entry, days_left: daysLeft }, autoAction || state?.last_step || '').key,
      nurture_stage: state?.hold ? HOLD_LABELS[state.hold] : nurtureStageFor({ ...entry, days_left: daysLeft }, state, cfg, now),
      next_action: state?.hold ? null : nextAction,
      next_action_label: !state?.hold && nextAction ? stepLabelFor(nextAction) : '',
      renewal_state: state?.current_stage || '',
      sent_count: 0,
      last_sent_at: null,
      signed_up_at: user.createdAt || null,
      profile_image: user.profile_image || '',
    };
  });

  const sentByEmailAll = await sentCountsByEmail(rows.map((row) => row.email).filter(Boolean));
  for (const row of rows) {
    const sentInfo = sentByEmailAll.get(row.email) || { count: 0, last_at: null };
    row.sent_count = sentInfo.count;
    row.last_sent_at = sentInfo.last_at;
  }

  const counts = countKinds(rows);
  if (filter === 'history') {
    rows = rows.filter((r) => r.sent_count > 0);
  } else if (filter && filter !== 'all') {
    rows = filter === 'canceled' || filter === 'expired'
      ? rows.filter((r) => r.kind === 'expired')
      : rows.filter((r) => r.kind === filter);
  }
  const phaseFilter = String(phase || 'all').trim().toLowerCase();
  if (phaseFilter && phaseFilter !== 'all') {
    rows = rows.filter((r) => r.phase_key === phaseFilter || String(r.phase) === phaseFilter);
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
  const size = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(totalPages, Math.max(1, parseInt(page, 10) || 1));
  const pageRows = rows.slice((current - 1) * size, current * size);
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
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return null;
  const user = await User.findById(userId)
    .select('email first_name last_name phone role is_active suspended_at suspended_reason client_trial_started_at client_trial_ends_at last_login_at profile_image cover_image cover_image_position cover_image_zoom createdAt updatedAt')
    .lean();
  if (!user) return null;

  const email = String(user.email || '').trim().toLowerCase();
  const idText = String(user._id);
  const idRegex = new RegExp('^renewal:[^:]+:[^:]+:' + idText.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + ':');

  const [cfg, proSub, clientSub, state, payments, deliveries, events, pref, suppression, professionalProfile] = await Promise.all([
    loadRenewalConfig(),
    Subscription.findOne({ user_id: user._id }).lean(),
    ClientSubscription.findOne({ user_id: user._id }).lean(),
    CampaignRenewalState.findOne({ user_id: user._id }).lean(),
    SubscriptionPayment.find({ user_id: user._id }).sort({ paid_at: -1, createdAt: -1 }).limit(15).lean(),
    EmailDelivery.find({
      source: 'campaign_journey',
      $or: [
        { idempotency_key: idRegex },
        ...(email ? [{ recipient: email, idempotency_key: { $regex: /^renewal:/ } }] : []),
      ],
    }).sort({ createdAt: -1 }).limit(50).lean(),
    email
      ? CampaignEvent.find({ campaign_id: RENEWAL_CAMPAIGN_KEY, email }).sort({ occurred_at: -1, createdAt: -1 }).limit(80).lean()
      : Promise.resolve([]),
    email ? EmailPreference.findOne({ email }).lean().catch(() => null) : Promise.resolve(null),
    email ? EmailSuppression.findOne({ email }).lean().catch(() => null) : Promise.resolve(null),
    user.phone ? Promise.resolve(null) : ProfessionalProfile.findOne({ user_id: user._id }).select('phone').lean().catch(() => null),
  ]);

  const suspended = isUserSuspendedOrBlocked(user);
  const entry = suspended ? null : resolveRenewalMembership(user, proSub, clientSub, now, { includeAllPhases: true });
  const audience = entry?.audience || (user.role === 'client' ? 'client' : 'professional');
  const activeSub = audience === 'client' ? clientSub : proSub;
  const latestPayment = payments.find((p) => Number(p.amount_cents || 0) > 0) || null;
  const lastPlan = lastPlanFor({ audience, sub: activeSub, payment: latestPayment, state }) || { plan: '', billing_period: '', paid_at: null, amount: null, source: '' };
  const autoAction = entry ? nextRenewalAction(entry, cfg, now) : null;
  const override = phaseOverrideKey(state);
  const nextAction = override && entry ? stepForPhase(override, entry, cfg, now, autoAction) : autoAction;
  const autoPhase = entry ? phaseForEntry(entry, autoAction || state?.last_step || '') : phaseMetaFor(state?.last_step || 1);
  const phaseMeta = applyPhaseOverride(autoPhase, state);

  const legacySteps = await legacyUpgradeSteps(deliveries);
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
      name: [user.first_name, user.last_name].filter(Boolean).join(' ').trim(),
      email,
      phone: user.phone || professionalProfile?.phone || '',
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
      status: activeSub?.status || (trialEnd ? 'free_trial' : 'none'),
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
      phase_override: override,
      phase_override_at: override ? state?.phase_override_at || null : null,
      auto_phase_key: autoPhase.key,
      auto_phase_label: autoPhase.label,
      nurture_stage: suspended ? 'Removed (account suspended)' : (state?.hold ? HOLD_LABELS[state.hold] : (entry ? nurtureStageFor(entry, state, cfg, now) : 'Not currently enrolled')),
      next_action: suspended || state?.hold ? null : nextAction,
      next_action_label: suspended || state?.hold || !nextAction ? '' : stepLabelFor(nextAction),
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

export async function renewalListedPhase(userId, now = new Date()) {
  const id = String(userId || '');
  const [cfg, entries] = await Promise.all([loadRenewalConfig(), loadEligibleRenewalEntries(now, { history: true })]);
  const entry = entries.find((item) => String(item.user._id) === id);
  if (!entry) return null;
  const state = await CampaignRenewalState.findOne({ user_id: entry.user._id }).lean();
  const daysLeft = entry.expires_at ? daysLeftUntil(entry.expires_at, now) : entry.days_left;
  const autoAction = nextRenewalAction({ ...entry, days_left: daysLeft }, cfg, now);
  return applyPhaseOverride(phaseForEntry({ ...entry, days_left: daysLeft }, autoAction || state?.last_step || ''), state).key;
}
