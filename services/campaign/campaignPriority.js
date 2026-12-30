import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import CampaignRenewalState from '../../models/CampaignRenewalState.js';
import CampaignLifecycleHold from '../../models/CampaignLifecycleHold.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import { isSuppressed } from './campaignLedger.js';
import { hasPaidPlan, PAID_STATUSES } from './campaignEligibility.js';
import { loadLifecycleConfig } from './lifecycleAdmin/lifecycleControl.js';
import { loadRenewalConfig } from './renewal/renewalConfig.js';
import { loadMembershipForUser, nextRenewalAction, resolveRenewalMembership, trialWinbackDue } from './renewal/renewalMembership.js';
import { prefixRange } from './deliveryKeyRange.js';

const DAY = 24 * 60 * 60 * 1000;
/** Role emails wait this long after a trial or renewal email was due, then resume. */
export const PRIORITY_GRACE_MS = 7 * DAY;
const CLIENT_PAID = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'];

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

function idle() {
  return { active: false, reason: '', until: null };
}

function waiting(reason, until) {
  return { active: true, reason, until: until || null };
}

async function held(campaignKey, userId, email) {
  return Boolean(await CampaignLifecycleHold.exists({
    campaign_key: campaignKey,
    hold: { $in: ['paused', 'stopped'] },
    $or: [{ contact_key: String(userId) }, { email }],
  }));
}

async function trialEndFor(user, now) {
  if (user.role === 'client') {
    if (user.client_trial_ends_at) return new Date(user.client_trial_ends_at);
    const sub = await Subscription.findOne({ user_id: user._id, trial_end: { $ne: null } }).select('trial_end status stripe_subscription_id').lean();
    if (!sub?.trial_end || sub.stripe_subscription_id) return null;
    if (await ClientSubscription.exists({ user_id: user._id, status: { $in: CLIENT_PAID } })) return null;
    return new Date(sub.trial_end);
  }
  const sub = await Subscription.findOne({ user_id: user._id }).select('status trial_end stripe_subscription_id').lean();
  if (!sub?.trial_end || sub.stripe_subscription_id) return null;
  if (!['free_trial', 'trialing', 'expired'].includes(String(sub.status || ''))) return null;
  return new Date(sub.trial_end);
}

async function trialPriority(user, email, now) {
  const cfg = await loadLifecycleConfig('trial_sequence');
  if (cfg.status !== 'live') return idle();
  if (await held('trial_sequence', user._id, email)) return idle();
  if (await hasPaidPlan(user._id)) return idle();
  const end = await trialEndFor(user, now);
  if (!end || Number.isNaN(end.getTime())) return idle();
  const endMs = end.getTime();
  if (endMs > now.getTime()) {
    return waiting('Waiting because a free trial is running.', new Date(endMs + PRIORITY_GRACE_MS));
  }
  return idle();
}

async function renewalPriority(user, email, now) {
  const cfg = await loadRenewalConfig();
  if (cfg.status !== 'live') return idle();
  const state = await CampaignRenewalState.findOne({ user_id: user._id }).select('hold last_step').lean();
  if (state?.hold === 'paused' || state?.hold === 'stopped') return idle();
  const loaded = await loadMembershipForUser(user._id, { includeAllPhases: true });
  const entry = loaded?.entry;
  if (!entry) return idle();
  entry.last_step = state?.last_step || '';
  if (entry.kind === 'expired') {
    const idText = String(user._id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const winbackSent = state?.last_step === 'cancellation_winback' || await EmailDelivery.exists({
      recipient: email,
      ...prefixRange('renewal:winback:'),
      status: 'sent',
    });
    if (winbackSent) return idle();
    entry.expired_sent = Boolean(
      state?.last_step === 'renewal_expired'
      || await EmailDelivery.exists({
        recipient: email,
        ...prefixRange('renewal:expired:'),
        status: 'sent',
      }),
    );
  }
  const step = nextRenewalAction(entry, cfg, now);
  if (!step) return idle();
  if (await renewalStepAlreadySent(user._id, email, step)) return idle();
  if (entry.kind === 'trial_ended') {
    if (cfg.trial_winback_enabled === false) return idle();
    const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
    const cutoffMs = cfg.trial_cutoff ? new Date(cfg.trial_cutoff).getTime() : NaN;
    if (!endedMs || !Number.isFinite(cutoffMs) || endedMs < cutoffMs) return idle();
    if (!trialWinbackDue(entry, cfg, now) && now.getTime() < endedMs) return idle();
    const dueAt = endedMs + Number(cfg.trial_winback_days || 3) * DAY;
    if (now.getTime() > dueAt + PRIORITY_GRACE_MS) return idle();
    const sent = await EmailDelivery.exists({
      recipient: email,
      ...prefixRange('renewal:trialwb:'),
      status: 'sent',
    });
    if (sent || state?.last_step === 'trial_winback') return idle();
    return waiting('Waiting because a trial win-back email is due.', new Date(dueAt + PRIORITY_GRACE_MS));
  }
  if (entry.kind === 'trial_active') return idle();
  const dueAt = renewalDueAt(entry, step, cfg);
  if (dueAt && now.getTime() > dueAt + PRIORITY_GRACE_MS) return idle();
  const queued = await EmailDelivery.exists({
    recipient: email,
    ...prefixRange('renewal:'),
    status: { $in: ['queued', 'sending'] },
  });
  if (!queued && state?.last_step === step) return idle();
  return waiting('Waiting because a renewal email is due.', dueAt ? new Date(dueAt + PRIORITY_GRACE_MS) : new Date(now.getTime() + DAY));
}

async function renewalStepAlreadySent(userId, email, step) {
  const idText = String(userId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefixes = {
    renewal_upcoming_7d: 'renewal:7d:',
    renewal_upcoming_1d: 'renewal:1d:',
    renewal_past_due: 'renewal:past_due:',
    renewal_expired: 'renewal:expired:',
    cancellation_winback: 'renewal:winback:',
    cancellation_feedback: 'renewal:cancel_feedback:',
    trial_winback: 'renewal:trialwb:',
  };
  const prefix = prefixes[step];
  if (!prefix) return false;
  return Boolean(await EmailDelivery.exists({
    recipient: email,
    ...prefixRange(prefix),
    status: 'sent',
  }));
}

function renewalDueAt(entry, step, cfg) {
  const endMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
  if (!endMs) return null;
  if (step === 'renewal_upcoming_7d') return endMs - 7 * DAY;
  if (step === 'renewal_upcoming_1d') return endMs - DAY;
  if (step === 'renewal_expired') return endMs + DAY;
  if (step === 'cancellation_winback') return endMs + Number(cfg.winback_days || 14) * DAY;
  if (step === 'renewal_past_due') return endMs;
  return null;
}

/**
 * True while a trial or renewal email should go out before the next role-campaign email.
 * Role enrollments stay active and resume on their own once this returns inactive.
 */
export async function conversionPriority({ email, userId = null, now = new Date() } = {}) {
  const address = normal(email);
  if (!address || await isSuppressed(address)) return idle();
  const user = userId
    ? await User.findById(userId).select('email role client_trial_ends_at is_active suspended_at').lean()
    : await User.findOne({ email: address }).select('email role client_trial_ends_at is_active suspended_at').lean();
  if (!user || user.is_active === false || user.suspended_at) return idle();
  const trial = await trialPriority(user, address, now);
  if (trial.active) return trial;
  return renewalPriority(user, address, now);
}

export async function conversionPriorityBatch(rows, now = new Date()) {
  const result = new Map();
  const people = (rows || []).map((row) => ({ email: normal(row.email), userId: row.userId || row.user_id || null })).filter((row) => row.email);
  if (!people.length) return result;
  const emails = [...new Set(people.map((row) => row.email))];
  const [suppressed, usersByEmail, usersById, trialCfg, renewalCfg] = await Promise.all([
    EmailSuppression.find({ email: { $in: emails } }).select('email').lean(),
    User.find({ email: { $in: emails } }).select('email role client_trial_ends_at client_trial_started_at is_active suspended_at').lean(),
    User.find({ _id: { $in: people.map((row) => row.userId).filter(Boolean) } }).select('email role client_trial_ends_at client_trial_started_at is_active suspended_at').lean(),
    loadLifecycleConfig('trial_sequence'),
    loadRenewalConfig(),
  ]);
  const suppressedSet = new Set(suppressed.map((row) => normal(row.email)));
  const userEmailMap = new Map(usersByEmail.map((user) => [normal(user.email), user]));
  const userIdMap = new Map(usersById.map((user) => [String(user._id), user]));
  const resolved = people.map((row) => ({ ...row, user: row.userId ? (userIdMap.get(String(row.userId)) || null) : (userEmailMap.get(row.email) || null) }));
  const userIds = [...new Set(resolved.map((row) => row.user?._id).filter(Boolean))];
  const [holds, proSubs, clientSubs, paidPro, paidClient, states, deliveries] = await Promise.all([
    userIds.length ? CampaignLifecycleHold.find({ campaign_key: 'trial_sequence', hold: { $in: ['paused', 'stopped'] }, $or: [{ contact_key: { $in: userIds.map(String) } }, { email: { $in: emails } }] }).select('contact_key email').lean() : [],
    userIds.length ? Subscription.find({ user_id: { $in: userIds } }).lean() : [],
    userIds.length ? ClientSubscription.find({ user_id: { $in: userIds } }).lean() : [],
    userIds.length ? Subscription.find({ user_id: { $in: userIds }, status: { $in: PAID_STATUSES } }).select('user_id').lean() : [],
    userIds.length ? ClientSubscription.find({ user_id: { $in: userIds }, status: { $in: PAID_STATUSES } }).select('user_id').lean() : [],
    userIds.length ? CampaignRenewalState.find({ user_id: { $in: userIds } }).select('user_id hold last_step').lean() : [],
    EmailDelivery.find({ recipient: { $in: emails }, ...prefixRange('renewal:') }).select('recipient status idempotency_key').lean(),
  ]);
  const heldEmails = new Set(holds.map((row) => normal(row.email)).filter(Boolean));
  const heldIds = new Set(holds.map((row) => String(row.contact_key || '')).filter(Boolean));
  const proBy = new Map(proSubs.map((row) => [String(row.user_id), row]));
  const clientBy = new Map(clientSubs.map((row) => [String(row.user_id), row]));
  const paidIds = new Set([...paidPro, ...paidClient].map((row) => String(row.user_id)));
  const stateBy = new Map(states.map((row) => [String(row.user_id), row]));
  const deliveriesBy = new Map();
  for (const row of deliveries) {
    const email = normal(row.recipient);
    const list = deliveriesBy.get(email) || [];
    list.push(row);
    deliveriesBy.set(email, list);
  }
  const sentPrefix = (email, prefix) => (deliveriesBy.get(email) || []).some((row) => row.status === 'sent' && String(row.idempotency_key || '').startsWith(prefix));
  const queuedRenewal = (email) => (deliveriesBy.get(email) || []).some((row) => ['queued', 'sending'].includes(row.status));

  for (const row of resolved) {
    if (suppressedSet.has(row.email) || !row.user || row.user.is_active === false || row.user.suspended_at) {
      result.set(row.email, idle());
      continue;
    }
    const user = row.user;
    const uid = String(user._id);
    if (trialCfg.status === 'live' && !heldEmails.has(row.email) && !heldIds.has(uid) && !paidIds.has(uid)) {
      let end = null;
      if (user.role === 'client') {
        if (user.client_trial_ends_at) end = new Date(user.client_trial_ends_at);
        else {
          const sub = proBy.get(uid);
          if (sub?.trial_end && !sub.stripe_subscription_id && !CLIENT_PAID.includes(String(clientBy.get(uid)?.status || ''))) end = new Date(sub.trial_end);
        }
      } else {
        const sub = proBy.get(uid);
        if (sub?.trial_end && !sub.stripe_subscription_id && ['free_trial', 'trialing', 'expired'].includes(String(sub.status || ''))) end = new Date(sub.trial_end);
      }
      if (end && !Number.isNaN(end.getTime()) && end.getTime() > now.getTime()) {
        result.set(row.email, waiting('Waiting because a free trial is running.', new Date(end.getTime() + PRIORITY_GRACE_MS)));
        continue;
      }
    }
    if (renewalCfg.status !== 'live') {
      result.set(row.email, idle());
      continue;
    }
    const state = stateBy.get(uid) || null;
    if (state?.hold === 'paused' || state?.hold === 'stopped') {
      result.set(row.email, idle());
      continue;
    }
    const entry = resolveRenewalMembership(user, proBy.get(uid) || null, clientBy.get(uid) || null, now, { includeAllPhases: true });
    if (!entry) {
      result.set(row.email, idle());
      continue;
    }
    entry.last_step = state?.last_step || '';
    if (entry.kind === 'expired') {
      const winbackSent = state?.last_step === 'cancellation_winback' || sentPrefix(row.email, 'renewal:winback:');
      if (winbackSent) {
        result.set(row.email, idle());
        continue;
      }
      entry.expired_sent = Boolean(state?.last_step === 'renewal_expired' || sentPrefix(row.email, 'renewal:expired:'));
    }
    const step = nextRenewalAction(entry, renewalCfg, now);
    if (!step) {
      result.set(row.email, idle());
      continue;
    }
    const prefixes = {
      renewal_upcoming_7d: 'renewal:7d:',
      renewal_upcoming_1d: 'renewal:1d:',
      renewal_past_due: 'renewal:past_due:',
      renewal_expired: 'renewal:expired:',
      cancellation_winback: 'renewal:winback:',
      cancellation_feedback: 'renewal:cancel_feedback:',
      trial_winback: 'renewal:trialwb:',
    };
    if (prefixes[step] && sentPrefix(row.email, prefixes[step])) {
      result.set(row.email, idle());
      continue;
    }
    if (entry.kind === 'trial_ended') {
      if (renewalCfg.trial_winback_enabled === false) {
        result.set(row.email, idle());
        continue;
      }
      const endedMs = entry.expires_at ? new Date(entry.expires_at).getTime() : 0;
      const cutoffMs = renewalCfg.trial_cutoff ? new Date(renewalCfg.trial_cutoff).getTime() : NaN;
      if (!endedMs || !Number.isFinite(cutoffMs) || endedMs < cutoffMs) {
        result.set(row.email, idle());
        continue;
      }
      if (!trialWinbackDue(entry, renewalCfg, now) && now.getTime() < endedMs) {
        result.set(row.email, idle());
        continue;
      }
      const dueAt = endedMs + Number(renewalCfg.trial_winback_days || 3) * DAY;
      if (now.getTime() > dueAt + PRIORITY_GRACE_MS) {
        result.set(row.email, idle());
        continue;
      }
      if (sentPrefix(row.email, 'renewal:trialwb:') || state?.last_step === 'trial_winback') {
        result.set(row.email, idle());
        continue;
      }
      result.set(row.email, waiting('Waiting because a trial win-back email is due.', new Date(dueAt + PRIORITY_GRACE_MS)));
      continue;
    }
    if (entry.kind === 'trial_active') {
      result.set(row.email, idle());
      continue;
    }
    const dueAt = renewalDueAt(entry, step, renewalCfg);
    if (dueAt && now.getTime() > dueAt + PRIORITY_GRACE_MS) {
      result.set(row.email, idle());
      continue;
    }
    if (!queuedRenewal(row.email) && state?.last_step === step) {
      result.set(row.email, idle());
      continue;
    }
    result.set(row.email, waiting('Waiting because a renewal email is due.', dueAt ? new Date(dueAt + PRIORITY_GRACE_MS) : new Date(now.getTime() + DAY)));
  }
  return result;
}
