import crypto from 'crypto';
import mongoose from 'mongoose';
import os from 'os';
import logger from '../../utils/logger.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { enqueueEmail, holdQueuedCampaignEmail } from '../email/emailDeliveryService.js';
import { campaignHoldReason, campaignHoldReasons } from './campaignSendStatus.js';
import { recordCampaignEvent } from './campaignLedger.js';
import { campaignDeliveryKey } from './campaignCore.js';
import { sendBlockReason, sendBlockReasons } from './campaignEligibility.js';
import { preferenceAllows, preferenceAllowsMany } from './emailPreferences.js';
import { runScheduledCampaigns, runWeeklySchedule } from './weeklySchedule.js';
import { runSubscriptionRenewal } from './subscriptionRenewal.js';
import { applyAbContent, resolveAbTest } from './abTesting.js';
import { resolveCampaign, nextStepDelayMs, stepsFor } from './campaignCatalog.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { dailyCapForRates, nextWeekdayWindow, zoneForRegion } from './campaignSchedule.js';
import { activeAnnualPercent, publishedContent, renderCampaignEmail } from './campaignMail.js';
import { greetingName } from './contactName.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import { runCampaignLifecycle } from './campaignLifecycle.js';
import { conversionPriority, conversionPriorityBatch } from './campaignPriority.js';

const DAILY_CAP = Number(process.env.CAMPAIGN_DAILY_CAP || 50);
const LOCK_ID = 'campaign:runner';
export const LOCK_MS = 5 * 60 * 1000;
const LIFECYCLE_MS = 10 * 60 * 1000;

function reducedNext(index) {
  return [3, 7, 10].find((item) => item > index);
}

export function followingIndex(index, clicked, stepCount) {
  if (index >= stepCount - 1) return null;
  if (clicked || index < 2) return index + 1;
  return reducedNext(index) ?? null;
}

async function sentToday(campaignKey) {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const [sent, delivered, bounced, complained] = await Promise.all([
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'queued', createdAt: { $gte: start } }),
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'delivered', createdAt: { $gte: start } }),
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'bounced', createdAt: { $gte: start } }),
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'complained', createdAt: { $gte: start } }),
  ]);
  return { sent, cap: dailyCapForRates({ sent, delivered, bounced, complained, base: DAILY_CAP }) };
}

function advanceEnrollment(row, steps, now) {
  const next = followingIndex(row.step_index, row.clicked, steps.length);
  if (next == null) row.status = 'completed';
  else {
    row.next_send_at = new Date(now.getTime() + nextStepDelayMs(row.step_index, next));
    row.step_index = next;
  }
}

async function currentFirstName(row) {
  const lead = row.inquiry_id
    ? await EnterpriseInquiry.findById(row.inquiry_id).select('full_name user_id').lean()
    : null;
  const user = row.user_id || lead?.user_id
    ? await User.findById(row.user_id || lead.user_id).select('first_name').lean()
    : await User.findOne({ email: row.email }).select('first_name').lean();
  return greetingName(lead?.full_name) !== 'there'
    ? greetingName(lead?.full_name)
    : greetingName(user?.first_name) !== 'there'
      ? greetingName(user?.first_name)
      : greetingName(row.first_name);
}

async function salesBlock(row) {
  const leads = await EnterpriseInquiry.find({ email: row.email }).select('close_outcome email_opted_out closed_at voice_pipeline.do_not_call pipeline_stage voice_outcome voice_outcome_at call_queue.last_called_at voice_pipeline.updated_at reopened_at createdAt').lean();
  if (!leads.length) return null;
  if (leads.some((lead) => lead.voice_pipeline?.do_not_call)) return 'stop';
  if (leads.some((lead) => lead.close_outcome === 'won' || lead.close_outcome === 'lost')) {
    const closedAt = Math.max(...leads.map((lead) => new Date(lead.closed_at || 0).getTime()));
    const restarted = await CampaignEvent.findOne({ campaign_id: row.campaign_key, email: row.email, kind: 'restarted', detail: 'admin' }).sort({ createdAt: -1 }).select('createdAt occurred_at').lean();
    const restartedAt = restarted ? new Date(restarted.occurred_at || restarted.createdAt).getTime() : 0;
    if (!restartedAt || restartedAt < closedAt) return 'stop';
  }
  // Sales conversations pause role emails for 7 days after the last conversation or call result.
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const lastTouch = (lead) => Math.max(
    new Date(lead.voice_outcome_at || 0).getTime(),
    new Date(lead.call_queue?.last_called_at || 0).getTime(),
    new Date(lead.voice_pipeline?.updated_at || 0).getTime(),
    new Date(lead.reopened_at || 0).getTime(),
    new Date(lead.createdAt || 0).getTime(),
  );
  if (leads.some((lead) => (lead.pipeline_stage === 'calling' || lead.voice_outcome === 'callback') && lastTouch(lead) > weekAgo)) return 'pause';
  if (leads.some((lead) => (lead.pipeline_stage === 'ready' || ['interested', 'plan_recommended'].includes(lead.voice_outcome)) && new Date(lead.voice_outcome_at || 0).getTime() > weekAgo)) return 'pause';
  return null;
}

export async function sendDueCampaignBatch(now = new Date()) {
  const releases = await CampaignRelease.find({ status: 'live', paused: { $ne: true }, ended: { $ne: true } }).select('key').lean();
  const usage = new Map();
  const campaigns = new Map();
  for (const release of releases) {
    const resolved = await resolveCampaign(release.key);
    if (!resolved) continue;
    campaigns.set(release.key, resolved);
    const today = await sentToday(release.key);
    usage.set(release.key, today);
  }
  if (!usage.size) return 0;
  const due = await EmailCampaignEnrollment.find({
    status: 'active',
    campaign_key: { $in: [...usage.keys()] },
    next_send_at: { $lte: now },
  }).sort({ next_send_at: 1 }).limit(100);
  const annualPercent = await activeAnnualPercent();
  const contentCache = new Map();
  const dueLookups = due.map((row) => ({ email: row.email, userId: row.user_id, campaignKey: row.campaign_key }));
  const dueEmails = due.map((row) => row.email);
  const [blockReasons, preferenceMap, priorityMap, holdReasons] = await Promise.all([
    sendBlockReasons(dueLookups, { allowUnpaidAccount: true }),
    preferenceAllowsMany(dueEmails, 'promotional'),
    conversionPriorityBatch(dueLookups, now),
    campaignHoldReasons(dueEmails, now, { weeklySameDay: true }),
  ]);
  let sent = 0;
  for (const row of due) {
    if (sent >= 25) break;
    await new Promise((resolve) => setImmediate(resolve));
    const campaign = campaigns.get(row.campaign_key);
    const today = usage.get(row.campaign_key);
    if (!campaign || !today) continue;
    const openAt = nextWeekdayWindow(now, zoneForRegion(row.region));
    if (openAt.getTime() - now.getTime() > 60 * 1000) {
      row.next_send_at = openAt;
      await row.save();
      continue;
    }
    const address = String(row.email || '').trim().toLowerCase();
    const blocked = blockReasons.get(address) || '';
    if (blocked) {
      row.status = 'stopped';
      row.stop_reason = await stopReasonForBlock(blocked, row, address);
      await row.save();
      continue;
    }
    if (preferenceMap.get(address) === false) {
      row.next_send_at = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      row.held = true;
      row.stop_reason = 'Waiting because promotional emails are turned off for this contact.';
      await row.save();
      continue;
    }
    const priority = priorityMap.get(address) || await conversionPriority({ email: row.email, userId: row.user_id, now });
    if (priority.active) {
      row.next_send_at = priority.until && priority.until > now ? priority.until : new Date(now.getTime() + 15 * 60 * 1000);
      row.held = true;
      row.stop_reason = priority.reason;
      await row.save();
      continue;
    }
    if (row.held && row.stop_reason) {
      row.held = false;
      row.stop_reason = '';
    }
    const holdReason = holdReasons.has(address) ? holdReasons.get(address) : await campaignHoldReason(row.email, now, { roleOverlap: false, weeklySameDay: true });
    const sales = await salesBlock(row);
    if (sales === 'stop') {
      row.status = 'stopped';
      row.stop_reason = 'sales';
      await row.save();
      continue;
    }
    if (sales === 'pause') {
      row.next_send_at = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      row.held = true;
      row.stop_reason = 'Waiting while sales is in conversation.';
      await row.save();
      continue;
    }
    const steps = stepsFor(campaign);
    const step = steps[row.step_index];
    if (!step) {
      row.status = 'completed';
      await row.save();
      continue;
    }
    const cycle = Number(row.enrollment_cycle) || 0;
    let ab;
    try {
      ab = await resolveAbTest({
        campaignKey: campaign.key,
        stepId: step.id,
        email: row.email,
        fallbackVariant: row.variant || 'a',
        now,
        timeZone: zoneForRegion(row.region),
      });
    } catch (error) {
      logger.warn('Campaign A/B lookup failed', { campaign: campaign.key, step: step.id, message: error?.message });
      row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
      await row.save();
      continue;
    }
    if (ab.deferUntil) {
      row.next_send_at = ab.deferUntil;
      await row.save();
      continue;
    }
    if (ab.active && ab.variant !== row.variant) {
      const priorKey = campaignDeliveryKey(campaign.key, step.id, row.email, row.variant, cycle);
      if (!(await EmailDelivery.exists({ idempotency_key: priorKey }))) row.variant = ab.variant;
    }
    const idempotencyKey = campaignDeliveryKey(campaign.key, step.id, row.email, row.variant, cycle);
    const delivery = await EmailDelivery.findOne({ idempotency_key: idempotencyKey }).select('status provider_message_id last_error updatedAt').lean();
    const eventFields = { campaign_id: campaign.key, step_id: step.id, variant: row.variant, email: row.email, cycle };
    const eventKey = { campaign_id: campaign.key, step_id: step.id, variant: row.variant, email: row.email, cycle: cycle > 0 ? cycle : { $in: [0, null] } };
    if (delivery?.status === 'sent') {
      if (!(await CampaignEvent.exists({ ...eventKey, kind: 'sent' }))) {
        await recordCampaignEvent({ ...eventFields, kind: 'sent', message_id: delivery.provider_message_id, occurred_at: delivery.updatedAt || now });
      }
      advanceEnrollment(row, steps, delivery.updatedAt || now);
      await row.save();
      continue;
    }
    if (today.sent >= today.cap) {
      row.next_send_at = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      await row.save();
      continue;
    }
    if (delivery && ['queued', 'sending'].includes(delivery.status)) {
      row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
      await row.save();
      continue;
    }
    if (delivery?.status === 'uncertain') {
      const uncertainAt = new Date(delivery.updatedAt || now);
      if (now.getTime() - uncertainAt.getTime() < 24 * 60 * 60 * 1000) {
        row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
        await row.save();
        continue;
      }
      row.status = 'stopped';
      row.stop_reason = 'uncertain_delivery';
      await row.save();
      continue;
    }
    if (delivery?.status === 'failed') {
      const failedAt = new Date(delivery.updatedAt || now);
      if (!(await CampaignEvent.exists({ ...eventKey, kind: 'failed', occurred_at: failedAt }))) {
        await recordCampaignEvent({ ...eventFields, kind: 'failed', occurred_at: failedAt, detail: delivery.last_error });
      }
      const failures = await CampaignEvent.countDocuments({ ...eventKey, kind: 'failed' });
      if (failures >= 3) {
        row.status = 'stopped';
        row.stop_reason = 'delivery_failed';
        await row.save();
        continue;
      }
      if (now.getTime() - failedAt.getTime() < 24 * 60 * 60 * 1000) {
        row.next_send_at = new Date(failedAt.getTime() + 24 * 60 * 60 * 1000);
        await row.save();
        continue;
      }
    }
    const person = { ...row.toObject(), first_name: await currentFirstName(row) };
    const contentKey = `${campaign.key}|${step.id}|${row.variant || 'a'}`;
    const baseContent = contentCache.has(contentKey) ? contentCache.get(contentKey) : await publishedContent(campaign, step, row.variant);
    contentCache.set(contentKey, baseContent);
    const content = ab.active ? applyAbContent(baseContent, ab.content) : baseContent;
    const rendered = renderCampaignEmail(campaign, step, person, row.variant, { content, annualPercent });
    let result = null;
    try {
      result = await enqueueEmail({
        email: row.email,
        subject: rendered.subject,
        message: rendered.text,
        htmlMessage: rendered.html,
        idempotencyKey,
        source: 'campaign',
      });
    } catch (error) {
      logger.warn('Campaign email could not be queued', { campaign: campaign.key, step: step.id, message: error?.message });
    }
    if (!result?.queued && !result?.alreadySent) {
      row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
      await row.save();
      continue;
    }
    if (result.queued && holdReason) await holdQueuedCampaignEmail(idempotencyKey, holdReason);
    if (result.alreadySent) {
      const sentDelivery = await EmailDelivery.findOne({ idempotency_key: idempotencyKey }).select('updatedAt').lean();
      advanceEnrollment(row, steps, sentDelivery?.updatedAt || now);
      await row.save();
      continue;
    }
    if (!result.duplicate) {
      await recordCampaignEvent({ ...eventFields, kind: 'queued' }).catch(() => null);
      today.sent += 1;
      sent += 1;
    } else if (!(await CampaignEvent.exists({ ...eventKey, kind: 'queued' }))) {
      await recordCampaignEvent({ ...eventFields, kind: 'queued' }).catch(() => null);
    }
    row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
    await row.save();
  }
  return sent;
}

export async function claimCampaignTick(now = new Date()) {
  const token = crypto.randomUUID();
  try {
    const result = await mongoose.connection.collection('job_locks').findOneAndUpdate(
      { _id: LOCK_ID, $or: [{ locked_until: { $lt: now } }, { locked_until: null }] },
      { $set: { locked_until: new Date(now.getTime() + LOCK_MS), token, host: os.hostname(), pid: process.pid, started_at: now } },
      { upsert: true, returnDocument: 'after' },
    );
    const lock = result && Object.prototype.hasOwnProperty.call(result, 'ok') && Object.prototype.hasOwnProperty.call(result, 'value') ? result.value : result;
    return lock ? { token, lifecycleAt: lock.lifecycle_at || null, lifecycleStep: Number(lock.lifecycle_step) || 0 } : null;
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }
}

export async function renewCampaignTick(token, now = new Date()) {
  await mongoose.connection.collection('job_locks').updateOne(
    { _id: LOCK_ID, token },
    { $set: { locked_until: new Date(now.getTime() + LOCK_MS) } },
  );
}

export async function releaseCampaignTick(token, patch = {}) {
  await mongoose.connection.collection('job_locks').updateOne(
    { _id: LOCK_ID, token },
    { $set: { locked_until: new Date(0), ...patch } },
  );
}

let indexesReady = false;

async function ensureCampaignIndexes() {
  if (indexesReady) return;
  indexesReady = true;
  const specs = [
    [{ message_id: 1, kind: 1, email: 1 }, { name: 'campaign_event_message_unique', unique: true, partialFilterExpression: { message_id: { $gt: '' } } }],
    [{ campaign_id: 1, step_id: 1, variant: 1, email: 1, cycle: 1, kind: 1 }, { name: 'campaign_event_sent_unique', unique: true, partialFilterExpression: { kind: 'sent' } }],
  ];
  for (const [keys, options] of specs) {
    try {
      await CampaignEvent.collection.createIndex(keys, options);
    } catch (error) {
      logger.warn('Campaign event index was not created', { index: options.name, message: error?.message });
    }
  }
}

async function stopReasonForBlock(blocked, row, address) {
  if (blocked !== 'paid') return blocked;
  const user = row.user_id ? { _id: row.user_id } : await User.findOne({ email: address }).collation({ locale: 'en', strength: 2 }).select('_id').lean();
  if (!user?._id) return blocked;
  const paidNow = ['active', 'trialing', 'past_due'];
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: user._id, status: { $in: paidNow } }),
    ClientSubscription.exists({ user_id: user._id, status: { $in: paidNow } }),
  ]);
  return pro || client ? 'paid' : 'signed_up';
}

async function runCampaignTick() {
  if (mongoose.connection.readyState !== 1) return;
  await ensureCampaignIndexes();
  const claim = await claimCampaignTick();
  if (!claim) return;
  const now = new Date();
  let lifecycleAt = claim.lifecycleAt;
  let lifecycleStep = claim.lifecycleStep || 0;
  const renew = setInterval(() => {
    renewCampaignTick(claim.token).catch((error) => logger.warn('Campaign lock renew failed', { message: error?.message }));
  }, 60 * 1000);
  renew.unref?.();
  try {
    await sendDueCampaignBatch(now);
    await runScheduledCampaigns(now).catch((error) => logger.warn('Scheduled campaign launches failed', { message: error?.message }));
    await runWeeklySchedule(now).catch((error) => logger.warn('Weekly schedule failed', { message: error?.message }));
    await runSubscriptionRenewal(now).catch((error) => logger.warn('Subscription renewal campaign failed', { message: error?.message }));
    await import('../admin/salesCallQueueService.js')
      .then((mod) => mod.dispatchDueApprovedCalls({ now }))
      .catch((error) => logger.warn('Sales call queue dispatch failed', { message: error?.message }));
    await import('../proChat/callResultSync.js')
      .then((mod) => mod.resumeHeldRoleEmails(now))
      .catch((error) => logger.warn('Held campaign emails were not resumed', { message: error?.message }));
    if (!lifecycleAt || now.getTime() - new Date(lifecycleAt).getTime() >= LIFECYCLE_MS - 30 * 1000) {
      const lifecycle = await runCampaignLifecycle(now, Date.now() + 25 * 1000, lifecycleStep);
      lifecycleStep = lifecycle?.nextStep || 0;
      lifecycleAt = lifecycleStep ? lifecycleAt : now;
      const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      await mongoose.connection.collection('job_locks').deleteMany({
        $or: [
          { _id: { $regex: /^campaign:\d/ }, started_at: { $lt: dayAgo } },
          { _id: { $regex: /^from-contacts:/ }, started_at: { $lt: dayAgo } },
          { _id: { $regex: /^import:/ }, updated_at: { $lt: dayAgo } },
        ],
      });
    }
  } finally {
    clearInterval(renew);
    await releaseCampaignTick(claim.token, { lifecycle_at: lifecycleAt, lifecycle_step: lifecycleStep });
  }
}

let timer = null;
let running = false;

export function scheduleCampaignJob() {
  if (timer) return false;
  import('./campaignLedger.js')
    .then((mod) => mod.seedEmailSuppressions())
    .catch((error) => logger.warn('Suppression seed skipped', { message: error?.message }));
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runCampaignTick()
      .catch((error) => {
        logger.warn('Campaign tick failed', { message: error?.message });
      })
      .finally(() => {
        running = false;
      });
  }, 60 * 1000);
  timer.unref?.();
  return true;
}
