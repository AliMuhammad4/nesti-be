import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import { nextWeekdayWindow, zoneForRegionKnown, zoneForPhone } from '../campaign/campaignSchedule.js';
import { isSuppressed } from '../campaign/campaignLedger.js';
import { ACQUISITION_PAID_STATUSES } from '../campaign/campaignEligibility.js';
import { bumpSalesPipelineVersion } from '../admin/salesPipelineVersion.js';

const MAX_CALL_ATTEMPTS = 3;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MIN_GAP_MS = 24 * 60 * 60 * 1000;
const ROLE_JOURNEY = 'acquisition';

function text(value) {
  return String(value || '').trim();
}

function normEmail(value) {
  return text(value).toLowerCase();
}

function emailFilter(address) {
  return { email: new RegExp('^\\s*' + address.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '\\s*$', 'i') };
}

async function hasActiveSubscription(address) {
  if (!address) return false;
  const user = await User.findOne(emailFilter(address)).select('_id').lean();
  if (!user?._id) return false;
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: user._id, status: { $in: ACQUISITION_PAID_STATUSES } }),
    ClientSubscription.exists({ user_id: user._id, status: { $in: ACQUISITION_PAID_STATUSES } }),
  ]);
  return Boolean(pro || client);
}

async function hasPaidPlanNow(address) {
  if (!address) return false;
  const user = await User.findOne(emailFilter(address)).select('_id').lean();
  if (!user?._id) return false;
  const paidNow = ['active', 'trialing', 'past_due'];
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: user._id, status: { $in: paidNow } }),
    ClientSubscription.exists({ user_id: user._id, status: { $in: paidNow } }),
  ]);
  return Boolean(pro || client);
}

function clearCaches() {
  void import('../admin/adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  void import('../../controllers/adminCampaign/studioReads.js').then((mod) => mod.clearStudioReads()).catch(() => {});
}

async function pauseRoleEmails(email, reason, until) {
  if (!email) return;
  await EmailCampaignEnrollment.updateMany(
    { email, journey: ROLE_JOURNEY, status: 'active', stopped_by_admin: { $ne: true } },
    { $set: { status: 'paused', held: true, stop_reason: reason, next_send_at: until } },
  );
}

async function stopRoleEmails(email, reason) {
  if (!email) return;
  await EmailCampaignEnrollment.updateMany(
    { email, journey: ROLE_JOURNEY, status: { $in: ['active', 'paused'] }, stopped_by_admin: { $ne: true } },
    { $set: { status: 'stopped', next_send_at: null, held: false, stop_reason: reason } },
  );
}

export async function resumeHeldRoleEmails(now = new Date()) {
  const due = await EmailCampaignEnrollment.find({
    journey: ROLE_JOURNEY,
    status: 'paused',
    held: true,
    stopped_by_admin: { $ne: true },
    stop_reason: { $in: ['voice_qualified', 'voice_callback', 'voice_review'] },
    next_send_at: { $lte: now },
  }).limit(50);
  let resumed = 0;
  for (const row of due) {
    const address = normEmail(row.email);
    if (!address) continue;
    if (await isSuppressed(address)) {
      row.status = 'stopped';
      row.held = false;
      row.stop_reason = 'suppressed';
      row.next_send_at = null;
      await row.save();
      continue;
    }
    if (await hasActiveSubscription(address)) {
      row.status = 'stopped';
      row.held = false;
      row.stop_reason = await hasPaidPlanNow(address) ? 'paid' : 'signed_up';
      row.next_send_at = null;
      await row.save();
      continue;
    }
    const lead = await EnterpriseInquiry.findOne(emailFilter(address)).sort({ updatedAt: -1 }).select('close_outcome email_opted_out voice_pipeline.do_not_call').lean();
    if (!lead || lead.close_outcome === 'won' || lead.close_outcome === 'lost' || lead.email_opted_out) continue;
    row.status = 'active';
    row.held = false;
    row.stop_reason = '';
    row.next_send_at = now;
    await row.save();
    resumed += 1;
  }
  return resumed;
}

export async function syncCallResult({ callId, inquiryId, outcome, plan = '', note = '', pipeline = null, callbackAt = null } = {}) {
  if (!inquiryId) return { ok: false };
  const call = callId ? await ProfessionalCall.findById(callId).select('voice_practice voice_target_type result_synced_at').lean() : null;
  if (call?.voice_practice || call?.voice_target_type === 'test') return { ok: true, skipped: 'practice' };
  if (call?.result_synced_at) return { ok: true, skipped: 'already' };

  const inquiry = await EnterpriseInquiry.findById(inquiryId);
  if (!inquiry) return { ok: false };
  const address = normEmail(inquiry.email);
  const phone = text(inquiry.phone);
  const effective = (pipeline?.do_not_call || outcome === 'do_not_call') ? 'do_not_call' : text(outcome).toLowerCase();
  if (!effective) return { ok: false };

  const now = new Date();
  // Unknown regions stay unknown and are held for an admin instead of falling back to Toronto.
  const tz = text(inquiry.call_queue?.timezone) || zoneForRegionKnown(inquiry.city || inquiry.country) || zoneForPhone(phone) || '';
  const waitUntil = new Date(now.getTime() + SEVEN_DAYS_MS);

  if (effective === 'dial_failed') {
    await EnterpriseInquiry.updateOne(
      { _id: inquiry._id },
      { $set: { 'call_queue.status': 'held', 'call_queue.hold_reason': text(note).slice(0, 240) || 'The call could not be connected.' } },
    );
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now } });
    await bumpSalesPipelineVersion();
    return { ok: true, applied: 'dial_failed' };
  }

  if (effective === 'do_not_call') {
    const match = [];
    if (address) match.push({ email: new RegExp(`^\\s*${address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') });
    if (phone) match.push({ phone });
    await EnterpriseInquiry.updateMany(
      match.length ? { $or: match } : { _id: inquiry._id },
      {
        $set: {
          voice_outcome: 'do_not_call',
          voice_outcome_note: text(note).slice(0, 240),
          voice_outcome_at: now,
          'voice_pipeline.do_not_call': true,
          close_outcome: 'lost',
          closed_at: now,
          status: 'resolved',
          'call_queue.status': 'cancelled',
          'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
        },
      },
    );
    // Do-not-call stops calls and role-campaign emails only. Other emails follow their own rules.
    await stopRoleEmails(address, 'voice_do_not_call');
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now, voice_outcome: 'do_not_call' } });
    await bumpSalesPipelineVersion();
    clearCaches();
    return { ok: true, applied: 'do_not_call' };
  }

  if (['interested', 'plan_recommended', 'meeting_booked'].includes(effective) || pipeline?.demo_requested) {
    await EnterpriseInquiry.updateOne(
      { _id: inquiry._id },
      {
        $set: {
          pipeline_stage: 'ready',
          voice_outcome: effective,
          voice_outcome_plan: text(plan).slice(0, 80),
          voice_outcome_note: text(note).slice(0, 240),
          voice_outcome_at: now,
          'call_queue.status': 'done',
          'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
        },
      },
    );
    await pauseRoleEmails(address, 'voice_qualified', waitUntil);
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now } });
    await bumpSalesPipelineVersion();
    return { ok: true, applied: 'ready' };
  }

  if (effective === 'callback') {
    const parsedCb = callbackAt ? new Date(callbackAt) : null;
    const validCb = parsedCb && !Number.isNaN(parsedCb.getTime()) && parsedCb.getTime() > now.getTime();
    await EnterpriseInquiry.updateOne(
      { _id: inquiry._id },
      {
        $set: {
          pipeline_stage: 'calling',
          voice_outcome: 'callback',
          voice_outcome_note: text(note).slice(0, 240),
          voice_outcome_at: now,
          'call_queue.status': validCb ? 'snoozed' : 'needs_review',
          'call_queue.snooze_until': validCb ? parsedCb : null,
          'call_queue.scheduled_at': validCb && tz ? nextWeekdayWindow(parsedCb, tz) : null,
          'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
        },
      },
    );
    await pauseRoleEmails(address, 'voice_callback', waitUntil);
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now } });
    await bumpSalesPipelineVersion();
    return { ok: true, applied: 'callback' };
  }

  if (effective === 'no_answer') {
    const attempts = Number(inquiry.call_queue?.call_attempts || 0) + 1;
    if (attempts < MAX_CALL_ATTEMPTS) {
      const nextWin = tz ? nextWeekdayWindow(new Date(now.getTime() + RETRY_MIN_GAP_MS), tz) : null;
      await EnterpriseInquiry.updateOne(
        { _id: inquiry._id },
        {
          $set: {
            pipeline_stage: 'new',
            voice_outcome: 'no_answer',
            voice_outcome_at: now,
            'call_queue.status': nextWin ? 'retry' : 'needs_review',
            'call_queue.scheduled_at': nextWin,
            'call_queue.call_attempts': attempts,
            'call_queue.hold_reason': nextWin ? '' : 'Region is unknown, so the retry is waiting for an admin.',
            'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
          },
        },
      );
      if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now, voice_outcome: 'no_answer' } });
      await bumpSalesPipelineVersion();
      return { ok: true, applied: 'retry' };
    }
    await EnterpriseInquiry.updateOne(
      { _id: inquiry._id },
      {
        $set: {
          pipeline_stage: 'new',
          voice_outcome: 'no_answer',
          voice_outcome_at: now,
          'call_queue.status': 'done',
          'call_queue.call_attempts': attempts,
          'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
        },
      },
    );
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now, voice_outcome: 'no_answer' } });
    await bumpSalesPipelineVersion();
    return { ok: true, applied: 'no_answer_done' };
  }

  if (effective === 'declined') {
    await EnterpriseInquiry.updateOne(
      { _id: inquiry._id },
      {
        $set: {
          voice_outcome: 'declined',
          voice_outcome_note: text(note).slice(0, 240),
          voice_outcome_at: now,
          close_outcome: 'lost',
          close_note: text(note).slice(0, 240) || 'Declined',
          closed_at: now,
          status: 'resolved',
          'call_queue.status': 'done',
          'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
        },
      },
    );
    await stopRoleEmails(address, 'voice_declined');
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now } });
    await bumpSalesPipelineVersion();
    return { ok: true, applied: 'declined' };
  }

  if (effective === 'needs_review' || effective === 'unclear') {
    await EnterpriseInquiry.updateOne(
      { _id: inquiry._id },
      {
        $set: {
          pipeline_stage: 'calling',
          voice_outcome: inquiry.voice_outcome || '',
          'call_queue.status': 'needs_review',
          'call_queue.last_call_id': callId || inquiry.call_queue?.last_call_id || null,
        },
      },
    );
    await pauseRoleEmails(address, 'voice_review', waitUntil);
    if (callId) await ProfessionalCall.updateOne({ _id: callId }, { $set: { result_synced_at: now } });
    await bumpSalesPipelineVersion();
    return { ok: true, applied: 'needs_review' };
  }

  return { ok: false };
}
