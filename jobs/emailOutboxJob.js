import crypto from 'crypto';
import EmailDelivery from '../models/EmailDelivery.js';
import User from '../models/User.js';
import EnterpriseInquiry from '../models/EnterpriseInquiry.js';
import ProfessionalCall from '../models/ProfessionalCall.js';
import NurtureLog from '../models/NurtureLog.js';
import LeadMatch from '../models/LeadMatch.js';
import LeadProfile from '../models/LeadProfile.js';
import BulkNurtureJob from '../models/BulkNurtureJob.js';
import NewsletterSubscriber from '../models/NewsletterSubscriber.js';
import ProfessionalSupportRequest from '../models/ProfessionalSupportRequest.js';
import CampaignRelease from '../models/CampaignRelease.js';
import EmailCampaignEnrollment from '../models/EmailCampaignEnrollment.js';
import sendEmail from '../utils/sendEmail.js';
import logger from '../utils/logger.js';
import { CAMPAIGN_LANE_SOURCES, MARKETING_SOURCES, parseCampaignDeliveryKey, unsubscribeToken } from '../services/campaign/campaignCore.js';
import { nextWeekdayWindow, zoneForRegion } from '../services/campaign/campaignSchedule.js';
import { absoluteAppUrl } from '../services/email/publicAppOrigin.js';
import { isSuppressed, journeyCampaignOrigin, recordCampaignEvent } from '../services/campaign/campaignLedger.js';
import { isRenewalDelivery, parseRenewalDeliveryKey, renewalDispatchState } from '../services/campaign/renewalCampaign.js';
import { lifecycleDispatchState } from '../services/campaign/lifecycleAdmin/lifecycleControl.js';
import { campaignHoldReason, pauseWaitNote, windowWaitNote } from '../services/campaign/campaignSendStatus.js';
import { preferenceAllows } from '../services/campaign/emailPreferences.js';
import { isNurtureSuppressed, salesLeadUnsubscribeUrl } from '../services/nurture/nurtureUnsubscribe.js';
import { auditCollapsedNurtureKeys } from '../services/nurture/nurtureSendLog.js';
import { recordLeadKpiEvent } from '../services/analytics/leadKpiService.js';
import { notifyBulkSendJobCompleted } from '../services/nurture/bulkNurtureNotifications.js';

export const emailOutboxDeps = { EmailDelivery, EnterpriseInquiry, ProfessionalCall, NurtureLog, LeadMatch, LeadProfile, BulkNurtureJob, NewsletterSubscriber, ProfessionalSupportRequest, User, sendEmail, recordLeadKpiEvent, notifyBulkSendJobCompleted };

const POLL_MS = 5000;
const SWEEP_MS = 60 * 1000;
const LEASE_MS = 3 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const BATCH = 10;
const SEND_AT_ONCE = 3;
const STALE_MS = 24 * 60 * 60 * 1000;
const ORPHAN_QUEUED_MS = 30 * 1000;
const SALES_LEAD_SOURCES = ['admin_lead', 'ravi_call_summary', 'landing_welcome'];
const NURTURE_SOURCES = ['fifteen_day_followup', 'nurture_manual', 'landing_welcome'];
const RESET_SOURCE = 'auth_reset';
const RESET_LIFE_MS = 10 * 60 * 1000;

function listUnsubscribe(delivery) {
  if (CAMPAIGN_LANE_SOURCES.includes(delivery?.source) && delivery.recipient) {
    const url = absoluteAppUrl(`/api/public/email/unsubscribe?token=${encodeURIComponent(unsubscribeToken(delivery.recipient))}`);
    return url ? { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : undefined;
  }
  if (!delivery?.inquiry_id || !SALES_LEAD_SOURCES.includes(delivery.source)) return undefined;
  const url = salesLeadUnsubscribeUrl(delivery.inquiry_id);
  return url ? { 'List-Unsubscribe': `<${url}>` } : undefined;
}

let pollTimer = null;
let sweepTimer = null;
let draining = false;
let leadSweepAfter = null;
let staleSweepAfter = null;

export function outboxRetryDelayMs(attempt) {
  return Math.min(30 * 60 * 1000, 30000 * 2 ** Math.max(0, Number(attempt || 1) - 1));
}

function errorText(result, fallback) {
  return String(result?.error?.message || result?.error || fallback).slice(0, 1000);
}

function emailsWord(count) {
  const total = Number(count) || 0;
  return `${total} ${total === 1 ? 'email' : 'emails'}`;
}

function waitLabel(ms) {
  const seconds = Math.max(1, Math.round(Number(ms || 0) / 1000));
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

function maskRecipient(email) {
  const value = String(email || '').trim();
  const at = value.indexOf('@');
  if (at < 1) return 'unknown recipient';
  return `${value.slice(0, 1)}***${value.slice(at)}`;
}

function outboxLabel(delivery) {
  const subject = String(delivery?.subject || 'No subject').replace(/\s+/g, ' ').trim().slice(0, 80);
  const source = String(delivery?.source || 'unknown').replace(/_/g, ' ');
  return `To ${maskRecipient(delivery?.recipient)}. Subject: ${subject}. Source: ${source}.`;
}

async function emitLeadUpdate(inquiryId) {
  if (!inquiryId) return;
  try {
    const { emitAdminPlatformLead } = await import('../services/realtime/workspaceSocket.js');
    emitAdminPlatformLead({
      schema: 1,
      kind: 'admin_lead_updated',
      inquiry_id: String(inquiryId),
      href: `/admin/leads/detail/${inquiryId}`,
    });
  } catch (error) {
    logger.warn(`Email outbox could not announce the lead update. Reason: ${error?.message || 'unknown error'}.`);
  }
}

function modified(result) {
  return Number(result?.modifiedCount || result?.nModified || 0) > 0;
}

const NURTURE_LOG_FIELDS = 'user_id lead_match_id conversation_id automation_type subject kpi_grade counted_at idempotency_key';

function uncountedNurtureFilter(extra = {}) {
  return {
    ...extra,
    status: 'sent',
    kpi_grade: { $exists: true },
    $or: [
      { counted_at: { $type: 'null' } },
      { counted_at: { $exists: false } },
    ],
  };
}

async function countDeliveredNurture(log) {
  if (!log?.user_id || !log?.lead_match_id || log.kpi_grade == null || log.kpi_grade === '') return false;
  const scope = log.idempotency_key ? { idempotency_key: log.idempotency_key } : { _id: log._id };
  const claimedAt = new Date();
  const staleClaim = new Date(claimedAt.getTime() - 10 * 60 * 1000);
  const claimed = await emailOutboxDeps.NurtureLog.updateMany(
    {
      ...uncountedNurtureFilter(scope),
      $and: [{
        $or: [
          { count_pending_at: { $type: 'null' } },
          { count_pending_at: { $exists: false } },
          { count_pending_at: { $lt: staleClaim } },
        ],
      }],
    },
    { $set: { count_pending_at: claimedAt } },
  );
  if (!modified(claimed)) return false;
  const automated = log.automation_type === 'fifteen_day_followup';
  let contactWritten = false;
  try {
    await emailOutboxDeps.recordLeadKpiEvent({
      user_id: log.user_id,
      lead_match_id: log.lead_match_id,
      conversation_id: log.conversation_id || null,
      event_type: 'nurture_email_sent',
      grade: log.kpi_grade || null,
      dedupe_key: log.idempotency_key || String(log._id),
      metadata: automated ? { automated: true, automation_type: 'fifteen_day_followup' } : { subject_len: String(log.subject || '').length },
    });
    if (automated) {
      const contactClaim = await emailOutboxDeps.NurtureLog.updateMany(
        {
          ...scope,
          status: 'sent',
          $or: [
            { contact_counted_at: { $type: 'null' } },
            { contact_counted_at: { $exists: false } },
          ],
        },
        { $set: { contact_counted_at: claimedAt } },
      );
      if (modified(contactClaim)) {
        await emailOutboxDeps.LeadMatch.updateOne(
          { _id: log.lead_match_id },
          [{
            $set: {
              last_contact_at: new Date(),
              contact_count: { $add: [{ $ifNull: ['$contact_count', 0] }, 1] },
              match_status: { $cond: [{ $eq: ['$match_status', 'new'] }, 'nurturing', '$match_status'] },
            },
          }],
        );
        contactWritten = true;
      }
    }
    await emailOutboxDeps.NurtureLog.updateMany(
      { ...scope, status: 'sent', count_pending_at: claimedAt },
      { $set: { counted_at: new Date(), count_pending_at: null } },
    );
  } catch (error) {
    await emailOutboxDeps.NurtureLog.updateMany(
      { ...scope, status: 'sent', count_pending_at: claimedAt },
      { $set: contactWritten ? { count_pending_at: null } : { count_pending_at: null, contact_counted_at: null } },
    ).catch(() => {});
    throw error;
  }
  return true;
}

async function countSafely(log) {
  try {
    return await countDeliveredNurture(log);
  } catch (error) {
    logger.warn(`Email outbox could not record the nurture send. Reason: ${error?.message || 'unknown error'}.`);
    return false;
  }
}

async function settleNurtureLogs(key, status) {
  const sent = status === 'sent';
  const changed = await emailOutboxDeps.NurtureLog.updateMany(
    { idempotency_key: key, status: sent ? { $in: ['queued', 'failed'] } : 'queued' },
    { $set: sent ? { status: 'sent', sent_at: new Date() } : { status: 'failed' } },
  );
  const updated = Number(changed?.modifiedCount || changed?.nModified || 0);
  if (sent && updated) {
    const log = await emailOutboxDeps.NurtureLog.findOne({
      ...uncountedNurtureFilter({ idempotency_key: key }),
    }).select(NURTURE_LOG_FIELDS).lean();
    if (log && !log.counted_at) await countSafely(log);
  }
  return updated;
}

export async function completeBulkSendJob(jobId, known = null) {
  const fresh = known?.status
    ? known
    : await emailOutboxDeps.BulkNurtureJob.findById(jobId).select('items status').lean();
  if (!fresh || fresh.status !== 'running') return null;
  const waiting = (fresh.items || []).some((item) => ['pending', 'queued', 'sending'].includes(item.status));
  if (waiting) return null;
  const completed = await emailOutboxDeps.BulkNurtureJob.findOneAndUpdate(
    { _id: jobId, status: 'running' },
    { $set: { status: 'completed' } },
    { returnDocument: 'after' },
  ).lean();
  if (completed) await emailOutboxDeps.notifyBulkSendJobCompleted(completed);
  return completed;
}

async function releaseSourceDraft(job, key, sent, reason) {
  if (!job?.source_job_id) return;
  const item = (job.items || []).find((row) => row.idempotency_key === key && row.lead_profile_id);
  if (!item) return;
  if (sent) {
    await emailOutboxDeps.BulkNurtureJob.updateOne(
      { _id: job.source_job_id },
      { $pull: { items: { lead_profile_id: item.lead_profile_id } } },
    );
    return;
  }
  await emailOutboxDeps.BulkNurtureJob.updateOne(
    { _id: job.source_job_id, 'items.lead_profile_id': item.lead_profile_id },
    { $set: { 'items.$.status': 'ready', 'items.$.error': String(reason || 'This email was not sent.').slice(0, 500) } },
  );
}

export async function settleBulkItem(key, status, reason = '') {
  if (!key || !emailOutboxDeps.BulkNurtureJob?.find) return 0;
  const sent = status === 'sent';
  const jobs = await emailOutboxDeps.BulkNurtureJob.find({
    type: 'bulk_nurture_send',
    items: { $elemMatch: { idempotency_key: key, status: 'queued' } },
  }).select('_id source_job_id items.idempotency_key items.lead_profile_id items.status').lean();
  let settled = 0;
  for (const job of jobs) {
    const changed = await emailOutboxDeps.BulkNurtureJob.findOneAndUpdate(
      { _id: job._id },
      {
        $set: {
          'items.$[item].status': sent ? 'sent' : 'error',
          'items.$[item].error': sent ? '' : String(reason || 'This email was not sent.').slice(0, 500),
        },
        $inc: sent
          ? { 'progress.completed': 1, 'progress.sent': 1 }
          : { 'progress.completed': 1, 'progress.failed': 1 },
      },
      { arrayFilters: [{ 'item.idempotency_key': key, 'item.status': 'queued' }], returnDocument: 'after' },
    ).lean();
    if (!changed) continue;
    settled += 1;
    await releaseSourceDraft(job, key, sent, reason);
    const waiting = (changed.items || []).some((item) => ['pending', 'queued', 'sending'].includes(item.status));
    if (!waiting) await completeBulkSendJob(changed._id, changed);
  }
  return settled;
}

export async function settleBulkItemFromDelivery(key, known) {
  if (!key) return 0;
  const delivery = known !== undefined
    ? known
    : await emailOutboxDeps.EmailDelivery.findOne({ idempotency_key: key }).select('status last_error').lean();
  if (delivery?.status === 'sent') return settleBulkItem(key, 'sent');
  if (delivery?.status === 'failed' || delivery?.status === 'uncertain') return settleBulkItem(key, 'failed', delivery.last_error);
  return 0;
}

async function mirrorOnLead(delivery, status, reason = '') {
  const key = delivery.idempotency_key;
  if (delivery.source === 'newsletter' && status === 'sent' && String(delivery.idempotency_key || '').startsWith('newsletter-welcome:')) {
    await emailOutboxDeps.NewsletterSubscriber.updateOne(
      {
        email: String(delivery.recipient || '').trim().toLowerCase(),
        $or: [{ welcome_sent_at: null }, { welcome_sent_at: { $exists: false } }],
      },
      { $set: { welcome_sent_at: new Date() } },
    ).catch((error) => {
      logger.warn(`Email outbox could not record the newsletter welcome. Reason: ${error?.message || 'unknown error'}.`);
    });
  }
  if (delivery.source === 'support_reply') {
    await emailOutboxDeps.ProfessionalSupportRequest.updateOne(
      { 'replies.idempotency_key': key },
      { $set: status === 'sent'
        ? { 'replies.$[reply].status': 'sent', 'replies.$[reply].error': '', 'replies.$[reply].provider_message_id': String(delivery.provider_message_id || '') }
        : { 'replies.$[reply].status': 'failed', 'replies.$[reply].error': String(reason || 'This reply was not delivered.').slice(0, 300) } },
      { arrayFilters: [{ 'reply.idempotency_key': key }] },
    ).catch((error) => {
      logger.warn(`Email outbox could not update the support reply. Reason: ${error?.message || 'unknown error'}.`);
    });
  }
  if (NURTURE_SOURCES.includes(delivery.source)) {
    try {
      await settleNurtureLogs(key, status);
    } catch (error) {
      logger.warn(`Email outbox could not update the nurture log. Reason: ${error?.message || 'unknown error'}.`);
    }
    if (delivery.source === 'nurture_manual') {
      try {
        await settleBulkItem(key, status, reason);
      } catch (error) {
        logger.warn(`Email outbox could not update the bulk follow-up. Reason: ${error?.message || 'unknown error'}.`);
      }
    }
  }
  const set = { 'guide_emails.$[email].status': status };
  if (status === 'sent') {
    set['guide_emails.$[email].sent_at'] = new Date();
    set['guide_emails.$[email].failure_reason'] = '';
  }
  if (status === 'failed') set['guide_emails.$[email].failure_reason'] = String(reason || '').slice(0, 500);
  const filter = delivery.inquiry_id
    ? { _id: delivery.inquiry_id }
    : SALES_LEAD_SOURCES.includes(delivery.source)
      ? { 'guide_emails.idempotency_key': key }
      : null;
  try {
    if (filter) {
    await emailOutboxDeps.EnterpriseInquiry.updateMany(
      filter,
      { $set: set },
      { arrayFilters: [{ 'email.idempotency_key': key }] },
    );
    }
    if (status === 'sent' && delivery.call_id) {
      await emailOutboxDeps.ProfessionalCall.updateOne(
        { _id: delivery.call_id },
        { $set: { 'voice_pipeline.summary_sent_at': new Date() } },
      );
      if (delivery.inquiry_id) {
        await emailOutboxDeps.EnterpriseInquiry.updateOne(
          { _id: delivery.inquiry_id },
          { $set: { 'voice_pipeline.summary_sent_at': new Date() } },
        );
      }
    }
  } catch (error) {
    logger.warn(`Email outbox could not copy the status onto the lead. Reason: ${error?.message || 'unknown error'}.`);
  }
  await mirrorTrialNotice(delivery, status);
  await emitLeadUpdate(delivery.inquiry_id);
}

async function finish(delivery, set) {
  const settled = ['sent', 'failed', 'uncertain'].includes(set.status);
  const closed = delivery.source === RESET_SOURCE && settled;
  const update = settled ? { ...set, settled_at: new Date() } : set;
  return emailOutboxDeps.EmailDelivery.updateOne(
    {
      _id: delivery._id,
      status: 'sending',
      lease_until: delivery.lease_until,
      claim_token: delivery.claim_token || '',
    },
    { $set: closed ? { ...update, text_body: '', html_body: '' } : update },
  );
}

async function applyOutcome(delivery, set, mirrorStatus) {
  const changed = await finish(delivery, set);
  if (!Number(changed?.modifiedCount || changed?.nModified || 0)) {
    logger.warn(`Email outbox left this email alone. Another pass already took it. ${outboxLabel(delivery)}`);
    return false;
  }
  if (mirrorStatus) await mirrorOnLead(delivery, mirrorStatus, set.last_error || '');
  return true;
}

async function readyEmails(filter, limit, now) {
  return emailOutboxDeps.EmailDelivery.find({
    status: 'queued',
    next_attempt_at: { $lte: now },
    ...filter,
  }).sort({ next_attempt_at: 1 }).limit(limit).select('_id').lean();
}

async function claimReadyEmails(limit, now = new Date()) {
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const claimToken = crypto.randomUUID();
  const reserved = Math.min(1, limit);
  const resets = await readyEmails({ source: RESET_SOURCE }, reserved, now);
  const room = Math.max(0, limit - resets.length);
  const priority = await readyEmails({ source: { $nin: [RESET_SOURCE, ...CAMPAIGN_LANE_SOURCES] } }, room, now);
  const laneRoom = Math.max(0, room - priority.length);
  const lane = laneRoom
    ? await readyEmails({ source: { $in: CAMPAIGN_LANE_SOURCES } }, laneRoom, now)
    : [];
  const seen = new Set();
  const ready = [];
  for (const row of [...resets, ...priority, ...lane]) {
    const id = String(row._id);
    if (seen.has(id)) continue;
    seen.add(id);
    ready.push(row);
    if (ready.length >= limit) break;
  }
  if (!ready?.length) return [];
  await emailOutboxDeps.EmailDelivery.updateMany(
    { _id: { $in: ready.map((row) => row._id) }, status: 'queued' },
    {
      $set: { status: 'sending', lease_until: leaseUntil, claim_token: claimToken },
      $inc: { attempt_count: 1 },
    },
  );
  const claimed = await emailOutboxDeps.EmailDelivery.find({ claim_token: claimToken, status: 'sending' }).lean();
  return claimed || [];
}

async function resetCodeSuperseded(delivery) {
  const stamp = Number(String(delivery.idempotency_key || '').split(':').pop());
  if (!Number.isFinite(stamp) || stamp < 1_000_000_000_000 || typeof emailOutboxDeps.User?.findOne !== 'function') return false;
  const user = await emailOutboxDeps.User.findOne({ email: String(delivery.recipient || '').trim().toLowerCase() })
    .select('reset_password_expires')
    .lean();
  const current = user?.reset_password_expires ? new Date(user.reset_password_expires).getTime() : 0;
  return current !== stamp;
}

async function mirrorTrialNotice(delivery, status) {
  if (delivery.source !== 'trial_ending' && delivery.source !== 'trial_ended') return;
  const match = String(delivery.idempotency_key || '').match(/^trial-(ending|ended)-([a-fA-F0-9]{24})-/);
  if (!match || typeof emailOutboxDeps.User?.updateOne !== 'function') return;
  const flag = status === 'sent' ? `trial_notices.${match[1]}_sent_at` : `trial_notices.${match[1]}_queued_at`;
  const value = status === 'sent' ? new Date() : null;
  await emailOutboxDeps.User.updateOne({ _id: match[2] }, { $set: { [flag]: value } }).catch((error) => {
    logger.warn(`Email outbox could not update the trial notice. Reason: ${error?.message || 'unknown error'}.`);
  });
}

async function holdLease(delivery) {
  const until = new Date(Date.now() + LEASE_MS);
  const changed = await emailOutboxDeps.EmailDelivery.updateOne(
    {
      _id: delivery._id,
      status: 'sending',
      lease_until: delivery.lease_until,
      claim_token: delivery.claim_token || '',
    },
    { $set: { lease_until: until } },
  );
  if (!Number(changed?.modifiedCount || changed?.nModified || 0)) return false;
  delivery.lease_until = until;
  return true;
}

export function preferenceCategoryOf(delivery) {
  const key = String(delivery?.idempotency_key || '');
  if (delivery?.source === 'campaign') return 'promotional';
  if (delivery?.source === 'trial_ending' || delivery?.source === 'trial_ended') return 'behavioral';
  if (delivery?.source !== 'campaign_journey') return '';
  if (key.startsWith('weekly:')) return 'weekly';
  if (key.startsWith('renewal:')) return 'promotional';
  if (/^trial-(pro|client|ended|ending)-/.test(key) || key.startsWith('onboarding:')) return 'behavioral';
  if (key.startsWith('checkout-recovery:') || key.startsWith('click-followup:')) return 'promotional';
  if (key.startsWith('inactive:') || key.startsWith('inactive-return:') || key.startsWith('signup-recovery:')) return 'behavioral';
  if (key.startsWith('behavior:')) {
    const step = key.split(':')[1] || '';
    if (['match_allowance_reached', 'allowance_approaching', 'peer_allowance_reached', 'storefront_viewed'].includes(step)) return 'promotional';
    return 'behavioral';
  }
  return '';
}

function finalTrialHold(delivery) {
  const key = String(delivery?.idempotency_key || '');
  return /trial-(?:pro|client)-day3-/.test(key) || delivery?.source === 'trial_ending' || delivery?.source === 'trial_ended';
}

function isOnboardingDelivery(delivery) {
  const key = String(delivery?.idempotency_key || '');
  return delivery?.source === 'trial_ending' || delivery?.source === 'trial_ended' || /^trial-(pro|client|ended|ending)-/.test(key) || key.startsWith('onboarding:');
}

async function recipientOptedOut(delivery) {
  const address = String(delivery.recipient || '').trim().toLowerCase();
  const marketing = MARKETING_SOURCES.includes(delivery.source) || NURTURE_SOURCES.includes(delivery.source);
  if (address && marketing && await isSuppressed(address)) return true;
  const category = preferenceCategoryOf(delivery);
  if (address && category && !(await preferenceAllows(address, category))) return true;
  if (delivery.inquiry_id) {
    return Boolean(await emailOutboxDeps.EnterpriseInquiry.exists({ _id: delivery.inquiry_id, email_opted_out: true }));
  }
  if (delivery.source === 'newsletter') {
    return Boolean(await emailOutboxDeps.NewsletterSubscriber.exists({ email: delivery.recipient, unsubscribed_at: { $ne: null } }));
  }
  if (!NURTURE_SOURCES.includes(delivery.source)) return false;
  const log = await emailOutboxDeps.NurtureLog.findOne({ idempotency_key: delivery.idempotency_key })
    .select('user_id lead_match_id lead_profile_id to_email')
    .lean();
  return isNurtureSuppressed({
    userId: log?.user_id || null,
    leadMatchId: log?.lead_match_id || null,
    leadProfileId: log?.lead_profile_id || null,
    email: log?.to_email || delivery.recipient,
  }, emailOutboxDeps);
}

function campaignKeyOf(delivery) {
  return parseCampaignDeliveryKey(delivery.idempotency_key)?.campaign_id || String(delivery.idempotency_key || '').split(':')[1] || '';
}

async function campaignReleaseState(delivery) {
  if (delivery.source !== 'campaign') return '';
  const key = campaignKeyOf(delivery);
  if (!key) return '';
  const release = await CampaignRelease.findOne({ key }).select('status paused ended').lean();
  if (!release) return 'missing';
  if (release.ended === true) return 'ended';
  if (release.status !== 'live' || release.paused === true) return 'paused';
  return '';
}

async function campaignContactState(delivery) {
  if (delivery.source !== 'campaign' || !delivery.recipient) return { state: '', region: '' };
  const key = campaignKeyOf(delivery);
  if (!key) return { state: '', region: '' };
  const row = await EmailCampaignEnrollment.findOne({ campaign_key: key, email: String(delivery.recipient).trim().toLowerCase() }).select('status enrollment_cycle region').lean();
  if (!row) return { state: '', region: '' };
  const parts = parseCampaignDeliveryKey(delivery.idempotency_key);
  if (parts && (Number(row.enrollment_cycle) || 0) !== parts.cycle) return { state: 'replaced', region: row.region || '' };
  if (row.status === 'stopped') return { state: 'stopped', region: row.region || '' };
  if (row.status === 'paused') return { state: 'paused', region: row.region || '' };
  return { state: '', region: row.region || '' };
}

function heldAttempts(delivery) {
  return Math.max(0, Number(delivery.attempt_count || 1) - 1);
}

async function holdDelivery(delivery, until, message) {
  const saved = await applyOutcome(delivery, { status: 'queued', next_attempt_at: until, attempt_count: heldAttempts(delivery), lease_until: null, last_error: String(message || '').slice(0, 220) }, null);
  if (saved) logger.info(`Email outbox held a campaign email. ${message} ${outboxLabel(delivery)}`);
  return saved ? 'retry' : 'lost';
}

async function dropDelivery(delivery, reason) {
  const saved = await applyOutcome(delivery, { status: 'failed', last_error: reason, lease_until: null }, null);
  if (saved) logger.info(`Email outbox did not send a campaign email. ${reason} ${outboxLabel(delivery)}`);
  return saved ? 'failed' : 'lost';
}

export async function deliverOutboxEmail(delivery) {
  if (SALES_LEAD_SOURCES.includes(delivery?.source)) {
    return dropDelivery(delivery, 'Sales lead nurture emails are disabled; use Campaign Studio.');
  }
  if (isRenewalDelivery(delivery)) {
    const renewal = await renewalDispatchState(delivery);
    if (renewal.state === 'stopped' || renewal.state === 'stale') return dropDelivery(delivery, renewal.reason);
    if (renewal.state === 'paused') return holdDelivery(delivery, new Date(Date.now() + 15 * 60 * 1000), renewal.reason);
  }
  const lifecycle = await lifecycleDispatchState(delivery);
  if (lifecycle === 'stopped') return dropDelivery(delivery, 'This campaign is stopped.');
  if (lifecycle === 'converted') return dropDelivery(delivery, 'The recipient is now on a paid plan.');
  if (lifecycle === 'paused') return holdDelivery(delivery, new Date(Date.now() + 15 * 60 * 1000), pauseWaitNote('campaign'));
  const releaseState = await campaignReleaseState(delivery);
  if (releaseState === 'ended') return dropDelivery(delivery, 'The campaign ended.');
  if (releaseState === 'missing') return dropDelivery(delivery, 'The campaign no longer exists.');
  if (releaseState === 'paused') return holdDelivery(delivery, new Date(Date.now() + 15 * 60 * 1000), pauseWaitNote('campaign'));
  const contact = await campaignContactState(delivery);
  if (contact.state === 'replaced') return dropDelivery(delivery, 'The contact was enrolled again, so this older email was replaced.');
  if (contact.state === 'stopped') return dropDelivery(delivery, 'The contact was stopped.');
  if (contact.state === 'paused') return holdDelivery(delivery, new Date(Date.now() + 15 * 60 * 1000), pauseWaitNote('contact'));
  if (await recipientOptedOut(delivery)) {
    const saved = await applyOutcome(delivery, { status: 'failed', last_error: 'The recipient unsubscribed.', lease_until: null }, 'failed');
    if (saved) logger.info(`Email outbox did not send this email. The lead unsubscribed. ${outboxLabel(delivery)}`);
    return saved ? 'unsubscribed' : 'lost';
  }
  if (CAMPAIGN_LANE_SOURCES.includes(delivery.source) && delivery.status === 'sending') {
    const age = Date.now() - new Date(delivery.createdAt || Date.now()).getTime();
    if (age > 14 * 24 * 60 * 60 * 1000) return dropDelivery(delivery, 'This email waited more than 14 days and was not sent.');
  }
  if (CAMPAIGN_LANE_SOURCES.includes(delivery.source)) {
    const now = new Date();
    const finalTrial = /trial-(?:pro|client)-day3-/.test(String(delivery.idempotency_key || '')) || delivery.source === 'trial_ending' || delivery.source === 'trial_ended';
    const openAt = nextWeekdayWindow(now, zoneForRegion(contact.region));
    if (!finalTrial && openAt.getTime() - now.getTime() > 60 * 1000) return holdDelivery(delivery, openAt, windowWaitNote());
  }
  if (MARKETING_SOURCES.includes(delivery.source)) {
    const studioMarketing = delivery.source === 'campaign' || delivery.source === 'campaign_journey';
    const onboardingEmail = isOnboardingDelivery(delivery);
    const key = String(delivery.idempotency_key || '');
    const conversionMail = /^trial-(pro|client|ended|ending)-/.test(key) || key.startsWith('renewal:');
    const skipAccountAge = conversionMail || key.startsWith('checkout-recovery:') || key.includes('incomplete');
    const checkOnboarding = studioMarketing && !onboardingEmail && delivery.source !== 'campaign' && !skipAccountAge;
    let userId = null;
    if (checkOnboarding) {
      const account = await User.findOne({ email: String(delivery.recipient || '').trim().toLowerCase() }).select('_id').lean();
      userId = account?._id || null;
    }
    const holdReason = await campaignHoldReason(delivery.recipient, new Date(), {
      roleOverlap: delivery.source !== 'campaign' && !conversionMail,
      weeklySameDay: delivery.source === 'campaign',
      onboardingOverlap: checkOnboarding,
      crossCampaignSameDay: studioMarketing && !onboardingEmail,
      deliverySource: delivery.source,
      deliveryKey: delivery.idempotency_key,
      userId,
      excludeId: delivery._id,
    });
    const weeklyOnly = holdReason.startsWith('Waiting because this contact already has') && holdReason.includes('this week');
    if (holdReason && !(finalTrialHold(delivery) && weeklyOnly)) return holdDelivery(delivery, new Date(Date.now() + 15 * 60 * 1000), holdReason);
  }
  if (delivery.source === RESET_SOURCE && await resetCodeSuperseded(delivery)) {
    const saved = await applyOutcome(delivery, { status: 'failed', last_error: 'A newer reset code replaced this one.', lease_until: null }, null);
    return saved ? 'failed' : 'lost';
  }
  if (delivery.source === RESET_SOURCE && Date.now() - new Date(delivery.createdAt || Date.now()).getTime() > RESET_LIFE_MS) {
    const saved = await applyOutcome(delivery, { status: 'failed', last_error: 'The reset code expired before delivery.', lease_until: null }, null);
    return saved ? 'failed' : 'lost';
  }
  if (!(await holdLease(delivery))) return 'lost';
  let result;
  try {
    result = await emailOutboxDeps.sendEmail({
      email: delivery.recipient,
      subject: delivery.subject,
      message: delivery.text_body,
      htmlMessage: delivery.html_body,
      replyTo: delivery.reply_to || null,
      idempotencyKey: delivery.idempotency_key,
      maxAttempts: 1,
      headers: listUnsubscribe(delivery),
    });
  } catch (error) {
    result = { success: false, uncertain: true, error };
  }
  if (result?.success) {
    const saved = await applyOutcome(delivery, { status: 'sent', provider_message_id: String(result.id || ''), last_error: '', lease_until: null }, 'sent');
    if (saved) {
      logger.info(`Email outbox sent this email. ${outboxLabel(delivery)} Attempt ${Number(delivery.attempt_count || 1)}.`);
      const origin = delivery.source === 'campaign'
        ? parseCampaignDeliveryKey(delivery.idempotency_key)
        : isRenewalDelivery(delivery)
          ? parseRenewalDeliveryKey(delivery.idempotency_key)
          : delivery.source === 'campaign_journey'
            ? await journeyCampaignOrigin(delivery).catch(() => null)
            : null;
      if (origin?.campaign_id) {
        await recordCampaignEvent({
          campaign_id: origin.campaign_id,
          step_id: origin.step_id || '',
          variant: origin.variant || 'a',
          email: delivery.recipient,
          kind: 'sent',
          message_id: String(result.id || ''),
          detail: delivery.idempotency_key,
          occurred_at: new Date(),
          cycle: origin.cycle || 0,
        }).catch(() => null);
      }
    }
    return saved ? 'sent' : 'lost';
  }
  const retryUntilExpired = delivery.source === RESET_SOURCE;
  if (result?.uncertain && !retryUntilExpired && Number(delivery.attempt_count || 1) >= MAX_ATTEMPTS) {
    const detail = errorText(result, 'The email provider did not confirm this send.');
    const reason = 'Delivery was not confirmed. Send it again if it did not arrive.';
    const saved = await applyOutcome(delivery, { status: 'uncertain', last_error: reason, lease_until: null }, 'failed');
    if (saved) logger.warn(`Email outbox could not confirm this email. It will not be retried. ${outboxLabel(delivery)} Reason: ${detail}.`);
    return saved ? 'uncertain' : 'lost';
  }
  const attempts = Number(delivery.attempt_count || 1);
  const reason = errorText(result, 'Email provider rejected the message');
  if (/429|rate limit/i.test(reason) && CAMPAIGN_LANE_SOURCES.includes(delivery.source)) {
    const saved = await applyOutcome(delivery, {
      status: 'queued',
      next_attempt_at: new Date(Date.now() + 60 * 1000),
      last_error: reason,
      lease_until: null,
    }, null);
    if (saved) logger.warn(`Email outbox delayed a campaign email for one minute. ${outboxLabel(delivery)}`);
    return saved ? 'retry' : 'lost';
  }
  if (!result?.uncertain && !retryUntilExpired) {
    const saved = await applyOutcome(delivery, { status: 'failed', last_error: reason, lease_until: null }, 'failed');
    if (saved) logger.warn(`Email outbox stopped this email. The provider rejected it. ${outboxLabel(delivery)} Reason: ${reason}.`);
    return saved ? 'failed' : 'lost';
  }
  if (!retryUntilExpired && attempts >= MAX_ATTEMPTS) {
    const saved = await applyOutcome(delivery, { status: 'failed', last_error: reason, lease_until: null }, 'failed');
    if (saved) logger.warn(`Email outbox stopped retrying this email after ${attempts} attempts. ${outboxLabel(delivery)} Reason: ${reason}.`);
    return saved ? 'failed' : 'lost';
  }
  const delayMs = retryUntilExpired ? 30000 : outboxRetryDelayMs(attempts);
  const saved = await applyOutcome(delivery, {
    status: 'queued',
    next_attempt_at: new Date(Date.now() + delayMs),
    last_error: reason,
    lease_until: null,
  }, null);
  if (saved) logger.warn(`Email outbox will retry this email in ${waitLabel(delayMs)}. ${outboxLabel(delivery)} Attempt ${attempts} of ${MAX_ATTEMPTS}. Reason: ${reason}.`);
  return saved ? 'retry' : 'lost';
}

export async function drainEmailOutbox(limit = BATCH) {
  if (draining) return 0;
  draining = true;
  const tally = { sent: 0, retry: 0, failed: 0, unsubscribed: 0, uncertain: 0, error: 0, lost: 0 };
  let handled = 0;
  try {
    const now = new Date();
    const claimed = await claimReadyEmails(limit, now);
    if (!claimed.length) return 0;
    const taking = claimed.length;
    logger.info(`Email outbox. Sending ${emailsWord(taking)} now.`);
    claimed.forEach((delivery, index) => {
      logger.info(`Email outbox sending ${index + 1} of ${taking}. ${outboxLabel(delivery)} Attempt ${Number(delivery.attempt_count || 1)}.`);
    });
    for (let index = 0; index < claimed.length; index += SEND_AT_ONCE) {
      const outcomes = await Promise.all(claimed.slice(index, index + SEND_AT_ONCE).map(async (delivery) => {
        try {
          return await deliverOutboxEmail(delivery);
      } catch (error) {
          logger.warn(`Email outbox could not finish this email. ${outboxLabel(delivery)} Reason: ${error?.message || 'unknown error'}.`);
          return 'error';
      }
      }));
      outcomes.forEach((outcome) => {
        if (Object.prototype.hasOwnProperty.call(tally, outcome)) tally[outcome] += 1;
      });
      await new Promise((resolve) => setImmediate(resolve));
    }
    handled = claimed.length;
  } finally {
    draining = false;
  }
  if (handled) {
    const stillQueued = tally.retry;
    logger.info(`Email outbox pass done. Sent ${tally.sent}. Will retry ${tally.retry}. Not sent ${tally.failed}. Unsubscribed ${tally.unsubscribed}. Not confirmed ${tally.uncertain}. Still queued ${stillQueued}.${tally.error ? ` ${emailsWord(tally.error)} stopped mid-send and will be picked up again.` : ''}`);
  }
  return handled;
}

function duplicateGuideKeys(items = []) {
  const seen = new Set();
  for (const item of items) {
    const key = item?.idempotency_key;
    if (!key) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export async function dedupeGuideEmails(id) {
  if (!id || !emailOutboxDeps.EnterpriseInquiry?.updateOne) return false;
  await emailOutboxDeps.EnterpriseInquiry.updateOne({ _id: id }, [
    {
      $set: {
        guide_emails: {
          $reduce: {
            input: { $ifNull: ['$guide_emails', []] },
            initialValue: [],
            in: {
              $cond: [
                {
                  $in: [
                    '$$this.idempotency_key',
                    { $map: { input: '$$value', as: 'kept', in: '$$kept.idempotency_key' } },
                  ],
                },
                '$$value',
                { $concatArrays: ['$$value', ['$$this']] },
              ],
            },
          },
        },
      },
    },
  ]);
  return true;
}

export async function reconcileGuideEmails(row, now = new Date()) {
  const open = (row?.guide_emails || []).filter((item) => (
    (item.status === 'queued' || item.status === 'sending') && item.idempotency_key
  ));
  if (!row?._id || !open.length) return {};
  const deliveries = await emailOutboxDeps.EmailDelivery.find({
    idempotency_key: { $in: open.map((item) => item.idempotency_key) },
  }).select('idempotency_key status last_error settled_at updatedAt').lean();
  const byKey = new Map(deliveries.map((item) => [item.idempotency_key, item]));
  const changes = {};
  open.forEach((item) => {
    const delivery = byKey.get(item.idempotency_key);
    const status = delivery?.status;
    const queuedAt = item.queued_at || item.sent_at;
    const age = queuedAt ? now.getTime() - new Date(queuedAt).getTime() : ORPHAN_QUEUED_MS + 1;
    if (status === 'sent') {
      changes[item.idempotency_key] = {
        status: 'sent',
        reason: '',
        sent_at: delivery.settled_at || delivery.updatedAt || now,
      };
    } else if (status === 'failed' || status === 'uncertain') {
      changes[item.idempotency_key] = { status: 'failed', reason: String(delivery.last_error || '') };
    } else if (!status && age > ORPHAN_QUEUED_MS) {
      changes[item.idempotency_key] = { status: 'failed', reason: 'This email was not delivered.' };
    } else if (age > STALE_MS) {
      changes[item.idempotency_key] = { status: 'failed', reason: 'This email was not confirmed. Check before sending it again.' };
    }
  });
  const entries = Object.entries(changes);
  if (entries.length) {
    await emailOutboxDeps.EnterpriseInquiry.bulkWrite(entries.map(([key, change]) => ({
      updateOne: {
        filter: { _id: row._id },
        update: {
          $set: {
            'guide_emails.$[email].status': change.status,
            'guide_emails.$[email].failure_reason': String(change.reason || '').slice(0, 500),
            ...(change.sent_at ? { 'guide_emails.$[email].sent_at': change.sent_at } : {}),
          },
        },
        arrayFilters: [{ 'email.idempotency_key': key, 'email.status': { $in: ['queued', 'sending'] } }],
      },
    })));
  }
  return changes;
}

async function sweepNurtureLogs(now) {
  const queued = await emailOutboxDeps.NurtureLog.find({ status: 'queued', idempotency_key: { $nin: ['', null] } })
    .select('idempotency_key createdAt updatedAt')
    .limit(100)
    .lean();
  let settled = 0;
  if (queued.length) {
    const keys = [...new Set(queued.map((log) => log.idempotency_key))];
    const deliveries = await emailOutboxDeps.EmailDelivery.find({ idempotency_key: { $in: keys } })
      .select('idempotency_key status')
      .lean();
    const byKey = new Map(deliveries.map((item) => [item.idempotency_key, item.status]));
    for (const key of keys) {
      const status = byKey.get(key);
      const newest = Math.max(...queued.filter((log) => log.idempotency_key === key).map((log) => new Date(log.updatedAt || log.createdAt || now).getTime()));
      if (status === 'sent') settled += await settleNurtureLogs(key, 'sent');
      else if (status === 'failed' || status === 'uncertain') settled += await settleNurtureLogs(key, 'failed');
      else if (!status && now.getTime() - newest > ORPHAN_QUEUED_MS) settled += await settleNurtureLogs(key, 'failed');
    }
  }
  const abandoned = await emailOutboxDeps.NurtureLog.updateMany(
    { status: 'queued', idempotency_key: { $in: ['', null] }, createdAt: { $lt: new Date(now.getTime() - STALE_MS) } },
    { $set: { status: 'failed' } },
  );
  settled += Number(abandoned?.modifiedCount || 0);
  const uncounted = await emailOutboxDeps.NurtureLog.find(uncountedNurtureFilter())
    .select(NURTURE_LOG_FIELDS)
    .limit(50)
    .lean();
  let counted = 0;
  const countedKeys = new Set();
  for (const log of uncounted) {
    const key = log.idempotency_key || String(log._id);
    if (countedKeys.has(key)) continue;
    countedKeys.add(key);
    if (await countSafely(log)) counted += 1;
  }
  return { settled, counted };
}

async function sweepBulkItems() {
  const jobs = await emailOutboxDeps.BulkNurtureJob.find({
    type: 'bulk_nurture_send',
    status: 'running',
    'items.status': 'queued',
  }).select('items.idempotency_key items.status').limit(20).lean();
  const keys = [...new Set(jobs.flatMap((job) => (job.items || [])
    .filter((item) => item.status === 'queued' && item.idempotency_key)
    .map((item) => item.idempotency_key)))];
  let settled = 0;
  if (!keys.length) return settled;
  const deliveries = await emailOutboxDeps.EmailDelivery.find({ idempotency_key: { $in: keys } })
    .select('idempotency_key status last_error')
    .lean();
  const byKey = new Map(deliveries.map((item) => [item.idempotency_key, item]));
  for (const key of keys) settled += await settleBulkItemFromDelivery(key, byKey.get(key) || null);
  return settled;
}

const STUCK_REPLY_MS = 30 * 60 * 1000;

async function sweepStuckSupportReplies(now) {
  const requests = emailOutboxDeps.ProfessionalSupportRequest;
  if (typeof requests?.find !== 'function') return 0;
  const cutoff = new Date(now.getTime() - STUCK_REPLY_MS);
  const docs = await requests.find({
    replies: { $elemMatch: { status: 'queued', sent_at: { $lt: cutoff } } },
  }).select('replies.idempotency_key replies.status replies.sent_at').limit(50).lean();
  let failed = 0;
  for (const doc of docs || []) {
    for (const reply of doc.replies || []) {
      if (reply.status !== 'queued' || !reply.sent_at || new Date(reply.sent_at) >= cutoff) continue;
      const key = String(reply.idempotency_key || '');
      if (key) {
        const delivery = await emailOutboxDeps.EmailDelivery.findOne({ idempotency_key: key }).select('_id').lean();
        if (delivery) continue;
      }
      const changed = await requests.updateOne(
        { _id: doc._id },
        { $set: { 'replies.$[reply].status': 'failed', 'replies.$[reply].error': 'This reply was not queued.' } },
        { arrayFilters: [{ 'reply.idempotency_key': key, 'reply.status': 'queued' }] },
      );
      if (Number(changed?.modifiedCount || changed?.nModified || 0)) failed += 1;
    }
  }
  return failed;
}

export async function sweepEmailOutbox(now = new Date()) {
  const staleBefore = new Date(now.getTime() - STALE_MS);
  const released = await emailOutboxDeps.EmailDelivery.updateMany(
    { status: 'sending', lease_until: { $ne: null, $lt: now }, createdAt: { $gte: staleBefore } },
    { $set: { status: 'queued', next_attempt_at: now, lease_until: null } },
  );
  const stale = await emailOutboxDeps.EmailDelivery.find({
    $or: [
      { status: 'sending' },
      { status: 'queued', source: { $nin: CAMPAIGN_LANE_SOURCES } },
    ],
    createdAt: { $lt: staleBefore },
    ...(staleSweepAfter ? { _id: { $gt: staleSweepAfter } } : {}),
  }).sort({ _id: 1 }).limit(100).lean();
  staleSweepAfter = stale.length < 100 ? null : stale[stale.length - 1]?._id || null;
  let expired = 0;
  for (const delivery of stale) {
    const changed = await emailOutboxDeps.EmailDelivery.updateOne(
      { _id: delivery._id, status: delivery.status },
      { $set: { status: 'failed', lease_until: null, settled_at: now, last_error: 'Not delivered within 24 hours. It can be sent again.' } },
    );
    if (changed.modifiedCount) {
      expired += 1;
      await mirrorOnLead(delivery, 'failed');
    }
  }
  const resetExpired = await emailOutboxDeps.EmailDelivery.updateMany(
    { source: RESET_SOURCE, status: 'queued', createdAt: { $lt: new Date(now.getTime() - RESET_LIFE_MS) } },
    { $set: { status: 'failed', lease_until: null, settled_at: now, last_error: 'The reset code expired before delivery.', text_body: '', html_body: '' } },
  );
  expired += Number(resetExpired?.modifiedCount || 0);
  const leads = await emailOutboxDeps.EnterpriseInquiry.find({
    'guide_emails.status': { $in: ['queued', 'sending'] },
    ...(leadSweepAfter ? { _id: { $gt: leadSweepAfter } } : {}),
  })
    .select('_id guide_emails')
    .sort({ _id: 1 })
    .limit(50)
    .lean();
  leadSweepAfter = leads.length < 50 ? null : leads[leads.length - 1]?._id || null;
  let reconciled = 0;
  for (const lead of leads) {
    try {
      if (duplicateGuideKeys(lead.guide_emails)) await dedupeGuideEmails(lead._id);
      const changes = await reconcileGuideEmails(lead, now);
      reconciled += Object.keys(changes || {}).length;
    } catch (error) {
      logger.warn(`Email outbox could not update one lead's email history. Reason: ${error?.message || 'unknown error'}.`);
    }
  }
  let nurture = { settled: 0, counted: 0 };
  let bulk = 0;
  try {
    nurture = await sweepNurtureLogs(now);
  } catch (error) {
    logger.warn(`Email outbox could not check nurture logs. Reason: ${error?.message || 'unknown error'}.`);
  }
  try {
    bulk = await sweepBulkItems();
  } catch (error) {
    logger.warn(`Email outbox could not check bulk follow-ups. Reason: ${error?.message || 'unknown error'}.`);
  }
  let supportReplies = 0;
  try {
    supportReplies = await sweepStuckSupportReplies(now);
  } catch (error) {
    logger.warn(`Email outbox could not check support replies. Reason: ${error?.message || 'unknown error'}.`);
  }
  let staleBulk = 0;
  try {
    const { settleExpiredBulkSendJobs } = await import('../controllers/nurtureBulkController.js');
    staleBulk = await settleExpiredBulkSendJobs(now, emailOutboxDeps.BulkNurtureJob);
  } catch (error) {
    logger.warn(`Email outbox could not recover bulk follow-ups. Reason: ${error?.message || 'unknown error'}.`);
  }
  const returned = Number(released?.modifiedCount || released?.nModified || 0);
  if (returned || expired || reconciled || nurture.settled || nurture.counted || bulk || supportReplies || staleBulk) {
    logger.info(`Email outbox sweep. Put ${emailsWord(returned)} back in the queue. Marked ${emailsWord(expired)} not sent after 24 hours. Updated ${reconciled} ${reconciled === 1 ? 'lead record' : 'lead records'}. Settled ${nurture.settled} nurture ${nurture.settled === 1 ? 'log' : 'logs'} and counted ${nurture.counted}. Settled ${bulk} bulk ${bulk === 1 ? 'item' : 'items'}. Marked ${supportReplies} support ${supportReplies === 1 ? 'reply' : 'replies'} not sent.`);
  }
  return { stale: stale.length, leads: leads.length, returned, expired, reconciled, nurture, bulk, supportReplies, staleBulk };
}

export function kickEmailOutbox() {
  if (!pollTimer) return;
  setImmediate(() => {
    void drainEmailOutbox().catch((error) => logger.warn(`Email outbox drain failed. Reason: ${error?.message || 'unknown error'}.`));
  });
}

export function startEmailOutbox() {
  if (pollTimer) return false;
  pollTimer = setInterval(() => {
    void drainEmailOutbox().catch((error) => logger.warn(`Email outbox drain failed. Reason: ${error?.message || 'unknown error'}.`));
  }, POLL_MS);
  pollTimer.unref?.();
  sweepTimer = setInterval(() => {
    void sweepEmailOutbox().catch((error) => logger.warn(`Email outbox sweep failed. Reason: ${error?.message || 'unknown error'}.`));
  }, SWEEP_MS);
  sweepTimer.unref?.();
  void sweepEmailOutbox().catch((error) => logger.warn(`Email outbox sweep failed. Reason: ${error?.message || 'unknown error'}.`));
  void auditCollapsedNurtureKeys(emailOutboxDeps.NurtureLog).then((collisions) => {
    if (collisions) logger.warn(`Email outbox found ${collisions} nurture ${collisions === 1 ? 'key' : 'keys'} shared by more than one client. Those sends were left as recorded.`);
  }).catch((error) => logger.warn(`Email outbox could not audit nurture keys. Reason: ${error?.message || 'unknown error'}.`));
  logger.info('Email outbox is running. It checks the queue every 5 seconds and sends up to 10 emails each pass. A stuck email goes back in the queue. An email still waiting after 24 hours is marked not sent.');
  return true;
}
