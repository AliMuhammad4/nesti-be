import mongoose from 'mongoose';
import os from 'os';
import logger from '../../utils/logger.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { enqueueEmail } from '../email/emailDeliveryService.js';
import { isSuppressed, recordCampaignEvent } from './campaignLedger.js';
import { MARKETING_SOURCES } from './campaignCore.js';
import { campaignByKey, nextStepDelayMs, stepsFor } from './campaignCatalog.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { dailyCapForRates, nextWeekdayWindow, zoneForRegion } from './campaignSchedule.js';
import { activeAnnualPercent, publishedContent, renderCampaignEmail } from './campaignMail.js';
import { greetingName } from './contactName.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import User from '../../models/User.js';
import { runCampaignLifecycle } from './campaignLifecycle.js';

const DAILY_CAP = Number(process.env.CAMPAIGN_DAILY_CAP || 50);
const FREQUENCY_PER_DAY = 2;

function reducedNext(index) {
  return [3, 7, 10].find((item) => item > index);
}

export function followingIndex(index, clicked, stepCount) {
  if (index >= stepCount - 1) return null;
  if (clicked || index < 2) return index + 1;
  return reducedNext(index) ?? null;
}

async function underFrequency(email) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const count = await EmailDelivery.countDocuments({
    recipient: email,
    source: { $in: MARKETING_SOURCES },
    createdAt: { $gte: since },
  });
  return count < FREQUENCY_PER_DAY;
}

async function sentToday(campaignKey) {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const [sent, bounced, complained] = await Promise.all([
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'queued', createdAt: { $gte: start } }),
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'bounced', createdAt: { $gte: start } }),
    CampaignEvent.countDocuments({ campaign_id: campaignKey, kind: 'complained', createdAt: { $gte: start } }),
  ]);
  return { sent, cap: dailyCapForRates({ sent, bounced, complained, base: DAILY_CAP }) };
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

async function salesBlock(row, now) {
  const lead = row.inquiry_id
    ? await EnterpriseInquiry.findById(row.inquiry_id).select('close_outcome guide_emails email_opted_out').lean()
    : await EnterpriseInquiry.findOne({ email: row.email }).sort({ updatedAt: -1 }).select('close_outcome guide_emails email_opted_out').lean();
  if (!lead) return null;
  if (lead.email_opted_out || lead.close_outcome === 'won' || lead.close_outcome === 'lost') return 'stop';
  const recent = (lead.guide_emails || []).some((item) => {
    const at = new Date(item.sent_at || item.queued_at || 0).getTime();
    return at && now.getTime() - at < 7 * 24 * 60 * 60 * 1000;
  });
  return recent ? 'pause' : null;
}

export async function sendDueCampaignBatch(now = new Date()) {
  const releases = await CampaignRelease.find({ status: 'live', paused: { $ne: true }, ended: { $ne: true } }).select('key').lean();
  const usage = new Map();
  for (const release of releases) {
    if (!campaignByKey(release.key)) continue;
    const today = await sentToday(release.key);
    if (today.sent < today.cap) usage.set(release.key, today);
  }
  if (!usage.size) return 0;
  const due = await EmailCampaignEnrollment.find({
    status: 'active',
    campaign_key: { $in: [...usage.keys()] },
    next_send_at: { $lte: now },
  }).sort({ next_send_at: 1 }).limit(25);
  let sent = 0;
  for (const row of due) {
    const campaign = campaignByKey(row.campaign_key);
    const today = usage.get(row.campaign_key);
    if (!campaign || !today || today.sent >= today.cap) continue;
    const openAt = nextWeekdayWindow(now, zoneForRegion(row.region));
    if (openAt.getTime() - now.getTime() > 60 * 1000) {
      row.next_send_at = openAt;
      await row.save();
      continue;
    }
    if (await isSuppressed(row.email)) {
      row.status = 'stopped';
      await row.save();
      continue;
    }
    if (!row.user_id && await User.exists({ email: row.email })) {
      row.status = 'stopped';
      await row.save();
      continue;
    }
    if (!(await underFrequency(row.email))) {
      row.next_send_at = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      await row.save();
      continue;
    }
    const sales = await salesBlock(row, now);
    if (sales === 'stop') {
      row.status = 'stopped';
      await row.save();
      continue;
    }
    if (sales === 'pause') {
      row.next_send_at = new Date(now.getTime() + 24 * 60 * 60 * 1000);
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
    const idempotencyKey = `campaign:${campaign.key}:${step.id}:${row.email}:${row.variant}`;
    const delivery = await EmailDelivery.findOne({ idempotency_key: idempotencyKey }).select('status provider_message_id last_error updatedAt').lean();
    const eventKey = { campaign_id: campaign.key, step_id: step.id, variant: row.variant, email: row.email };
    if (delivery?.status === 'sent') {
      if (!(await CampaignEvent.exists({ ...eventKey, kind: 'sent' }))) {
        await recordCampaignEvent({ ...eventKey, kind: 'sent', message_id: delivery.provider_message_id, occurred_at: delivery.updatedAt || now });
      }
      advanceEnrollment(row, steps, now);
      await row.save();
      continue;
    }
    if (delivery && ['queued', 'sending'].includes(delivery.status)) {
      row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
      await row.save();
      continue;
    }
    if (delivery && ['failed', 'uncertain'].includes(delivery.status)) {
      const failedAt = new Date(delivery.updatedAt || now);
      if (!(await CampaignEvent.exists({ ...eventKey, kind: 'failed', occurred_at: failedAt }))) {
        await recordCampaignEvent({ ...eventKey, kind: 'failed', occurred_at: failedAt, detail: delivery.last_error });
      }
      const failures = await CampaignEvent.countDocuments({ ...eventKey, kind: 'failed' });
      if (failures >= 3) {
        row.status = 'stopped';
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
    const content = await publishedContent(campaign, step, row.variant);
    const rendered = renderCampaignEmail(campaign, step, person, row.variant, { content, annualPercent: await activeAnnualPercent() });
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
    if (result.alreadySent) {
      advanceEnrollment(row, steps, now);
      await row.save();
      continue;
    }
    if (!result.duplicate) {
      await recordCampaignEvent({
        campaign_id: campaign.key,
        step_id: step.id,
        variant: row.variant,
        email: row.email,
        kind: 'queued',
      });
      today.sent += 1;
      sent += 1;
    }
    row.next_send_at = new Date(now.getTime() + 15 * 60 * 1000);
    await row.save();
  }
  return sent;
}

export async function claimCampaignTick(now = new Date()) {
  const minute = now.toISOString().slice(0, 16);
  try {
    await mongoose.connection.collection('job_locks').insertOne({
      _id: `campaign:${minute}`,
      host: os.hostname(),
      pid: process.pid,
      started_at: now,
    });
    return true;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

let timer = null;

export function scheduleCampaignJob() {
  if (timer) return false;
  import('./campaignLedger.js')
    .then((mod) => mod.seedEmailSuppressions())
    .catch((error) => logger.warn('Suppression seed skipped', { message: error?.message }));
  timer = setInterval(() => {
    void (async () => {
      if (mongoose.connection.readyState !== 1) return;
      if (!(await claimCampaignTick())) return;
      const now = new Date();
      await sendDueCampaignBatch(now);
      if (now.getUTCMinutes() % 10 !== 0) return;
      await runCampaignLifecycle(now);
      if (now.getUTCMinutes() === 0) {
        await mongoose.connection.collection('job_locks').deleteMany({
          _id: { $regex: /^campaign:\d/ },
          started_at: { $lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
        });
      }
    })().catch((error) => {
      logger.warn('Campaign tick failed', { message: error?.message });
    });
  }, 60 * 1000);
  timer.unref?.();
  return true;
}
