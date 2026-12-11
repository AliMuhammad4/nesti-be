import os from 'os';
import mongoose from 'mongoose';
import LeadMatch from '../models/LeadMatch.js';
import LeadProfile from '../models/LeadProfile.js';
import ChatConversation from '../models/ChatConversation.js';
import NurtureLog from '../models/NurtureLog.js';
import ProfessionalProfile from '../models/ProfessionalProfile.js';
import User from '../models/User.js';
import { PROFESSIONAL_TYPE, PROFESSIONAL_TYPE_VALUES } from '../constants/roles.js';
import { queueDirectEmail } from '../services/email/emailDeliveryService.js';
import { inNurtureSendTurn, sendWithNurtureLog } from '../services/nurture/nurtureSendLog.js';
import logger from '../utils/logger.js';
import {
  FEATURES,
  SUBSCRIPTION_PLAN,
  getEffectivePlan,
  hasFeature,
} from '../services/billing/entitlements.js';
import { getOrCreateSubscriptionForUser } from '../services/billing/subscriptionService.js';
import { assertWithinPlanQuota, PlanQuotaError } from '../services/billing/planQuota.js';
import { withNestiNurtureCalendlyTracking } from '../services/nurture/nurtureCalendlyTracking.js';
import { loadPropertyMatchesForNurtureEmail } from '../services/nurture/nurturePropertyMatchesContext.js';
import { buildLeadContext, generateDraft, nurtureEmailStyle } from '../services/nurture/nurtureEmailOpenAi.js';
import {
  composeNurtureEmailHtml,
  prepareNurturePlainBodyForEmail,
} from '../services/nurture/nurtureEmailTemplate.js';
import { isNurtureSuppressed, leadOptedOutOfNurture, nurtureUnsubscribeUrl, withNurtureUnsubscribeFooter } from '../services/nurture/nurtureUnsubscribe.js';
import { loadAppliedAssistantSetting } from '../services/professionalAssistant/assistantStore.js';
import NurtureJobControl from '../models/NurtureJobControl.js';
import { fail, ok } from '../services/admin/adminCommon.js';
export function assistantAllowsAutomatedFollowup(setting) {
  if (!setting?.applied) return true;
  const actions = Array.isArray(setting.next_actions) ? setting.next_actions : [];
  return actions.includes('follow_up');
}

const AUTOMATION_TYPE = 'fifteen_day_followup';
const NURTURE_CONTROL_KEY = 'fifteen_day';
const TERMINAL_STATUSES = new Set(['converted', 'closed_lost']);
const STOP_STATUSES = [...TERMINAL_STATUSES, 'consult_booked', 'showing_booked'];
const OWNER_BLOCKING_SKIPS = new Set(['invalid_user', 'feature_unavailable', 'follow_up_off', 'quota_reached']);
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

function asInt(value, fallback, { min = 1, max = 1000 } = {}) {
  const n = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function startOfUtcDay(date = new Date()) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function dateKey(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function maxDate(...values) {
  return values
    .filter(Boolean)
    .map((value) => new Date(value))
    .filter((value) => !Number.isNaN(value.getTime()))
    .sort((a, b) => b.getTime() - a.getTime())[0] || null;
}

function recipientEmail(profile, leadMatch) {
  const identity = profile?.identity || {};
  const contact = leadMatch?.compatibility_factors?.contact || {};
  return String(identity.email || identity.canonical_email || contact.email || '').trim();
}

function recipientName(profile, leadMatch) {
  const identity = profile?.identity || {};
  const contact = leadMatch?.compatibility_factors?.contact || {};
  return String(identity.full_name || contact.name || '').trim();
}

function professionalName(user, professionalProfile) {
  return (
    String(professionalProfile?.full_name || '').trim() ||
    [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() ||
    'Your Nesti professional'
  );
}

function normalizeProfessionalType(raw) {
  const role = String(raw || '').trim().toLowerCase();
  if (role === PROFESSIONAL_TYPE.LAWYER) return PROFESSIONAL_TYPE.LAWYER;
  if (role === PROFESSIONAL_TYPE.MORTGAGE_BROKER) return PROFESSIONAL_TYPE.MORTGAGE_BROKER;
  if (role === PROFESSIONAL_TYPE.AGENT) return PROFESSIONAL_TYPE.AGENT;
  return PROFESSIONAL_TYPE.AGENT;
}

function roleSpecificNurtureGoal(profType) {
  if (profType === PROFESSIONAL_TYPE.LAWYER) {
    return 'Follow up on their transaction progress, invite them to schedule a legal consultation, and include a concise meeting-preparation checklist with documents to bring and closing-related questions.';
  }
  if (profType === PROFESSIONAL_TYPE.MORTGAGE_BROKER) {
    return 'Follow up on their financing timeline, invite them to schedule a mortgage review, and include a concise meeting-preparation checklist with income, tax, and banking documents to bring.';
  }
  return 'Send a professional follow-up to re-engage this client, invite them to schedule next steps, and include a concise meeting-preparation checklist with documents and priorities to bring to the meeting.';
}

function roleSpecificNurtureTone(profType) {
  if (profType === PROFESSIONAL_TYPE.LAWYER) return 'formal, reassuring, attorney-office professional';
  if (profType === PROFESSIONAL_TYPE.MORTGAGE_BROKER) return 'clear, confident, financing-focused professional';
  return 'executive, warm, concise, brokerage-grade professional';
}

function buildSimpleFollowupEmail({ user, professionalProfile, profile, leadMatch }) {
  const name = recipientName(profile, leadMatch) || '';
  const senderName = professionalName(user, professionalProfile);
  const calendlyUrl = String(professionalProfile?.calendly_link || '').trim();
  const subject = `Checking in from ${senderName}`;
  const textParts = [
    name ? `Hi ${name},` : 'Hello,',
    `I wanted to quickly follow up and see if you had any questions or updates since we last connected.`,
    `If you are still exploring options, reply to this email and I will be happy to help with the next step.`,
  ];
  if (calendlyUrl) {
    textParts.push(`You can also book a time that works for you here: ${calendlyUrl}`);
  }
  textParts.push(`Best regards,\n${senderName}`);
  const message = textParts.join('\n\n');
  const htmlMessage = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#1f2937">
      <p>${name ? `Hi ${escapeHtml(name)},` : 'Hello,'}</p>
      <p>I wanted to quickly follow up and see if you had any questions or updates since we last connected.</p>
      <p>If you are still exploring options, reply to this email and I will be happy to help with the next step.</p>
      ${
        calendlyUrl
          ? `<p><a href="${escapeHtml(calendlyUrl)}" style="display:inline-block;background:#34C759;color:#fff;text-decoration:none;padding:10px 14px;border-radius:8px;font-weight:600">Book a time</a></p>`
          : ''
      }
      <p>Best regards,<br/>${escapeHtml(senderName)}</p>
    </div>
  `;

  return { subject, message, htmlMessage };
}

async function buildFollowupEmail({ user, professionalProfile, profile, leadMatch, conversation }) {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return buildSimpleFollowupEmail({ user, professionalProfile, profile, leadMatch });
    }

    const profType = normalizeProfessionalType(
      leadMatch?.compatibility_factors?.professional_type || user?.role,
    );
    const includePropertyCards = profType === PROFESSIONAL_TYPE.AGENT;
    const signature = {
      display_name: professionalName(user, professionalProfile),
      email: user?.email ? String(user.email).trim() : null,
      phone: professionalProfile?.phone ? String(professionalProfile.phone).trim() : null,
    };
    const calendlyRaw = String(professionalProfile?.calendly_link || '').trim();
    const calendlyUrl = withNestiNurtureCalendlyTracking(calendlyRaw, {
      conversationId: leadMatch?.conversation_id || null,
      ownerUserId: user?._id || null,
    });
    const propertyMatches = includePropertyCards
      ? await loadPropertyMatchesForNurtureEmail({
          userId: user?._id,
          conversationId: leadMatch?.conversation_id,
          leadProfessionalType: profType,
          professionalProfile,
          leadProfile: profile || null,
          leadMatch: leadMatch || null,
          enableProfileFallback: true,
        })
      : { listings: [], context: null, note: null };
    const leadContext = buildLeadContext(leadMatch, profile, conversation, {
      property_matches: propertyMatches,
      viewer_professional_role: user?.role || null,
      email_style: await nurtureEmailStyle(user?._id, { conversationId: leadMatch?.conversation_id || null }),
    });
    const draft = await generateDraft(leadContext, {
      goal: roleSpecificNurtureGoal(profType),
      tone: roleSpecificNurtureTone(profType),
    });
    const plainMessage = prepareNurturePlainBodyForEmail({
      bodyPlain: draft.body_text,
      listings: propertyMatches.listings || [],
      includePropertyCards,
      propertyMatchesContext: propertyMatches.context || null,
    });
    const htmlMessage = composeNurtureEmailHtml({
      bodyPlain: draft.body_text,
      listings: propertyMatches.listings || [],
      includePropertyCards,
      agentName: signature.display_name || 'Your Nesti professional',
      propertyMatchesContext: propertyMatches.context || null,
      propertyMatchesNote: propertyMatches.note || null,
      schedulingUrl: calendlyUrl || null,
      signature,
      listingTableColumns: 'score_notes',
    });
    const subject = String(draft.subject || '').trim();
    if (!subject || !plainMessage || !htmlMessage) {
      return buildSimpleFollowupEmail({ user, professionalProfile, profile, leadMatch });
    }
    return { subject, message: plainMessage, htmlMessage };
  } catch (err) {
    logger.warn('automated nurture draft/template fallback to simple email', {
      lead_match_id: String(leadMatch?._id || ''),
      error: err?.message,
    });
    return buildSimpleFollowupEmail({ user, professionalProfile, profile, leadMatch });
  }
}

function subscriptionAllowsAutomatedFollowups(subscription) {
  if (!hasFeature(subscription, FEATURES.LEADS_FOLLOWUP_AUTOMATED)) {
    return false;
  }
  return getEffectivePlan(subscription) === SUBSCRIPTION_PLAN.ENTERPRISE;
}

async function latestNurtureLogForLead(leadMatch) {
  return NurtureLog.findOne({
    lead_match_id: leadMatch._id,
    status: { $in: ['sent', 'queued'] },
  })
    .sort({ createdAt: -1 })
    .select('sent_at createdAt automation_type status')
    .lean();
}

async function latestLogsByLead(ids) {
  if (!ids.length) return new Map();
  const logs = await NurtureLog.find({
    lead_match_id: { $in: ids },
    status: { $in: ['sent', 'queued'] },
  }).select('lead_match_id sent_at createdAt status').sort({ createdAt: -1 }).lean();
  const byLead = new Map();
  for (const log of logs || []) {
    const id = String(log.lead_match_id);
    if (!byLead.has(id)) byLead.set(id, log);
  }
  return byLead;
}

async function sendFollowupForLead(leadMatch, now, followupDays, knownLog) {
  const latestLog = knownLog !== undefined ? knownLog : await latestNurtureLogForLead(leadMatch);
  const lastTouch = maxDate(latestLog?.sent_at, latestLog?.createdAt, leadMatch.last_contact_at, leadMatch.createdAt);
  if (!lastTouch || now.getTime() - lastTouch.getTime() < followupDays * MS_PER_DAY) {
    return { sent: false, skipped: 'not_due' };
  }
  const [user, profile, professionalProfile, conversation] = await Promise.all([
    User.findById(leadMatch.user_id).select('_id first_name last_name email role is_verified createdAt').lean(),
    leadMatch.lead_profile_id ? LeadProfile.findById(leadMatch.lead_profile_id).lean() : null,
    ProfessionalProfile.findOne({ user_id: leadMatch.user_id }).lean(),
    leadMatch.conversation_id ? ChatConversation.findById(leadMatch.conversation_id).lean() : null,
  ]);

  if (!user || !user.is_verified || !PROFESSIONAL_TYPE_VALUES.includes(user.role)) {
    return { sent: false, skipped: 'invalid_user' };
  }
  const subscription = await getOrCreateSubscriptionForUser(user);
  if (!subscriptionAllowsAutomatedFollowups(subscription)) {
    return { sent: false, skipped: 'feature_unavailable' };
  }
  if (leadOptedOutOfNurture(leadMatch)) {
    return { sent: false, skipped: 'unsubscribed' };
  }
  const assistantSetting = await loadAppliedAssistantSetting(user._id).catch(() => null);
  if (!assistantAllowsAutomatedFollowup(assistantSetting)) {
    return { sent: false, skipped: 'follow_up_off' };
  }

  try {
    await assertWithinPlanQuota({
      userId: user._id,
      subscription,
      limitKey: 'followup_actions',
    });
  } catch (err) {
    if (err instanceof PlanQuotaError) {
      const { notifyPlanLimitReachedIfNeeded } = await import('../services/billing/planLimitNotifications.js');
      await notifyPlanLimitReachedIfNeeded(user._id, err);
      return { sent: false, skipped: 'quota_reached' };
    }
    throw err;
  }

  const recipient = recipientEmail(profile, leadMatch);
  if (!recipient) {
    return { sent: false, skipped: 'missing_email' };
  }

  const previewKey = `${AUTOMATION_TYPE}:${String(leadMatch._id)}:${dateKey(lastTouch)}`;
  const previewLogs = await NurtureLog.find({
    idempotency_key: previewKey,
    $or: [
      { status: { $in: ['sent', 'queued'] } },
      { status: 'failed', createdAt: { $gte: startOfUtcDay(now) } },
    ],
  }).select('status').lean();
  if (previewLogs.some((log) => log.status !== 'failed')) return { sent: false, skipped: 'already_sent' };
  if (previewLogs.length) return { sent: false, skipped: 'failed_today' };

  const built = await buildFollowupEmail({
    user,
    professionalProfile,
    profile,
    leadMatch,
    conversation,
  });
  const result = await inNurtureSendTurn(user._id, async () => {
    const freshLead = await LeadMatch.findById(leadMatch._id).select('nurture_opted_out last_contact_at lead_profile_id createdAt').lean();
    if (!freshLead || leadOptedOutOfNurture(freshLead) || await isNurtureSuppressed({
      userId: user._id,
      leadMatchId: leadMatch._id,
      leadProfileId: freshLead?.lead_profile_id || leadMatch.lead_profile_id,
      email: recipient,
    })) {
      return { skipped: 'unsubscribed' };
    }
    const freshLog = await latestNurtureLogForLead(freshLead);
    const freshTouch = maxDate(freshLog?.sent_at, freshLog?.createdAt, freshLead.last_contact_at, freshLead.createdAt);
    if (!freshTouch || now.getTime() - freshTouch.getTime() < followupDays * MS_PER_DAY) {
      return { skipped: 'not_due' };
    }
    const idempotencyKey = `${AUTOMATION_TYPE}:${String(leadMatch._id)}:${dateKey(freshTouch)}`;
    const priorLogs = await NurtureLog.find({
      idempotency_key: idempotencyKey,
      $or: [
        { status: { $in: ['sent', 'queued'] } },
        { status: 'failed', createdAt: { $gte: startOfUtcDay(now) } },
      ],
    }).select('status').lean();
    if (priorLogs.some((log) => log.status !== 'failed')) return { skipped: 'already_sent' };
    if (priorLogs.length) return { skipped: 'failed_today' };
    const unsubscribeUrl = nurtureUnsubscribeUrl(leadMatch._id);
    if (!unsubscribeUrl) return { skipped: 'unsubscribe_unconfigured' };
    const email = { ...built, ...withNurtureUnsubscribeFooter(built, leadMatch._id, unsubscribeUrl) };
    try {
      await assertWithinPlanQuota({
        userId: user._id,
        subscription,
        limitKey: 'followup_actions',
      });
    } catch (err) {
      if (err instanceof PlanQuotaError) {
        const { notifyPlanLimitReachedIfNeeded } = await import('../services/billing/planLimitNotifications.js');
        await notifyPlanLimitReachedIfNeeded(user._id, err);
        return { skipped: 'quota_reached' };
      }
      throw err;
    }
    const queued = await sendWithNurtureLog({
      NurtureLog,
      key: idempotencyKey,
      payload: {
        user_id: user._id,
        lead_match_id: leadMatch._id,
        lead_profile_id: freshLead.lead_profile_id || leadMatch.lead_profile_id || null,
        conversation_id: leadMatch.conversation_id || null,
        to_email: recipient,
        subject: email.subject,
        body: email.message,
        automation_type: AUTOMATION_TYPE,
        followup_due_for: freshTouch,
        kpi_grade: String(leadMatch.lead_type || '').split('_')[0] || '',
      },
      queue: () => queueDirectEmail({
        email: recipient,
        subject: email.subject,
        message: email.message,
        htmlMessage: email.htmlMessage,
        idempotencyKey,
        source: AUTOMATION_TYPE,
        ...(user?.email ? { replyTo: String(user.email).trim() } : {}),
      }),
    });
    return queued;
  }, { priority: 'bulk' });

  if (result?.skipped) {
    return { sent: false, skipped: result.skipped };
  }
  if (!result.success) {
    return { sent: false, skipped: 'send_failed' };
  }

  return { sent: true, queued: !result.alreadySent };
}

export async function runFifteenDayNurtureFollowups(options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const followupDays = asInt(process.env.NURTURE_FOLLOWUP_DAYS, 15, { min: 1, max: 365 });
  const batchLimit = asInt(process.env.NURTURE_FOLLOWUP_BATCH_LIMIT, 50, { min: 1, max: 500 });
  const dueBefore = new Date(now.getTime() - followupDays * MS_PER_DAY);

  const query = {
    match_status: { $nin: STOP_STATUSES },
    nurture_opted_out: { $ne: true },
    $or: [
      { last_contact_at: { $lte: dueBefore } },
      { last_contact_at: { $exists: false }, createdAt: { $lte: dueBefore } },
      { last_contact_at: null, createdAt: { $lte: dueBefore } },
    ],
  };
  const maxScan = Math.min(batchLimit * 20, 5000);
  const seen = [];
  const blockedOwners = new Set();
  const stats = { checked: 0, sent: 0, skipped: {}, failed: 0 };
  const skip = (key) => {
    stats.skipped[key] = (stats.skipped[key] || 0) + 1;
  };
  while (stats.sent < batchLimit && seen.length < maxScan) {
    const candidates = await LeadMatch.find({
      ...query,
      _id: { $nin: seen },
      ...(blockedOwners.size ? { user_id: { $nin: [...blockedOwners] } } : {}),
    })
      .sort({ last_contact_at: 1, createdAt: 1 })
      .limit(batchLimit)
      .lean();
    if (!candidates.length) break;
    const latestByLead = await latestLogsByLead(candidates.map((lead) => lead._id));
    for (const leadMatch of candidates) {
      seen.push(leadMatch._id);
      if (stats.sent >= batchLimit) break;
      const owner = String(leadMatch.user_id || '');
      if (blockedOwners.has(owner)) {
        skip('owner_unavailable');
        continue;
      }
      stats.checked += 1;
      try {
        const result = await sendFollowupForLead(
          leadMatch,
          now,
          followupDays,
          latestByLead.get(String(leadMatch._id)) || null,
        );
        if (result.sent) {
          stats.sent += 1;
        } else {
          skip(result.skipped || 'unknown');
          if (owner && OWNER_BLOCKING_SKIPS.has(result.skipped)) blockedOwners.add(owner);
        }
      } catch (err) {
        stats.failed += 1;
        logger.warn('automated nurture follow-up failed for lead', {
          lead_match_id: String(leadMatch?._id || ''),
          error: err?.message,
        });
      }
    }
  }

  logger.info('15-day nurture follow-up job completed', {
    ...stats,
    scanned_per_send: stats.sent ? Number((stats.checked / stats.sent).toFixed(2)) : stats.checked,
  });
  return stats;
}

export function nurtureFollowupLockedOff() {
  return process.env.ENABLE_NURTURE_FOLLOWUP_JOB === 'false';
}

export function nextNurtureRunAt(now = new Date()) {
  const next = new Date(now);
  next.setUTCHours(6, 15, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

function nextDailyDelayMs(now = new Date()) {
  return Math.max(60_000, nextNurtureRunAt(now).getTime() - now.getTime());
}

function skippedTotal(stats) {
  return Object.values(stats?.skipped || {}).reduce((sum, value) => sum + Number(value || 0), 0);
}

function presentNurtureControl(row, now = new Date()) {
  const lockedOff = nurtureFollowupLockedOff();
  const enabled = lockedOff ? false : row?.enabled !== false;
  const lastResult = row?.last_run_at ? {
    sent: Number(row.last_result?.sent || 0),
    failed: Number(row.last_result?.failed || 0),
    skipped: Number(row.last_result?.skipped || 0),
  } : null;
  return {
    enabled,
    locked_off: lockedOff,
    next_run_at: enabled ? nextNurtureRunAt(now).toISOString() : null,
    last_run_at: row?.last_run_at || null,
    last_result: lastResult,
  };
}

export async function nurtureCycleGate() {
  if (nurtureFollowupLockedOff()) return 'locked';
  const row = await NurtureJobControl.findOne({ key: NURTURE_CONTROL_KEY }).select('enabled').lean();
  if (row && row.enabled === false) return 'stopped';
  return 'ready';
}

async function recordNurtureFollowupRun(stats) {
  await NurtureJobControl.updateOne(
    { key: NURTURE_CONTROL_KEY },
    {
      $set: {
        last_run_at: new Date(),
        last_result: {
          sent: Number(stats?.sent || 0),
          failed: Number(stats?.failed || 0),
          skipped: skippedTotal(stats),
        },
      },
      $setOnInsert: { key: NURTURE_CONTROL_KEY, enabled: true },
    },
    { upsert: true },
  );
}

export async function readNurtureFollowupState() {
  const row = await NurtureJobControl.findOne({ key: NURTURE_CONTROL_KEY }).lean();
  return ok(presentNurtureControl(row));
}

export async function saveNurtureFollowupEnabled(enabled) {
  if (nurtureFollowupLockedOff()) {
    return fail(409, '15-day nurture is turned off on the server.');
  }
  await NurtureJobControl.findOneAndUpdate(
    { key: NURTURE_CONTROL_KEY },
    { $set: { enabled: Boolean(enabled) }, $setOnInsert: { key: NURTURE_CONTROL_KEY } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  return readNurtureFollowupState();
}

function scheduleSafeTimeout(callback, delayMs) {
  return setTimeout(callback, Math.min(Math.max(Number(delayMs) || 0, 1), MAX_SAFE_TIMEOUT_MS));
}

let scheduled = false;

async function claimDailyRun(now = new Date()) {
  try {
    await mongoose.connection.collection('job_locks').insertOne({
      _id: `${AUTOMATION_TYPE}:${dateKey(now)}`,
      host: os.hostname(),
      pid: process.pid,
      started_at: now,
    });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

async function runScheduledNurtureCycle() {
  try {
    const gate = await nurtureCycleGate();
    if (gate === 'stopped') {
      logger.info('15-day nurture follow-up skipped, it is stopped');
      return;
    }
    if (gate !== 'ready') return;
    if (!(await claimDailyRun())) {
      logger.info('15-day nurture follow-up skipped, it already ran today on this or another server');
      return;
    }
    logger.info('15-day nurture follow-up job started', { host: os.hostname(), pid: process.pid });
    const stats = await runFifteenDayNurtureFollowups();
    await recordNurtureFollowupRun(stats);
  } catch (err) {
    logger.warn('scheduled nurture follow-up failed', { error: err?.message });
  }
}

export function scheduleNurtureFollowupJob() {
  if (scheduled) return;
  if (nurtureFollowupLockedOff()) return;
  scheduled = true;

  const run = () => {
    void runScheduledNurtureCycle();
  };

  const scheduleNextRun = () => {
    scheduleSafeTimeout(async () => {
      await runScheduledNurtureCycle();
      scheduleNextRun();
    }, nextDailyDelayMs());
  };

  const initialDelay = asInt(process.env.NURTURE_FOLLOWUP_INITIAL_DELAY_MS, 120_000, {
    min: 10_000,
    max: MAX_SAFE_TIMEOUT_MS,
  });
  scheduleSafeTimeout(run, initialDelay);
  scheduleNextRun();
}
