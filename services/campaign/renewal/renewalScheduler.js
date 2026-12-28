import Subscription from '../../../models/Subscription.js';
import ClientSubscription from '../../../models/ClientSubscription.js';
import EmailCampaignEnrollment from '../../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignEvent from '../../../models/CampaignEvent.js';
import CampaignRenewalConfig from '../../../models/CampaignRenewalConfig.js';
import CampaignRenewalState from '../../../models/CampaignRenewalState.js';
import EmailSuppression from '../../../models/EmailSuppression.js';
import { enqueueEmail } from '../../email/emailDeliveryService.js';
import { isSuppressed, recordCampaignEvent } from '../campaignLedger.js';
import { underDailyCap } from '../campaignEligibility.js';
import { preferenceAllows } from '../emailPreferences.js';
import {
  ACTIVE_STATUSES,
  CANCELED_STATUSES,
  RENEWAL_CAMPAIGN_KEY,
  STEP_KEY,
  TRIAL_KINDS,
} from './renewalConstants.js';
import { isUserSuspendedOrBlocked } from './renewalAccountGuard.js';
import { loadRenewalConfig } from './renewalConfig.js';
import {
  hasPaidPlanRecord,
  nextRenewalAction,
  periodTag,
  phaseOverrideKey,
  renewalDedupeKey,
  stepForPhase,
  thresholdPassed,
  trialWinbackDue,
} from './renewalMembership.js';
import { renderRenewalEmail, renewalTemplateFor } from './renewalTemplates.js';
import { loadEligibleRenewalEntries } from './renewalContacts.js';

async function alreadySent(key) {
  if (await EmailDelivery.exists({ idempotency_key: key })) return true;
  return Boolean(await CampaignEvent.exists({ campaign_id: RENEWAL_CAMPAIGN_KEY, kind: 'queued', detail: key }));
}

export async function sendRenewalStep({ user, stepId, dedupeKey, category = 'promotional', skipCap = false, now = new Date() }) {
  if (isUserSuspendedOrBlocked(user)) return false;
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) return false;
  if (await alreadySent(dedupeKey)) return false;
  if (user?._id && await CampaignRenewalState.exists({ user_id: user._id, hold: { $in: ['paused', 'stopped'] } })) return false;
  if (await isSuppressed(email)) return false;
  if (category && !(await preferenceAllows(email, category))) return false;
  if (!skipCap && !(await underDailyCap(email, now))) return false;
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
  if (isUserSuspendedOrBlocked(user)) return false;
  if (nextRenewalAction(entry, cfg, now) !== 'trial_winback') return false;
  if (!trialWinbackDue(entry, cfg, now)) return false;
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

async function sendEligibleRenewal({ user, audience, entry, cfg, now, phaseOverride = '' }) {
  if (isUserSuspendedOrBlocked(user)) return false;
  const tag = periodTag(entry.expires_at) || periodTag(now);
  if (!tag) return false;
  if (TRIAL_KINDS.includes(entry.kind)) {
    if (phaseOverride && phaseOverride !== 'phase1') return false;
    return sendEligibleTrialWinback({ user, audience, entry, cfg, now });
  }
  const audienceKey = audience === 'client' ? 'client' : 'pro';
  let stepId = nextRenewalAction(entry, cfg, now);
  if (entry.kind === 'expired') {
    const expiryKey = renewalDedupeKey('expired', audienceKey, user._id, tag);
    if (!(await alreadySent(expiryKey)) && !thresholdPassed('renewal_expired', entry, cfg, cfg.trigger_cutoff)) {
      stepId = 'renewal_expired';
    }
  }
  if (phaseOverride) stepId = stepForPhase(phaseOverride, entry, cfg, now, stepId);
  if (!stepId || !STEP_KEY[stepId]) return false;
  if (thresholdPassed(stepId, entry, cfg, cfg.trigger_cutoff)) return false;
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
  const cfg = await loadRenewalConfig();
  if (cfg.status !== 'live') return { sent: 0, disabled: true, status: cfg.status };

  let sent = 0;
  let entries = await loadEligibleRenewalEntries(now);
  const overridden = await CampaignRenewalState.find({ phase_override: { $in: ['phase1', 'phase2', 'phase3'] } }).select('user_id').lean();
  if (overridden.length) {
    const have = new Set(entries.map((entry) => String(entry.user?._id)));
    const missing = new Set(overridden.map((row) => String(row.user_id)).filter((id) => !have.has(id)));
    if (missing.size) {
      const history = await loadEligibleRenewalEntries(now, { history: true });
      entries = entries.concat(history.filter((entry) => missing.has(String(entry.user?._id))));
    }
  }
  const emails = [...new Set(entries.map((entry) => String(entry.user?.email || '').trim().toLowerCase()).filter(Boolean))];
  const userIds = entries.map((entry) => entry.user?._id).filter(Boolean);
  const [holds, suppressed] = await Promise.all([
    userIds.length ? CampaignRenewalState.find({ user_id: { $in: userIds } }).select('user_id hold phase_override').lean() : [],
    emails.length ? EmailSuppression.find({ email: { $in: emails } }).select('email').lean() : [],
  ]);
  const held = new Set(holds.filter((row) => row.hold === 'paused' || row.hold === 'stopped').map((row) => String(row.user_id)));
  const overrides = new Map(holds.map((row) => [String(row.user_id), phaseOverrideKey(row)]).filter(([, key]) => key));
  const blocked = new Set(suppressed.map((row) => String(row.email || '').toLowerCase()));
  const deadline = Date.now() + 20 * 1000;
  for (const entry of entries) {
    if (Date.now() > deadline) break;
    if (held.has(String(entry.user?._id)) || blocked.has(String(entry.user?.email || '').trim().toLowerCase())) continue;
    const user = entry.user;
    if (!user?.email || isUserSuspendedOrBlocked(user)) continue;
    await syncSubscriptionTransition({ user, audience: entry.audience, status: entry.status, tier: entry.tier, cancelAtEnd: entry.cancel_at_period_end, now });
    if (await sendEligibleRenewal({ user, audience: entry.audience, entry, cfg, now, phaseOverride: overrides.get(String(user._id)) || '' })) sent += 1;
  }

  await CampaignRenewalConfig.updateOne({ key: RENEWAL_CAMPAIGN_KEY }, { $set: { last_run_at: now } }, { upsert: true });
  return { sent };
}
