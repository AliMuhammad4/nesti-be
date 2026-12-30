import Subscription from '../../../models/Subscription.js';
import ClientSubscription from '../../../models/ClientSubscription.js';
import EmailCampaignEnrollment from '../../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignEvent from '../../../models/CampaignEvent.js';
import CampaignRenewalConfig from '../../../models/CampaignRenewalConfig.js';
import CampaignRenewalState from '../../../models/CampaignRenewalState.js';
import EmailSuppression from '../../../models/EmailSuppression.js';
import { enqueueEmail, holdQueuedCampaignEmail } from '../../email/emailDeliveryService.js';
import { campaignHoldReason } from '../campaignSendStatus.js';
import { isSuppressed, recordCampaignEvent } from '../campaignLedger.js';
import { preferenceAllows } from '../emailPreferences.js';
import {
  ACTIVE_STATUSES,
  CANCELED_STATUSES,
  RENEWAL_CAMPAIGN_KEY,
  STEP_KEY,
  TRIAL_KINDS,
} from './renewalConstants.js';
import { isSignedUpAccount, isUserSuspendedOrBlocked } from './renewalAccountGuard.js';
import { clearRenewalConfigCache, loadRenewalConfig } from './renewalConfig.js';
import {
  hasPaidPlanRecord,
  nextRenewalAction,
  legacyRenewalMonthKey,
  periodTag,
  renewalAnyExpiredDelivered,
  renewalAnyWinbackDelivered,
  renewalExpiredDelivered,
  renewalPeriodTag,
  renewalWinbackDelivered,
  renewalDedupeKey,
  thresholdPassed,
  trialWinbackDue,
} from './renewalMembership.js';
import { renderRenewalEmail, renewalTemplateFor } from './renewalTemplates.js';
import { loadEligibleRenewalEntries } from './renewalContacts.js';
import { lifecycleDeliveryKeyFilter, prefixRange } from '../deliveryKeyRange.js';

async function alreadySent(key) {
  if (await EmailDelivery.exists({ idempotency_key: key })) return true;
  if (await CampaignEvent.exists({ campaign_id: RENEWAL_CAMPAIGN_KEY, kind: 'queued', detail: key })) return true;
  const legacy = legacyRenewalMonthKey(key);
  return Boolean(legacy) && Boolean(await EmailDelivery.exists({ idempotency_key: legacy, status: { $in: ['queued', 'sending', 'sent'] } }));
}

export async function sendRenewalStep({ user, stepId, dedupeKey, category = 'promotional', now = new Date() }) {
  if (!isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) return false;
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) return false;
  if (await alreadySent(dedupeKey)) return false;
  if (user?._id && await CampaignRenewalState.exists({ user_id: user._id, hold: { $in: ['paused', 'stopped'] } })) return false;
  if (await isSuppressed(email)) return false;
  if (category && !(await preferenceAllows(email, category))) return false;
  const holdReason = await campaignHoldReason(email, now, { roleOverlap: false });
  const template = await renewalTemplateFor(stepId);
  if (!template) return false;
  const rendered = renderRenewalEmail(template, user, false);
  const result = await enqueueEmail({
    email,
    subject: rendered.subject,
    htmlMessage: rendered.html,
    message: rendered.text,
    source: 'campaign_journey',
    idempotencyKey: dedupeKey,
  });
  if (!result?.queued) return false;
  if (holdReason) await holdQueuedCampaignEmail(dedupeKey, holdReason);
  if (!result.duplicate || !(await CampaignEvent.exists({ campaign_id: RENEWAL_CAMPAIGN_KEY, kind: 'queued', detail: dedupeKey }))) {
    await recordCampaignEvent({
      campaign_id: RENEWAL_CAMPAIGN_KEY,
      step_id: stepId,
      variant: 'a',
      email,
      kind: 'queued',
      detail: dedupeKey,
      occurred_at: now,
    }).catch(() => null);
  }
  return !result.duplicate;
}

function stageForSub(audience, status, tier, cancelAtEnd) {
  if (cancelAtEnd || CANCELED_STATUSES.includes(status)) return 'canceled';
  if (status === 'past_due' || status === 'unpaid') return 'past_due';
  if (ACTIVE_STATUSES.includes(status)) return `${audience}:${tier || 'basic'}`;
  if (status === 'free_trial') return 'trial_expiring';
  return `${audience}:free`;
}

export async function syncSubscriptionTransition({ user, audience, status, tier, cancelAtEnd = false, now = new Date() }) {
  if (!user?._id || isUserSuspendedOrBlocked(user)) return null;
  const email = String(user.email || '').trim().toLowerCase();
  const stage = stageForSub(audience, status, tier, cancelAtEnd);
  const prev = await CampaignRenewalState.findOne({ user_id: user._id }).lean();
  const seen = prev?.last_status ? prev : null;
  const changed = !seen || prev.last_status !== status || prev.last_tier !== tier || Boolean(prev.last_cancel_at_period_end) !== Boolean(cancelAtEnd);
  const wasPaid = seen && ACTIVE_STATUSES.includes(seen.last_status);
  const isPaid = ACTIVE_STATUSES.includes(status) && !cancelAtEnd;
  const tierOrder = audience === 'client'
    ? { '': 0, free: 0, essential: 1, basic: 1, plus: 2, standard: 2, premium: 3, pro: 3 }
    : { '': 0, free: 0, basic: 1, standard: 2, enterprise: 3 };
  const upgraded = Boolean(seen) && isPaid && ((tierOrder[tier] || 0) > (tierOrder[prev?.last_tier || ''] || 0) || !wasPaid);
  const newlyCanceled = (cancelAtEnd || CANCELED_STATUSES.includes(status))
    && seen
    && !(prev.last_cancel_at_period_end || CANCELED_STATUSES.includes(prev.last_status));

  if (isPaid) {
    await EmailCampaignEnrollment.updateMany(
      { email, status: { $in: ['active', 'paused'] } },
      { $set: { status: 'stopped', stop_reason: 'paid' } },
    ).catch(() => null);
  }

  if (changed) {
    const patch = {
      email,
      audience,
      last_status: status,
      last_tier: tier,
      last_cancel_at_period_end: Boolean(cancelAtEnd),
      current_stage: stage,
      transitioned_at: now,
    };
    if (upgraded) patch.last_upgraded_at = now;
    if (newlyCanceled) patch.last_canceled_at = now;
    await CampaignRenewalState.findOneAndUpdate(
      { user_id: user._id },
      { $set: patch },
      { upsert: true },
    );
  }
  return { prev, stage, changed, upgraded, newlyCanceled };
}

async function sendEligibleTrialWinback({ user, audience, entry, cfg, now }) {
  if (!isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) return false;
  if (nextRenewalAction(entry, cfg, now) !== 'trial_winback') return false;
  if (!trialWinbackDue(entry, cfg, now)) return false;
  if (await EmailDelivery.exists({
    recipient: String(user.email || '').trim().toLowerCase(),
    ...lifecycleDeliveryKeyFilter('trial_sequence'),
    status: { $in: ['queued', 'sending', 'sent'] },
    createdAt: { $gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
  })) return false;
  if (thresholdPassed('trial_winback', entry, cfg, cfg.trigger_cutoff)) return false;
  const [proSub, clientSub] = await Promise.all([
    Subscription.findOne({ user_id: user._id }).select('status stripe_subscription_id').lean(),
    ClientSubscription.findOne({ user_id: user._id }).select('status stripe_subscription_id').lean(),
  ]);
  if (hasPaidPlanRecord(proSub, clientSub)) return false;
  const audienceKey = audience === 'client' ? 'client' : 'pro';
  const sent = await sendRenewalStep({
    user: { ...user, audience, expires_at: entry.expires_at },
    stepId: 'trial_winback',
    dedupeKey: renewalDedupeKey('trialwb', audienceKey, user._id, periodTag(entry.expires_at)),
    category: 'promotional',
    now,
  });
  if (sent) {
    await CampaignRenewalState.findOneAndUpdate(
      { user_id: user._id },
      { $set: { email: String(user.email || '').toLowerCase(), audience, last_status: entry.status, last_tier: 'trial', current_stage: 'trial_winback', last_step: 'trial_winback', transitioned_at: now } },
      { upsert: true },
    );
  }
  return sent;
}

async function sendEligibleRenewal({ user, audience, entry, cfg, now }) {
  if (!isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) return false;
  const tag = renewalPeriodTag(entry);
  if (!tag) return false;
  if (TRIAL_KINDS.includes(entry.kind)) {
    return sendEligibleTrialWinback({ user, audience, entry, cfg, now });
  }
  const audienceKey = audience === 'client' ? 'client' : 'pro';
  let stepId = nextRenewalAction(entry, cfg, now);
  if (entry.kind === 'expired') {
    if (await renewalWinbackDelivered(audienceKey, user._id, tag) || await renewalAnyWinbackDelivered(user._id)) return false;
    const expiryKey = renewalDedupeKey('expired', audienceKey, user._id, tag);
    const expiredSent = Boolean(await EmailDelivery.exists({
      recipient: String(user.email || '').trim().toLowerCase(),
      ...prefixRange('renewal:expired:'),
      status: 'sent',
    }));
    const expiredQueued = await alreadySent(expiryKey) || await renewalExpiredDelivered(audienceKey, user._id, tag) || await renewalAnyExpiredDelivered(user._id);
    if (!expiredSent) {
      if (expiredQueued) return false;
      stepId = nextRenewalAction({ ...entry, expired_sent: false }, cfg, now);
    } else {
      stepId = nextRenewalAction({ ...entry, expired_sent: true }, cfg, now);
    }
  }
  if (!stepId || !STEP_KEY[stepId]) return false;
  if (stepId !== 'renewal_expired' && thresholdPassed(stepId, entry, cfg, cfg.trigger_cutoff)) return false;
  const dedupeTag = entry.kind === 'active_upgrade' ? `${entry.tier || 'paid'}-${now.toISOString().slice(0, 7)}` : tag;
  const sent = await sendRenewalStep({
    user: { ...user, audience, plan: entry.tier, billing_period: entry.billing_period, expires_at: entry.expires_at, cancel_at_period_end: entry.cancel_at_period_end },
    stepId,
    dedupeKey: renewalDedupeKey(STEP_KEY[stepId], audienceKey, user._id, dedupeTag),
    category: 'promotional',
    now,
  });
  if (sent) {
    await CampaignRenewalState.findOneAndUpdate(
      { user_id: user._id },
      {
        $set: {
          email: String(user.email || '').toLowerCase(),
          audience,
          last_status: entry.status,
          last_tier: entry.tier,
          last_cancel_at_period_end: Boolean(entry.cancel_at_period_end),
          current_stage: stepId,
          subscription_id: entry.subscription_id,
          paid_period_end: entry.expires_at,
          last_paid_plan: entry.tier,
          last_billing_period: entry.billing_period,
          last_step: stepId,
          exited_at: null,
          transitioned_at: now,
        },
      },
      { upsert: true },
    );
  }
  return sent;
}

export async function runSubscriptionRenewal(now = new Date()) {
  // Read the saved status before sending, so a pause made on another server applies at once.
  clearRenewalConfigCache();
  const cfg = await loadRenewalConfig();
  if (cfg.status !== 'live') return { sent: 0, disabled: true, status: cfg.status };

  let sent = 0;
  let entries = await loadEligibleRenewalEntries(now, { history: true });
  const emails = [...new Set(entries.map((entry) => String(entry.user?.email || '').trim().toLowerCase()).filter(Boolean))];
  const userIds = entries.map((entry) => entry.user?._id).filter(Boolean);
  const [holds, suppressed] = await Promise.all([
    userIds.length ? CampaignRenewalState.find({ user_id: { $in: userIds } }).select('user_id hold').lean() : [],
    emails.length ? EmailSuppression.find({ email: { $in: emails } }).select('email').lean() : [],
  ]);
  const held = new Set(holds.filter((row) => row.hold === 'paused' || row.hold === 'stopped').map((row) => String(row.user_id)));
  const blocked = new Set(suppressed.map((row) => String(row.email || '').toLowerCase()));
  const deadline = Date.now() + 20 * 1000;
  for (const entry of entries) {
    if (Date.now() > deadline) break;
    if ((entry.display_only && entry.kind !== 'trial_ended') || held.has(String(entry.user?._id)) || blocked.has(String(entry.user?.email || '').trim().toLowerCase())) continue;
    const user = entry.user;
    if (!isSignedUpAccount(user) || isUserSuspendedOrBlocked(user)) continue;
    await syncSubscriptionTransition({ user, audience: entry.audience, status: entry.status, tier: entry.tier, cancelAtEnd: entry.cancel_at_period_end, now });
    if (await sendEligibleRenewal({ user, audience: entry.audience, entry, cfg, now })) sent += 1;
  }

  await CampaignRenewalConfig.updateOne({ key: RENEWAL_CAMPAIGN_KEY }, { $set: { last_run_at: now } }, { upsert: true });
  clearRenewalConfigCache();
  return { sent };
}
