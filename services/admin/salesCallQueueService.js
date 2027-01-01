import mongoose from 'mongoose';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CampaignLifecycleHold from '../../models/CampaignLifecycleHold.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import EmailPreference from '../../models/EmailPreference.js';
import ProspectContact from '../../models/ProspectContact.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import User from '../../models/User.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import { fail, ok } from './adminCommon.js';
import { recordAdminAudit } from './adminAuditService.js';
import { normalizeE164, pickSalesPhone } from '../proChat/voicePhone.js';
import { nextWeekdayWindow, zoneForRegion, zoneForRegionKnown, zoneForPhone } from '../campaign/campaignSchedule.js';
import logger from '../../utils/logger.js';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_CALLING_MS = 30 * 60 * 1000;
const RETRY_MIN_GAP_MS = 24 * 60 * 60 * 1000;
const MAX_CALL_ATTEMPTS = 3;
const PAID_PRO_STATUSES = ['trialing', 'active', 'past_due'];
const PAID_CLIENT_STATUSES = ['trialing', 'active', 'past_due'];
const STAGE_RANK = { '': 0, new: 1, calling: 2, ready_to_call: 3, meeting_qualified: 4, ready: 5 };
const ACTIVE_QUEUE_STATUSES = ['pending', 'approved', 'calling', 'retry', 'snoozed'];

function text(value) {
  return String(value || '').trim();
}

function normEmail(value) {
  return text(value).toLowerCase();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
}

function emailFilter(address) {
  return { email: new RegExp('^\\s*' + escapeRegex(address) + '\\s*$', 'i') };
}

function invalidateSyncCaches() {
  void import('./adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  void import('./salesPipelineVersion.js').then((mod) => mod.bumpSalesPipelineVersion()).catch(() => {});
  void import('../../controllers/adminCampaign/studioReads.js').then((mod) => mod.clearStudioReads()).catch(() => {});
}

function stageRank(stage) {
  return STAGE_RANK[text(stage)] ?? 0;
}

export async function syncSuppressedToInquiries(email) {
  const address = normEmail(email);
  if (!address || EnterpriseInquiry.db?.readyState !== 1) return 0;
  const res = await EnterpriseInquiry.updateMany(
    emailFilter(address),
    {
      $set: {
        'call_queue.status': 'cancelled',
      },
    },
  );
  if (res?.modifiedCount) invalidateSyncCaches();
  return Number(res?.modifiedCount || 0);
}

export async function backfillSuppressedInquiries() {
  if (EmailSuppression.db?.readyState !== 1) return { checked: 0, updated: 0 };
  const rows = await EmailSuppression.find({}).select('email').lean();
  const emails = [...new Set(rows.map((r) => normEmail(r.email)).filter(Boolean))];
  if (!emails.length) return { checked: 0, updated: 0 };
  let updated = 0;
  for (const address of emails) {
    const res = await EnterpriseInquiry.updateMany(
      { ...emailFilter(address), 'call_queue.status': { $nin: ['cancelled', 'done', ''] } },
      { $set: { 'call_queue.status': 'cancelled' } },
    );
    updated += Number(res?.modifiedCount || 0);
  }
  return { checked: emails.length, updated };
}

function e164PhoneForZone(inquiry, phone) {
  return phone || inquiry?.call_permission?.phone || inquiry?.phone || '';
}

async function resolveLeadPhoneAndRegion(inquiry) {
  const address = normEmail(inquiry?.email);
  let user = inquiry?.user_id
    ? await User.findById(inquiry.user_id).select('_id email phone first_name last_name role').lean()
    : null;
  if (!user && address) {
    user = await User.findOne(emailFilter(address)).select('_id email phone first_name last_name role').lean();
  }
  const [profile, prospect] = await Promise.all([
    user?._id ? ProfessionalProfile.findOne({ user_id: user._id }).select('phone province city').lean() : null,
    address ? ProspectContact.findOne({ email: address }).select('phone region consent_basis consent_at').lean() : null,
  ]);
  const rawPhone = pickSalesPhone({
    inquiryPhone: inquiry?.phone || prospect?.phone || '',
    profilePhone: profile?.phone || '',
    userPhone: user?.phone || '',
  });
  const e164 = normalizeE164(rawPhone);
  const region = text(prospect?.region || profile?.province || inquiry?.city || inquiry?.country);
  return { user, profile, prospect, phone: e164, region };
}

async function isPaidSubscriber(userId) {
  if (!userId) return false;
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: userId, status: { $in: PAID_PRO_STATUSES } }),
    ClientSubscription.exists({ user_id: userId, status: { $in: PAID_CLIENT_STATUSES } }),
  ]);
  return Boolean(pro || client);
}

const DIAL_FAILURE_PATTERN = /sip|trial|twilio|livekit|rejected|timed? ?out|could not be started|not verified|failed/i;
const UNANSWERED_PATTERN = /rang (for \d+ seconds )?without an answer|hung up before answering|was not answered/i;

export function isFailedDial(call) {
  if (!call) return false;
  if (call.voice_outcome === 'dial_failed') return true;
  const message = text(call.transcription_error_message);
  if (call.started_at || !message) return false;
  if (UNANSWERED_PATTERN.test(message)) return false;
  return DIAL_FAILURE_PATTERN.test(message);
}

async function wasCalledRecently(inquiry, address, now) {
  const since = new Date(now.getTime() - SEVEN_DAYS_MS);
  if (inquiry?.call_queue?.last_called_at && new Date(inquiry.call_queue.last_called_at) >= since) {
    const lastCall = inquiry.call_queue.last_call_id
      ? await ProfessionalCall.findById(inquiry.call_queue.last_call_id).select('started_at voice_outcome transcription_error_message').lean()
      : null;
    if (!isFailedDial(lastCall)) return true;
  }
  const ids = [String(inquiry._id)];
  if (address) {
    const siblings = await EnterpriseInquiry.find(emailFilter(address)).select('_id').lean();
    for (const s of siblings) {
      const sid = String(s._id);
      if (!ids.includes(sid)) ids.push(sid);
    }
  }
  const recent = await ProfessionalCall.find({
    voice_target_type: 'sales',
    voice_target_id: { $in: ids },
    voice_practice: { $ne: true },
    createdAt: { $gte: since },
  }).select('started_at voice_outcome transcription_error_message').lean();
  return recent.some((call) => !isFailedDial(call));
}

/** Compare two phone numbers by the last 10 digits after putting each in one format. */
export function phonesMatch(left, right) {
  const a = (normalizeE164(left) || text(left)).replace(/\D/g, '');
  const b = (normalizeE164(right) || text(right)).replace(/\D/g, '');
  const digits = b.slice(-10);
  return Boolean(digits.length >= 7 && a.endsWith(digits));
}

async function hasDoNotCall(inquiry, address) {
  if (inquiry?.voice_pipeline?.do_not_call) return true;
  const ids = [String(inquiry._id)];
  const phone = normalizeE164(inquiry?.phone) || text(inquiry?.phone);
  const siblingFilter = [];
  if (address) siblingFilter.push(emailFilter(address));
  // Phone numbers are compared in one format, with the last digits catching older saved formats.
  const digits = phone.replace(/\D/g, '').slice(-10);
  if (digits.length >= 7) siblingFilter.push({ phone: new RegExp(digits.split('').join('\\D*') + '\\D*$') });
  if (siblingFilter.length) {
    const siblings = (await EnterpriseInquiry.find({ $or: siblingFilter }).select('_id email phone voice_pipeline.do_not_call').lean())
      .filter((row) => {
        if (address && normEmail(row.email) === address) return true;
        return phonesMatch(phone, row.phone);
      });
    if (siblings.some((s) => s.voice_pipeline?.do_not_call)) return true;
    for (const s of siblings) {
      const sid = String(s._id);
      if (!ids.includes(sid)) ids.push(sid);
    }
  }
  const callDnc = await ProfessionalCall.exists({
    voice_target_type: 'sales',
    voice_target_id: { $in: ids },
    'voice_pipeline.do_not_call': true,
  });
  return Boolean(callDnc);
}

export async function evaluateReadyToCallEligibility(inquiry, { skipCooldown = false, now = new Date() } = {}) {
  if (!inquiry?._id) return { eligible: false, reason: 'missing_lead' };
  const address = normEmail(inquiry.email);
  if (inquiry.close_outcome === 'won') return { eligible: false, reason: 'closed_won' };
  if (inquiry.close_outcome === 'lost') return { eligible: false, reason: 'closed' };
  if (await hasDoNotCall(inquiry, address)) {
    return { eligible: false, reason: 'do_not_call' };
  }
  const { user, prospect, phone, region } = await resolveLeadPhoneAndRegion(inquiry);
  if (!phone) return { eligible: false, reason: 'missing_phone' };
  if (/\+?1?555/.test(phone)) {
    return { eligible: false, reason: 'test_record', phone, region, timezone: '' };
  }
  const timezone = (region ? zoneForRegionKnown(region) : '') || zoneForPhone(e164PhoneForZone(inquiry, phone));
  if (await isPaidSubscriber(user?._id || inquiry.user_id)) {
    return { eligible: false, reason: 'paid_subscriber', phone, region, timezone };
  }
  if (!skipCooldown && await wasCalledRecently(inquiry, address, now)) {
    return { eligible: false, reason: 'called_within_7_days', phone, region, timezone };
  }
  // Ravi calls only with saved call permission for this number and a known time zone.
  const permittedPhone = normalizeE164(inquiry.call_permission?.phone) || text(inquiry.call_permission?.phone);
  const hasCallConsent = Boolean(inquiry.call_permission?.allowed && (!permittedPhone || permittedPhone === phone));
  if (!hasCallConsent) return { eligible: false, reason: 'missing_call_permission', phone, region, timezone };
  if (!timezone) return { eligible: false, reason: 'unknown_region', phone, region, timezone: '' };
  return { eligible: true, phone, region, timezone };
}

const HOT_MS = 14 * 24 * 60 * 60 * 1000;

function hotClick(link, path = '') {
  return link === 'paid' || /checkout|pricing|billing|demo/.test(String(path || ''));
}

async function markHotIfNeeded(inquiry, { kind, campaignId, link }) {
  if (!inquiry?._id) return;
  const CampaignEvent = (await import('../../models/CampaignEvent.js')).default;
  const since = new Date(Date.now() - HOT_MS);
  const clicks = await CampaignEvent.find({ email: normEmail(inquiry.email), kind: 'clicked', createdAt: { $gte: since } }).select('createdAt link').lean();
  const days = new Set(clicks.map((row) => new Date(row.createdAt).toISOString().slice(0, 10)));
  const paid = hotClick(link) || clicks.some((row) => hotClick(row.link));
  const requested = text(inquiry.call_queue?.trigger) === 'call_request';
  if (!(paid || days.size >= 2 || requested || kind === 'call_request')) return;
  await EnterpriseInquiry.updateOne(
    { _id: inquiry._id },
    { $set: { campaign_sales_ready: true, campaign_sales_ready_at: new Date() } },
  );
}

export async function syncCampaignEngagementToPipeline({ email, kind, campaignId = '', stepId = '', variant = '', link = '' }) {
  if (!['clicked', 'visited', 'replied'].includes(text(kind))) return null;
  const address = normEmail(email);
  if (!address || EnterpriseInquiry.db?.readyState !== 1) return null;
  try {
    const { ensureCampaignLead } = await import('../campaign/campaignLeadSync.js');
    const inquiry = await ensureCampaignLead({ email: address, campaignId, stepId, variant, kind });
    if (!inquiry) return null;
    await markHotIfNeeded(inquiry, { kind, campaignId, link });
    const queueStatus = text(inquiry.call_queue?.status);
    if (queueStatus === 'skipped' || ACTIVE_QUEUE_STATUSES.includes(queueStatus)) {
      return inquiry;
    }
    const siblingActive = await EnterpriseInquiry.exists({
      ...emailFilter(address),
      _id: { $ne: inquiry._id },
      'call_queue.status': { $in: ACTIVE_QUEUE_STATUSES },
    });
    if (siblingActive) return inquiry;
    const gate = await evaluateReadyToCallEligibility(inquiry);
    const phone = gate.phone || '';
    const permPhone = normalizeE164(inquiry.call_permission?.phone) || text(inquiry.call_permission?.phone);
    const permitted = Boolean(inquiry.call_permission?.allowed && (!permPhone || permPhone === phone));
    const blockedReason = ['closed_won', 'opted_out', 'suppressed', 'do_not_call', 'test_record', 'paid_subscriber'].includes(gate.reason);
    const teamReason = !phone ? 'No phone number is saved, so the team should follow up.' : !permitted ? 'No call permission is saved, so the team should follow up.' : '';
    if (teamReason && inquiry.close_outcome !== 'won' && inquiry.close_outcome !== 'lost' && !blockedReason) {
      // Clickers Ravi cannot call go to the Team list with the reason.
      await EnterpriseInquiry.updateOne(
        { _id: inquiry._id },
        { $set: { call_queue: { status: 'pending', trigger: kind, route: 'team', approved_by: null, approved_at: null, scheduled_at: null, snooze_until: null, skip_reason: '', hold_reason: teamReason, call_attempts: Number(inquiry.call_queue?.call_attempts || 0), last_called_at: inquiry.call_queue?.last_called_at || null, last_call_id: inquiry.call_queue?.last_call_id || null, previous_stage: text(inquiry.pipeline_stage) || 'new', timezone: gate.timezone || '' } } },
      );
    } else if (permitted && inquiry.close_outcome !== 'won' && inquiry.close_outcome !== 'lost' && phone && !blockedReason) {
      const prevStage = text(inquiry.pipeline_stage) || 'new';
      await EnterpriseInquiry.updateOne(
        { _id: inquiry._id },
        {
          $set: {
            pipeline_stage: prevStage === 'calling' || prevStage === 'ready' ? prevStage : 'new',
            call_queue: {
              status: 'pending',
              trigger: kind,
              route: 'ravi',
              approved_by: null,
              approved_at: null,
              scheduled_at: null,
              snooze_until: null,
              skip_reason: '',
              hold_reason: gate.eligible ? '' : text(gate.reason),
              call_attempts: Number(inquiry.call_queue?.call_attempts || 0),
              last_called_at: inquiry.call_queue?.last_called_at || null,
              last_call_id: inquiry.call_queue?.last_call_id || null,
              previous_stage: prevStage,
              timezone: gate.timezone || '',
            },
          },
        },
      );
    }
    invalidateSyncCaches();
    return inquiry;
  } catch (error) {
    logger.warn('Campaign engagement pipeline sync skipped', { email: address, message: error?.message });
    return null;
  }
}

export async function backfillClickedContactsToPipeline() {
  const clicked = await EmailCampaignEnrollment.find({ clicked: true }).select('email campaign_key variant').lean();
  let processed = 0;
  for (const row of clicked) {
    const res = await syncCampaignEngagementToPipeline({
      email: row.email,
      kind: 'clicked',
      campaignId: row.campaign_key,
      variant: row.variant,
    });
    if (res) processed += 1;
  }
  return { totalClicked: clicked.length, processed };
}

export async function stopAcquisitionOnConversion(email, reason = 'converted') {
  const address = normEmail(email);
  if (!address) return 0;
  const [enr] = await Promise.all([
    EmailCampaignEnrollment.updateMany(
      { email: address, journey: 'acquisition', status: { $in: ['active', 'paused'] } },
      { $set: { status: 'stopped', next_send_at: null, held: false, stop_reason: reason } },
    ),
    EnterpriseInquiry.updateMany(
      { ...emailFilter(address), 'call_queue.status': { $in: ['pending', 'approved', 'snoozed', 'retry'] } },
      { $set: { 'call_queue.status': 'cancelled' } },
    ),
  ]);
  invalidateSyncCaches();
  return Number(enr?.modifiedCount || 0);
}

export async function propagateSalesVoiceOutcome({ callId, inquiryId, outcome, plan = '', note = '', pipeline = null, callbackAt = null }) {
  const { syncCallResult } = await import('../proChat/callResultSync.js');
  return syncCallResult({ callId, inquiryId, outcome, plan, note, pipeline, callbackAt });
}

export async function decideSalesCallQueueService(id, body = {}, actorUser = null) {
  if (!mongoose.isValidObjectId(id)) return fail(400, 'Invalid sales lead id.');
  const action = text(body?.action).toLowerCase();
  if (!['approve', 'snooze', 'skip', 'remove', 'reopen', 'team_result', 'enqueue'].includes(action)) {
    return fail(400, 'Action must be approve, snooze, skip, remove, reopen, team_result, or enqueue.');
  }
  const row = await EnterpriseInquiry.findById(id);
  if (!row) return fail(404, 'Sales lead not found.');
  const now = new Date();
  const actorId = actorUser?._id || actorUser?.id || null;
  let adminPermission = null;

  if (['enqueue', 'approve'].includes(action) && body?.save_permission === true && !actorId) {
    return fail(403, 'An admin is required to save call permission.');
  }

  const permissionAudit = async () => {
    if (!adminPermission) return;
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.lead.call_permission',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: { allowed: true, phone: adminPermission.phone, approved_by: String(actorId), source: 'admin', queue_action: action },
    });
  };

  if (action === 'enqueue') {
    const status = text(row.call_queue?.status);
    if (['pending', 'approved', 'calling', 'retry', 'snoozed', 'needs_review', 'held'].includes(status)) {
      return fail(409, 'This lead is already on the call list.');
    }
    const gate = await evaluateReadyToCallEligibility(row, { now });
    if (gate.reason === 'missing_call_permission' && body?.save_permission === true && actorId) {
      const { CALL_PERMISSION_WORDING } = await import('./callPermissionService.js');
      adminPermission = {
        allowed: true,
        phone: gate.phone,
        source: 'admin',
        wording: CALL_PERMISSION_WORDING,
        at: now,
        admin_id: actorId,
      };
    }
    if (!gate.eligible && !adminPermission && !['unknown_region'].includes(gate.reason)) {
      return fail(409, gate.reason === 'missing_call_permission' ? 'Save call permission for this lead before adding it to the call list.' : 'This lead cannot join the call list.', { reason: gate.reason || '' });
    }
    const tz = gate.timezone || '';
    const held = !tz;
    const scheduledAt = held ? null : nextWeekdayWindow(now, tz);
    const permissionSet = adminPermission ? { call_permission: adminPermission } : {};
    const permissionGuard = adminPermission ? {
      'voice_pipeline.do_not_call': { $ne: true },
      close_outcome: { $nin: ['won', 'lost'] },
    } : {};
    const updated = await EnterpriseInquiry.findOneAndUpdate(
      { _id: row._id, ...permissionGuard, $or: [{ 'call_queue.status': { $in: ['', 'skipped', 'cancelled', 'done', null] } }, { 'call_queue.status': { $exists: false } }] },
      {
        $set: {
          ...permissionSet,
          pipeline_stage: ['calling', 'ready'].includes(text(row.pipeline_stage)) ? row.pipeline_stage : 'new',
          call_queue: {
            status: held ? 'held' : 'approved',
            trigger: 'manual',
            route: 'ravi',
            approved_by: actorId,
            approved_at: now,
            scheduled_at: scheduledAt,
            snooze_until: null,
            skip_reason: '',
            hold_reason: held ? 'Region is unknown, so this call is waiting for an admin.' : '',
            call_attempts: Number(row.call_queue?.call_attempts || 0),
            last_called_at: row.call_queue?.last_called_at || null,
            last_call_id: row.call_queue?.last_call_id || null,
            previous_stage: text(row.pipeline_stage) || 'new',
            timezone: tz,
          },
        },
      },
      { new: true },
    ).lean();
    if (!updated) return fail(409, adminPermission ? 'This lead changed before it could be added to the call list. Refresh and try again.' : 'This lead is already on the call list.');
    await permissionAudit();
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.call_queue.enqueue',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: {
        previous_status: status,
        timezone: tz,
        status: held ? 'held' : 'approved',
        approved_by: String(actorId || ''),
        approved_at: now.toISOString(),
        consent_source: 'admin_click',
        scheduled_at: scheduledAt ? scheduledAt.toISOString() : null,
      },
    });
    invalidateSyncCaches();
    return ok({ item: { id: String(row._id), call_queue: updated.call_queue, pipeline_stage: updated.pipeline_stage } });
  }

  if (action === 'team_result') {
    const outcome = text(body?.outcome).toLowerCase();
    if (!outcome) return fail(400, 'Choose the call result.');
    const { syncCallResult } = await import('../proChat/callResultSync.js');
    const saved = await syncCallResult({ inquiryId: row._id, outcome, note: body?.note || 'Logged by the team' });
    if (!saved?.ok) return fail(400, 'That call result could not be saved.');
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.call_queue.team_result',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: { outcome },
    });
    return ok({ item: { id: String(row._id), outcome } });
  }

  if (action === 'approve') {
    let gate = await evaluateReadyToCallEligibility(row, { now });
    if (gate.reason === 'missing_call_permission' && body?.save_permission === true && actorId) {
      if (gate.timezone) {
        const { CALL_PERMISSION_WORDING } = await import('./callPermissionService.js');
        adminPermission = {
          allowed: true,
          phone: gate.phone,
          source: 'admin',
          wording: CALL_PERMISSION_WORDING,
          at: now,
          admin_id: actorId,
        };
        gate = { ...gate, eligible: true, reason: '' };
      } else {
        gate = { ...gate, reason: 'unknown_region' };
      }
    }
    if (gate.reason === 'unknown_region' || (gate.eligible && !gate.timezone)) {
      await EnterpriseInquiry.updateOne(
        { _id: row._id },
        { $set: { 'call_queue.status': 'held', 'call_queue.hold_reason': 'Region is unknown, so this call is waiting for an admin.' } },
      );
      invalidateSyncCaches();
      return fail(400, 'Lead region is unknown, so the call is held.');
    }
    if (!gate.eligible) {
      return fail(409, gate.reason === 'missing_call_permission' ? 'This lead has not given call permission, so it cannot be approved for Ravi.' : 'This lead is not eligible for a call.', { reason: gate.reason || '' });
    }
    const tz = gate.timezone;
    const scheduledAt = nextWeekdayWindow(now, tz);
    const updated = await EnterpriseInquiry.findOneAndUpdate(
      {
        _id: row._id,
        'call_queue.status': { $in: ['pending', 'held', 'needs_review', '', null] },
        ...(adminPermission ? { 'voice_pipeline.do_not_call': { $ne: true }, close_outcome: { $nin: ['won', 'lost'] } } : {}),
      },
      {
        $set: {
          ...(adminPermission ? { call_permission: adminPermission, 'call_queue.route': 'ravi' } : {}),
          pipeline_stage: text(row.pipeline_stage) === 'calling' || text(row.pipeline_stage) === 'ready' ? row.pipeline_stage : 'new',
          'call_queue.status': 'approved',
          'call_queue.approved_by': actorId,
          'call_queue.approved_at': now,
          'call_queue.scheduled_at': scheduledAt,
          'call_queue.snooze_until': null,
          'call_queue.skip_reason': '',
          'call_queue.timezone': tz,
        },
      },
      { new: true },
    ).lean();
    if (!updated) return fail(409, 'This lead is already approved or not pending review.');
    await permissionAudit();
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.call_queue.approve',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: {
        approved_by: String(actorId || ''),
        approved_at: now.toISOString(),
        scheduled_at: scheduledAt.toISOString(),
        timezone: tz,
        trigger: text(row.call_queue?.trigger),
        transcription_consent: true,
        consent_source: adminPermission ? 'admin' : (text(row.call_permission?.source) || 'saved_permission'),
      },
    });
    invalidateSyncCaches();
    return ok({ item: { id: String(row._id), call_queue: updated.call_queue, pipeline_stage: updated.pipeline_stage } });
  }

  if (action === 'remove') {
    const prevStage = ['new', 'calling', 'ready'].includes(text(row.call_queue?.previous_stage))
      ? text(row.call_queue.previous_stage)
      : (text(row.pipeline_stage) || 'new');
    await EnterpriseInquiry.updateOne(
      { _id: row._id },
      {
        $set: {
          pipeline_stage: prevStage,
          'call_queue.status': 'cancelled',
          'call_queue.scheduled_at': null,
          'call_queue.snooze_until': null,
          'call_queue.approved_by': null,
          'call_queue.approved_at': null,
          'call_queue.hold_reason': '',
        },
      },
    );
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.call_queue.remove',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: { previous_status: text(row.call_queue?.status), returned_stage: prevStage },
    });
    invalidateSyncCaches();
    return ok({ item: { id: String(row._id), status: 'cancelled', pipeline_stage: prevStage } });
  }

  if (action === 'snooze') {
    const days = Number(body?.snooze_days);
    const until = [1, 3, 7].includes(days) ? new Date(now.getTime() + days * 24 * 60 * 60 * 1000) : new Date(body?.snooze_until || '');
    if (Number.isNaN(until.getTime()) || until.getTime() <= now.getTime()) {
      return fail(400, 'Choose a future snooze date.');
    }
    await EnterpriseInquiry.updateOne(
      { _id: row._id },
      {
        $set: {
          'call_queue.status': 'snoozed',
          'call_queue.snooze_until': until,
          'call_queue.scheduled_at': null,
        },
      },
    );
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.call_queue.snooze',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: { snooze_until: until.toISOString() },
    });
    invalidateSyncCaches();
    return ok({ item: { id: String(row._id), status: 'snoozed', snooze_until: until } });
  }

  if (action === 'skip') {
    const reason = text(body?.skip_reason);
    if (!reason) return fail(400, 'A skip reason is required.');
    const prevStage = ['new', 'calling', 'ready'].includes(text(row.call_queue?.previous_stage))
      ? text(row.call_queue.previous_stage)
      : 'calling';
    await EnterpriseInquiry.updateOne(
      { _id: row._id },
      {
        $set: {
          pipeline_stage: prevStage,
          'call_queue.status': 'skipped',
          'call_queue.skip_reason': reason.slice(0, 240),
          'call_queue.scheduled_at': null,
        },
      },
    );
    await recordAdminAudit({
      actorUserId: actorId,
      action: 'sales.call_queue.skip',
      targetType: 'sales_lead',
      targetId: String(row._id),
      meta: { skip_reason: reason.slice(0, 240), returned_stage: prevStage },
    });
    invalidateSyncCaches();
    return ok({ item: { id: String(row._id), status: 'skipped', pipeline_stage: prevStage } });
  }

  const reopenApproved = Boolean(row.call_queue?.approved_by);
  const reopenTz = text(row.call_queue?.timezone);
  await EnterpriseInquiry.updateOne(
    { _id: row._id },
    {
      $set: {
        pipeline_stage: 'new',
        'call_queue.status': reopenApproved ? 'approved' : 'pending',
        'call_queue.scheduled_at': reopenApproved ? (reopenTz ? nextWeekdayWindow(now, reopenTz) : now) : null,
        'call_queue.skip_reason': '',
        'call_queue.snooze_until': null,
      },
    },
  );
  await recordAdminAudit({
    actorUserId: actorId,
    action: 'sales.call_queue.reopen',
    targetType: 'sales_lead',
    targetId: String(row._id),
    meta: {},
  });
  invalidateSyncCaches();
  return ok({ item: { id: String(row._id), status: 'pending', pipeline_stage: 'new' } });
}

export async function dispatchDueApprovedCalls({ now = new Date(), limit = 1, dialer = null } = {}) {
  if (EnterpriseInquiry.db?.readyState !== 1) return { woken: 0, dialed: 0, cancelled: 0 };
  const paused = await import('./salesPipelineVersion.js').then((mod) => mod.readCallListPaused()).catch(() => '');
  if (paused) return { woken: 0, dialed: 0, cancelled: 0, paused };
  let woken = 0;
  let dialed = 0;
  let cancelled = 0;

  const staleBefore = new Date(now.getTime() - STALE_CALLING_MS);
  await EnterpriseInquiry.updateMany(
    { 'call_queue.status': 'calling', $or: [{ 'call_queue.last_called_at': { $lte: staleBefore } }, { 'call_queue.last_called_at': null, updatedAt: { $lte: staleBefore } }] },
    { $set: { pipeline_stage: 'new', 'call_queue.status': 'pending' } },
  );
  const dueSnoozed = await EnterpriseInquiry.find({
    'call_queue.status': 'snoozed',
    'call_queue.snooze_until': { $lte: now },
  }).limit(20);

  for (const row of dueSnoozed) {
    const isCallback = row.voice_outcome === 'callback' && Boolean(row.call_queue?.approved_by);
    const gate = await evaluateReadyToCallEligibility(row, { skipCooldown: isCallback, now });
    if (!gate.eligible) {
      const held = gate.reason === 'unknown_region';
      await EnterpriseInquiry.updateOne(
        { _id: row._id },
        { $set: held
          ? { 'call_queue.status': 'held', 'call_queue.hold_reason': 'Region is unknown, so this call is waiting for an admin.' }
          : { 'call_queue.status': 'cancelled' } },
      );
      if (!held) cancelled += 1;
      continue;
    }
    if (isCallback) {
      const tz = text(row.call_queue?.timezone) || gate.timezone;
      if (!tz) {
        await EnterpriseInquiry.updateOne(
          { _id: row._id },
          { $set: { 'call_queue.status': 'held', 'call_queue.hold_reason': 'Region is unknown, so this call is waiting for an admin.' } },
        );
        continue;
      }
      await EnterpriseInquiry.updateOne(
        { _id: row._id },
        { $set: { 'call_queue.status': 'approved', 'call_queue.scheduled_at': nextWeekdayWindow(now, tz) } },
      );
    } else if (row.call_queue?.approved_by) {
      const tz = text(row.call_queue?.timezone) || gate.timezone;
      await EnterpriseInquiry.updateOne(
        { _id: row._id },
        { $set: { 'call_queue.status': 'approved', 'call_queue.scheduled_at': tz ? nextWeekdayWindow(now, tz) : now, 'call_queue.snooze_until': null } },
      );
    } else {
      await EnterpriseInquiry.updateOne(
        { _id: row._id },
        { $set: { pipeline_stage: 'new', 'call_queue.status': 'pending', 'call_queue.snooze_until': null } },
      );
    }
    woken += 1;
  }

  const due = await EnterpriseInquiry.find({
    'call_queue.status': { $in: ['approved', 'retry'] },
    'call_queue.scheduled_at': { $lte: now },
    'call_queue.approved_by': { $ne: null },
    'call_queue.route': { $ne: 'team' },
    'call_permission.allowed': true,
  }).sort({ 'call_queue.trigger': -1, 'call_queue.scheduled_at': 1 }).limit(limit);

  for (const row of due) {
    const claimed = await EnterpriseInquiry.findOneAndUpdate(
      { _id: row._id, 'call_queue.status': { $in: ['approved', 'retry'] }, 'call_queue.approved_by': { $ne: null }, 'call_queue.route': { $ne: 'team' } },
      { $set: { 'call_queue.status': 'calling' } },
      { new: true },
    );
    if (!claimed) continue;
    if (Number(claimed.call_queue?.call_attempts || 0) >= MAX_CALL_ATTEMPTS) {
      await EnterpriseInquiry.updateOne(
        { _id: claimed._id },
        { $set: { pipeline_stage: 'new', 'call_queue.status': 'done' } },
      );
      cancelled += 1;
      continue;
    }
    const isRetryOrCallback = row.call_queue?.status === 'retry' || row.voice_outcome === 'callback';
    const gate = await evaluateReadyToCallEligibility(claimed, { skipCooldown: isRetryOrCallback, now });
    if (!gate.eligible) {
      const held = gate.reason === 'unknown_region';
      await EnterpriseInquiry.updateOne(
        { _id: claimed._id },
        { $set: held
          ? { 'call_queue.status': 'held', 'call_queue.hold_reason': 'Region is unknown, so this call is waiting for an admin.' }
          : { 'call_queue.status': 'cancelled' } },
      );
      if (!held) cancelled += 1;
      continue;
    }
    const tz = text(claimed.call_queue?.timezone) || gate.timezone;
    if (!tz) {
      await EnterpriseInquiry.updateOne(
        { _id: claimed._id },
        { $set: { 'call_queue.status': 'held', 'call_queue.hold_reason': 'Region is unknown, so this call is waiting for an admin.' } },
      );
      continue;
    }
    const nextAllowed = nextWeekdayWindow(now, tz);
    if (nextAllowed.getTime() > now.getTime() + 60 * 1000) {
      await EnterpriseInquiry.updateOne(
        { _id: claimed._id },
        { $set: { 'call_queue.status': row.call_queue?.status || 'approved', 'call_queue.scheduled_at': nextAllowed } },
      );
      continue;
    }
    const startCall = dialer || (await import('../proChat/twilioVoiceService.js')).startAdminVoiceCall;
    const actorUser = await User.findById(claimed.call_queue.approved_by).select('_id email role first_name last_name').lean();
    if (!actorUser) {
      await EnterpriseInquiry.updateOne({ _id: claimed._id }, { $set: { 'call_queue.status': 'pending' } });
      continue;
    }
    const result = await startCall({
      actorUser,
      targetType: 'sales',
      targetId: String(claimed._id),
      toPhone: gate.phone,
      transcriptionConsent: true,
    });
    if (result?.status === 200 || result?.status === 201 || result?.body?.success) {
      const callId = result?.body?.data?.call?.id || result?.body?.call?.id || null;
      await EnterpriseInquiry.updateOne(
        { _id: claimed._id },
        {
          $set: {
            pipeline_stage: 'calling',
            'call_queue.last_called_at': now,
            ...(callId && mongoose.isValidObjectId(callId) ? { 'call_queue.last_call_id': callId } : {}),
          },
        },
      );
      await recordAdminAudit({
        actorUserId: actorUser._id,
        action: 'sales.call_queue.dispatch',
        targetType: 'sales_lead',
        targetId: String(claimed._id),
        meta: {
          approved_by: String(claimed.call_queue.approved_by),
          approved_at: claimed.call_queue.approved_at,
          call_id: String(callId || ''),
          attempt: Number(claimed.call_queue.call_attempts || 0) + 1,
        },
      });
      dialed += 1;
    } else {
      const reason = text(result?.body?.message || result?.message);
      if (/trial/i.test(reason)) {
        const pauseReason = reason || 'Twilio trial limit';
        await import('./salesPipelineVersion.js').then((mod) => mod.setCallListPaused(pauseReason)).catch(() => {});
        await EnterpriseInquiry.updateOne(
          { _id: claimed._id },
          { $set: { 'call_queue.status': 'held', 'call_queue.hold_reason': pauseReason } },
        );
      } else {
        await EnterpriseInquiry.updateOne(
          { _id: claimed._id },
          { $set: { 'call_queue.status': 'held', 'call_queue.hold_reason': (reason || 'The call could not be connected.').slice(0, 240) } },
        );
      }
    }
  }

  if (woken || dialed || cancelled) invalidateSyncCaches();
  return { woken, dialed, cancelled };
}

function callListRank(row) {
  if (text(row.call_queue?.trigger) === 'call_request') return 0;
  if (row.voice_outcome === 'callback') return 1;
  if (row.campaign_sales_ready) return 2;
  return 3;
}

export async function listSalesCallQueueService() {
  const rows = await EnterpriseInquiry.find({
    $or: [
      { source: { $in: ['landing_chat', 'direct_inquiry', 'campaign'] } },
      { source: 'contact', campaign_id: { $nin: ['', null] } },
    ],
    close_outcome: { $nin: ['won', 'lost'] },
    'call_queue.status': { $in: ['pending', 'approved', 'calling', 'retry', 'snoozed', 'needs_review', 'held'] },
    'call_queue.route': { $ne: 'team' },
  }).sort({ updatedAt: -1 }).limit(200).lean();
  rows.sort((a, b) => callListRank(a) - callListRank(b) || new Date(b.campaign_sales_ready_at || b.updatedAt || 0) - new Date(a.campaign_sales_ready_at || a.updatedAt || 0));
  const { presentInquiries, attachCallEligibility } = await import('./adminSalesPipelineService.js');
  const presented = await presentInquiries(rows);
  await attachCallEligibility(presented, rows);
  const items = presented.filter((item) => item.call_eligibility?.reason !== 'test_record');
  const emails = [...new Set(items.map((item) => normEmail(item.email)).filter(Boolean))];
  const CampaignEvent = (await import('../../models/CampaignEvent.js')).default;
  const events = emails.length
    ? await CampaignEvent.find({ email: { $in: emails }, kind: { $in: ['clicked', 'sent'] } }).select('email kind createdAt step_id').sort({ createdAt: -1 }).limit(400).lean()
    : [];
  const latest = new Map();
  for (const event of events) {
    const key = `${normEmail(event.email)}:${event.kind}`;
    if (!latest.has(key)) latest.set(key, event);
  }
  for (const item of items) {
    const address = normEmail(item.email);
    const click = latest.get(`${address}:clicked`);
    const sent = latest.get(`${address}:sent`);
    item.recent_click_at = click?.createdAt || null;
    item.recent_email = sent ? (sent.step_id || 'Campaign email') : '';
    item.recent_email_at = sent?.createdAt || null;
  }
  const paused = await import('./salesPipelineVersion.js').then((mod) => mod.readCallListPaused()).catch(() => '');
  const teamRows = await EnterpriseInquiry.find({
    $or: [
      { source: { $in: ['landing_chat', 'direct_inquiry', 'campaign'] } },
      { source: 'contact', campaign_id: { $nin: ['', null] } },
    ],
    close_outcome: { $nin: ['won', 'lost'] },
    'call_queue.route': 'team',
    'call_queue.status': { $in: ['pending', 'needs_review', 'held'] },
  }).sort({ updatedAt: -1 }).limit(200).lean();
  const listed = new Set([...rows, ...teamRows].map((row) => String(row._id)));
  const clickers = await CampaignEvent.distinct('email', { kind: 'clicked' });
  const extra = clickers.length
    ? await EnterpriseInquiry.find({
      email: { $in: clickers.map((email) => String(email || '').toLowerCase()).filter(Boolean) },
      close_outcome: { $nin: ['won', 'lost'] },
      $or: [
        { source: { $in: ['landing_chat', 'direct_inquiry', 'campaign'] } },
        { source: 'contact', campaign_id: { $nin: ['', null] } },
      ],
    }).sort({ updatedAt: -1 }).limit(200).lean()
    : [];
  for (const row of extra) {
    if (listed.has(String(row._id))) continue;
    const gate = await evaluateReadyToCallEligibility(row);
    if (['closed_won', 'closed', 'do_not_call', 'test_record', 'paid_subscriber'].includes(gate.reason)) continue;
    const phone = gate.phone || '';
    const permPhone = normalizeE164(row.call_permission?.phone) || text(row.call_permission?.phone);
    const permitted = Boolean(row.call_permission?.allowed && (!permPhone || permPhone === phone));
    const teamReason = !phone ? 'No phone number is saved, so the team should follow up.' : !permitted ? 'No call permission is saved, so the team should follow up.' : '';
    if (!teamReason) continue;
    teamRows.push({ ...row, call_queue: { ...(row.call_queue || {}), hold_reason: teamReason } });
    listed.add(String(row._id));
  }
  const teamPresented = await presentInquiries(teamRows);
  const team = teamPresented.map((item, index) => ({ ...item, team_reason: text(teamRows[index]?.call_queue?.hold_reason) || 'The team should follow up.' }));
  return ok({
    items,
    paused,
    ravi: items,
    team,
  });
}

export async function pauseSalesCallListService(body = {}, actorUser = null) {
  const paused = body?.paused !== false;
  const reason = paused ? (text(body?.reason) || 'Paused by an admin') : '';
  const { setCallListPaused } = await import('./salesPipelineVersion.js');
  await setCallListPaused(reason);
  await recordAdminAudit({
    actorUserId: actorUser?._id || actorUser?.id || null,
    action: paused ? 'sales.call_list.pause' : 'sales.call_list.resume',
    targetType: 'sales_call_list',
    targetId: 'call_list',
    meta: { reason },
  });
  return ok({ paused: Boolean(reason), reason });
}
