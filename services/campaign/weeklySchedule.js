import mongoose from 'mongoose';
import logger from '../../utils/logger.js';
import CampaignWeeklySchedule from '../../models/CampaignWeeklySchedule.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import ProspectContact from '../../models/ProspectContact.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import User from '../../models/User.js';
import ClientProfile from '../../models/ClientProfile.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { enqueueEmail, holdQueuedCampaignEmail } from '../email/emailDeliveryService.js';
import { campaignHoldReason } from './campaignSendStatus.js';
import { absoluteAppUrl } from '../email/publicAppOrigin.js';
import { consentIsCurrent, ctaButton, postalFooter, unsubscribeUrlFor } from './campaignCore.js';
import { clickUrl } from './campaignCore.js';
import { lifecycleCustomPath, lifecycleTemplateFor, renderLifecycleBrandedEmail } from './lifecycleTemplates.js';
import { activeUserFilter } from './renewal/renewalAccountGuard.js';
import { greetingName } from './contactName.js';
import { sendBlockReason } from './campaignEligibility.js';
import { isSuppressed, recordCampaignEvent } from './campaignLedger.js';
import { preferenceAllows } from './emailPreferences.js';
import { WEEKLY_SLOTS, weeklyPersonaContent, founderContent } from './weeklyContent.js';
import { launchCampaign } from '../../controllers/adminCampaign/lifecycleController.js';
import { lifecycleSendAllowed, loadLifecycleConfig } from './lifecycleAdmin/lifecycleControl.js';
import { resolveCampaign } from './campaignCatalog.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SLOT_WINDOW_MS = 6 * HOUR;
const BATCH = 200;
const CURSOR_PREFIX = 'weekly-slot:';
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export const WEEKLY_TIMEZONES = ['America/Toronto', 'America/Vancouver', 'America/Edmonton', 'America/Winnipeg', 'America/Regina', 'America/Halifax', 'America/St_Johns', 'UTC'];

function escapeText(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function zonedParts(date, timeZone) {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: validZone(timeZone) ? timeZone : 'America/Toronto',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const pick = (type) => formatted.find((part) => part.type === type)?.value || '';
  return {
    weekday: WEEKDAYS[pick('weekday')] ?? 0,
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    hour: Number(pick('hour')) % 24,
    minute: Number(pick('minute')),
  };
}

function normalizeSlot(saved, fallback) {
  const row = saved && typeof saved === 'object' ? saved : {};
  const weekday = Number(row.weekday);
  const hour = Number(row.hour);
  const minute = Number(row.minute);
  return {
    id: fallback.id,
    label: String(row.label || fallback.label).slice(0, 60),
    weekday: Number.isInteger(weekday) && weekday >= 0 && weekday <= 6 ? weekday : fallback.weekday,
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : fallback.hour,
    minute: Number.isInteger(minute) && minute >= 0 && minute <= 59 ? minute : fallback.minute,
    timezone: typeof row.timezone === 'string' && validZone(row.timezone) ? row.timezone : fallback.timezone,
    enabled: typeof row.enabled === 'boolean' ? row.enabled : fallback.enabled,
  };
}

export async function loadWeeklySchedule() {
  const saved = CampaignWeeklySchedule.db?.readyState === 1
    ? await CampaignWeeklySchedule.findOne({ key: 'weekly' }).lean().catch(() => null)
    : null;
  const slots = WEEKLY_SLOTS.map((fallback) => normalizeSlot((saved?.slots || []).find((row) => row.id === fallback.id), fallback));
  const founderWeek = Number(saved?.founder?.week_of_month);
  const founderSlot = String(saved?.founder?.slot || 'monday');
  return {
    enabled: saved?.enabled !== false,
    slots,
    founder: {
      enabled: saved?.founder?.enabled !== false,
      week_of_month: Number.isInteger(founderWeek) && founderWeek >= 1 && founderWeek <= 5 ? founderWeek : 1,
      slot: slots.some((slot) => slot.id === founderSlot) ? founderSlot : 'monday',
    },
    calendar_start: saved?.calendar_start || null,
    updated_at: saved?.updatedAt || null,
  };
}

export function sanitizeWeeklySchedule(input = {}, current) {
  const errors = [];
  const next = { enabled: current.enabled, slots: current.slots, founder: { ...current.founder } };
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
  if (Array.isArray(input.slots)) {
    next.slots = current.slots.map((slot) => {
      const patch = input.slots.find((row) => row && row.id === slot.id);
      if (!patch) return slot;
      const merged = { ...slot };
      if (patch.weekday !== undefined) {
        const weekday = Number(patch.weekday);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) errors.push(`${slot.label}: choose a day of the week.`);
        else merged.weekday = weekday;
      }
      if (patch.hour !== undefined) {
        const hour = Number(patch.hour);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) errors.push(`${slot.label}: choose an hour from 0 to 23.`);
        else merged.hour = hour;
      }
      if (patch.minute !== undefined) {
        const minute = Number(patch.minute);
        if (!Number.isInteger(minute) || minute < 0 || minute > 59) errors.push(`${slot.label}: choose minutes from 0 to 59.`);
        else merged.minute = minute;
      }
      if (patch.timezone !== undefined) {
        if (typeof patch.timezone !== 'string' || !validZone(patch.timezone)) errors.push(`${slot.label}: choose a valid time zone.`);
        else merged.timezone = patch.timezone;
      }
      if (typeof patch.enabled === 'boolean') merged.enabled = patch.enabled;
      if (typeof patch.label === 'string' && patch.label.trim()) merged.label = patch.label.trim().slice(0, 60);
      return merged;
    });
  }
  if (input.founder && typeof input.founder === 'object') {
    if (typeof input.founder.enabled === 'boolean') next.founder.enabled = input.founder.enabled;
    if (input.founder.week_of_month !== undefined) {
      const week = Number(input.founder.week_of_month);
      if (!Number.isInteger(week) || week < 1 || week > 5) errors.push('Founder email: choose a week from 1 to 5.');
      else next.founder.week_of_month = week;
    }
    if (input.founder.slot !== undefined) {
      if (!next.slots.some((slot) => slot.id === input.founder.slot)) errors.push('Founder email: choose one of the weekly slots.');
      else next.founder.slot = input.founder.slot;
    }
  }
  return { next, errors };
}

export async function saveWeeklySchedule(next, updatedBy = '') {
  await CampaignWeeklySchedule.findOneAndUpdate(
    { key: 'weekly' },
    { $set: { enabled: next.enabled, slots: next.slots, founder: next.founder, updated_by: String(updatedBy || '') }, $setOnInsert: { calendar_start: new Date() } },
    { upsert: true },
  );
  return loadWeeklySchedule();
}

export function calendarWeekIndex(schedule, now, timeZone) {
  const start = schedule.calendar_start ? new Date(schedule.calendar_start) : null;
  if (!start) return 0;
  const a = zonedParts(start, timeZone);
  const b = zonedParts(now, timeZone);
  const startDay = Date.UTC(a.year, a.month - 1, a.day) - a.weekday * DAY;
  const nowDay = Date.UTC(b.year, b.month - 1, b.day) - b.weekday * DAY;
  return Math.max(0, Math.round((nowDay - startDay) / (7 * DAY)));
}

export function slotDue(slot, now) {
  if (!slot.enabled) return null;
  const parts = zonedParts(now, slot.timezone);
  if (parts.weekday !== slot.weekday) return null;
  const minutesNow = parts.hour * 60 + parts.minute;
  const minutesSlot = slot.hour * 60 + slot.minute;
  if (minutesNow < minutesSlot || minutesNow - minutesSlot > SLOT_WINDOW_MS / 60000) return null;
  const date = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  return { date, weekOfMonth: Math.ceil(parts.day / 7), monthLabel: new Date(Date.UTC(parts.year, parts.month - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }) };
}

async function personaOf(role, userId) {
  if (role === 'mortgage_broker') return 'mortgage_broker';
  if (role === 'lawyer') return 'lawyer';
  if (role !== 'client') return 'realtor';
  if (!userId) return 'buyer';
  const profile = await ClientProfile.findOne({ user_id: userId }).select('home_goal home_goals purchase_purpose motivation_reason').lean();
  const text = [profile?.home_goal, ...(profile?.home_goals || []), profile?.purchase_purpose, profile?.motivation_reason]
    .map((value) => String(value || '').toLowerCase())
    .join(' ');
  if (/invest|rental|commercial/.test(text)) return 'investor';
  if (/sell|sale|valuation/.test(text)) return 'seller';
  return 'buyer';
}

function liveUrl(path) {
  return absoluteAppUrl(path) || `https://www.nesti.ca${path}`;
}

function targetPath(target, role, persona) {
  const client = role === 'client';
  if (target === 'ravi') return '/meet-ravi';
  if (target === 'nestplan' || (persona === 'investor' && target === 'matches')) return client ? '/client-dashboard/progress' : '/investors';
  if (target === 'matches') return client ? '/client-dashboard/properties' : '/leads';
  if (target === 'plans') return '/pricing';
  return client ? '/client-dashboard' : '/dashboard';
}

function preferencesUrlFor(email) {
  const token = unsubscribeUrlFor(email).split('token=')[1] || '';
  return liveUrl(`/email-preferences?token=${token}`);
}

function weeklyFooter(email) {
  const unsub = unsubscribeUrlFor(email);
  return `${postalFooter({ unsubscribeUrl: unsub })}<p style="margin:8px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;"><a href="${preferencesUrlFor(email)}" style="color:#1F5A33;text-decoration:underline;">Manage preferences</a></p>`;
}

async function alreadySent(key) {
  if (await EmailDelivery.exists({ idempotency_key: key })) return true;
  return Boolean(await CampaignEvent.exists({ kind: 'queued', detail: key }));
}

async function sendWeeklyTo(person, context) {
  const email = String(person.email || '').trim().toLowerCase();
  if (!email) return false;
  const key = `weekly:${context.slot.id}:${context.date}:${email}`;
  if (await alreadySent(key)) return false;
  if (!(await lifecycleSendAllowed('weekly_marketing', { userId: person.user_id || null, email }))) return false;
  if (context.founder) {
    const monthKey = `weekly:founder:${context.date.slice(0, 7)}:${email}`;
    if (await alreadySent(monthKey)) return false;
  }
  if (await isSuppressed(email)) return false;
  if (!(await preferenceAllows(email, 'weekly'))) return false;
  let userId = person.user_id || null;
  const blocked = await sendBlockReason({ email, userId });
  if (blocked === 'paid' || blocked === 'signed_up') {
    const account = await User.findOne({ ...activeUserFilter(), email, role: { $ne: 'admin' } }).select('_id role first_name').lean();
    if (!account) return false;
    userId = account._id;
    person = { ...person, role: account.role, first_name: account.first_name || person.first_name };
    if (blocked === 'paid' && !context.founder && context.slot.id === 'friday') return false;
  } else if (blocked) return false;
  const holdReason = await campaignHoldReason(email, context.now, { roleOverlap: true, onboardingOverlap: true, userId });
  const persona = await personaOf(person.role, userId);
  const copy = context.founder
    ? founderContent(persona, context.monthLabel)
    : weeklyPersonaContent(context.weekIndex, context.slot.id, persona);
  const stepId = copy.step_id || (context.founder ? 'monthly_founder' : 'w1_monday');
  if (!(await lifecycleSendAllowed('weekly_marketing', { userId, email, stepId }))) return false;
  const saved = await lifecycleTemplateFor('weekly_marketing', stepId);
  const defaultBody = context.founder
    ? [copy.intro, copy.middle, copy.closing].join('\n\n')
    : [copy.intro, copy.angle].join('\n\n');
  const template = saved?.customized
    ? saved
    : {
      ...(saved || {}),
      subject: copy.subject,
      preheader: saved?.preheader || copy.intro.slice(0, 140),
      body: defaultBody,
      cta: copy.cta,
      cta_path: targetPath(copy.target, person.role, persona),
    };
  const resolvedPath = lifecycleCustomPath('weekly_marketing', saved) || targetPath(copy.target, person.role, persona);
  const rendered = renderLifecycleBrandedEmail({
    groupKey: 'weekly_marketing',
    stepId,
    template,
    email,
    firstName: person.first_name,
    persona,
    ctaPath: resolvedPath,
    preview: false,
    appendPersonaFocus: !context.founder,
  });
  const result = await enqueueEmail({
    email,
    subject: rendered.subject,
    message: rendered.text,
    htmlMessage: rendered.html,
    idempotencyKey: key,
    source: 'campaign_journey',
  });
  if (!result?.queued || result?.duplicate) return false;
  if (holdReason) await holdQueuedCampaignEmail(key, holdReason);
  await recordCampaignEvent({ campaign_id: context.founder ? 'weekly_founder' : `weekly_${context.slot.id}`, step_id: stepId, email, kind: 'queued', detail: key }).catch(() => null);
  if (context.founder) {
    await recordCampaignEvent({ campaign_id: 'weekly_founder', step_id: context.date.slice(0, 7), email, kind: 'queued', detail: `weekly:founder:${context.date.slice(0, 7)}:${email}` }).catch(() => null);
  }
  return true;
}

async function audiencePage(cursor) {
  if (cursor.stage === 'prospects') {
    const rows = await ProspectContact.find({ consent_basis: { $in: ['express', 'implied', 'account'] }, ...(cursor.after ? { _id: { $gt: cursor.after } } : {}) }).sort({ _id: 1 }).limit(BATCH).lean();
    return { rows: rows.filter((row) => consentIsCurrent(row)).map((row) => ({ email: row.email, role: row.role, first_name: row.first_name, user_id: null })), last: rows.length ? rows[rows.length - 1]._id : null, done: rows.length < BATCH, stage: 'prospects', nextStage: 'subscribers' };
  }
  if (cursor.stage === 'subscribers') {
    const rows = await NewsletterSubscriber.find({ unsubscribed_at: null, consent: { $ne: false }, ...(cursor.after ? { _id: { $gt: cursor.after } } : {}) }).sort({ _id: 1 }).limit(BATCH).lean();
    const emails = rows.map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean);
    const accounts = emails.length ? await User.find({ email: { $in: emails }, role: { $ne: 'admin' } }).select('email role first_name').lean() : [];
    const accountByEmail = new Map(accounts.map((row) => [String(row.email || '').toLowerCase(), row]));
    return {
      rows: rows.map((row) => {
        const account = accountByEmail.get(String(row.email || '').trim().toLowerCase());
        return { email: row.email, role: account?.role || 'client', first_name: account?.first_name || '', user_id: null };
      }),
      last: rows.length ? rows[rows.length - 1]._id : null,
      done: rows.length < BATCH,
      stage: 'subscribers',
      nextStage: 'accounts',
    };
  }
  const rows = await User.find({ ...activeUserFilter(), role: { $ne: 'admin' }, email: { $ne: '' }, ...(cursor.after ? { _id: { $gt: cursor.after } } : {}) }).sort({ _id: 1 }).limit(BATCH).select('email role first_name').lean();
  return { rows: rows.map((row) => ({ email: row.email, role: row.role, first_name: row.first_name, user_id: row._id })), last: rows.length ? rows[rows.length - 1]._id : null, done: rows.length < BATCH, stage: 'accounts', nextStage: '' };
}

async function runSlot(slot, due, schedule, now) {
  const locks = mongoose.connection.collection('job_locks');
  const lockId = `${CURSOR_PREFIX}${slot.id}:${due.date}`;
  const state = await locks.findOne({ _id: lockId });
  if (state?.finished_at) return 0;
  const founder = schedule.founder.enabled && schedule.founder.slot === slot.id && due.weekOfMonth === schedule.founder.week_of_month;
  const context = {
    slot,
    now,
    date: due.date,
    monthLabel: due.monthLabel,
    founder,
    weekIndex: calendarWeekIndex(schedule, now, slot.timezone),
  };
  const cursor = { stage: state?.stage || 'prospects', after: state?.after || null };
  let sent = 0;
  const seen = new Set();
  for (let pages = 0; pages < 5; pages += 1) {
    const page = await audiencePage(cursor);
    for (const person of page.rows) {
      const email = String(person.email || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      try {
        if (await sendWeeklyTo(person, context)) sent += 1;
      } catch (error) {
        logger.warn('Weekly email skipped for one recipient', { slot: slot.id, message: error?.message });
      }
    }
    if (!page.done) {
      cursor.after = page.last;
    } else if (page.nextStage) {
      cursor.stage = page.nextStage;
      cursor.after = null;
    } else {
      await locks.updateOne({ _id: lockId }, { $set: { finished_at: new Date(), stage: 'done', after: null } }, { upsert: true });
      return sent;
    }
    await locks.updateOne({ _id: lockId }, { $set: { stage: cursor.stage, after: cursor.after, updated_at: new Date() } }, { upsert: true });
  }
  return sent;
}

async function withCalendarStart(schedule, now) {
  if (schedule.calendar_start || CampaignWeeklySchedule.db?.readyState !== 1) return schedule;
  const first = await CampaignEvent.findOne({ campaign_id: { $in: ['weekly_monday', 'weekly_wednesday', 'weekly_friday', 'weekly_founder'] }, kind: 'queued' })
    .sort({ createdAt: 1 })
    .select('createdAt')
    .lean();
  const start = first?.createdAt || now;
  await CampaignWeeklySchedule.updateOne({ key: 'weekly' }, { $setOnInsert: { calendar_start: start } }, { upsert: true });
  await CampaignWeeklySchedule.updateOne({ key: 'weekly', calendar_start: null }, { $set: { calendar_start: start } });
  return { ...schedule, calendar_start: start };
}

export async function runWeeklySchedule(now = new Date()) {
  let schedule = await loadWeeklySchedule();
  if (!schedule.enabled) return 0;
  if ((await loadLifecycleConfig('weekly_marketing')).status !== 'live') return 0;
  schedule = await withCalendarStart(schedule, now);
  let sent = 0;
  for (const slot of schedule.slots) {
    const due = slotDue(slot, now);
    if (!due) continue;
    sent += await runSlot(slot, due, schedule, now);
  }
  return sent;
}

function zonedMinutes(date, timeZone) {
  const parts = zonedParts(date, timeZone);
  return { weekday: parts.weekday, minutes: parts.hour * 60 + parts.minute };
}

export async function runScheduledCampaigns(now = new Date()) {
  if (CampaignRelease.db?.readyState !== 1) return 0;
  const baseQuery = {
    'schedule.enabled': true,
    schedule_done: { $ne: true },
    $or: [{ status: 'draft' }, { ended: true }],
  };
  let launched = 0;
  let lastId = null;
  while (true) {
    const rows = await CampaignRelease.find(lastId ? { ...baseQuery, _id: { $gt: lastId } } : baseQuery).sort({ _id: 1 }).limit(50);
    if (!rows.length) break;
    lastId = rows[rows.length - 1]._id;
  for (const release of rows) {
    const plan = release.schedule || {};
    let due = false;
    if (plan.mode === 'once') {
      due = Boolean(plan.send_at) && new Date(plan.send_at).getTime() <= now.getTime();
    } else if (plan.mode === 'weekly') {
      const zone = plan.timezone || 'America/Toronto';
      const local = zonedMinutes(now, zone);
      const slotMinutes = (Number(plan.hour) || 0) * 60 + (Number(plan.minute) || 0);
      const last = release.schedule_last_run_at ? new Date(release.schedule_last_run_at).getTime() : 0;
      const weekMinutes = 7 * 24 * 60;
      const nowWeekMinutes = local.weekday * 1440 + local.minutes;
      const slotWeekMinutes = Number(plan.weekday) * 1440 + slotMinutes;
      const elapsedMinutes = (nowWeekMinutes - slotWeekMinutes + weekMinutes) % weekMinutes;
      due = elapsedMinutes >= 0 && elapsedMinutes <= SLOT_WINDOW_MS / 60000 && now.getTime() - last > DAY;
    }
    if (!due) continue;
    const campaign = await resolveCampaign(release.key);
    if (!campaign) continue;
    let ok = false;
    try {
      const outcome = await launchCampaign(campaign);
      ok = Boolean(outcome.ok);
      if (ok) launched += 1;
      else logger.warn('Scheduled campaign launch did not complete', { key: release.key, message: outcome.message });
    } catch (error) {
      logger.warn('Scheduled campaign launch failed', { key: release.key, message: error?.message });
    }
    const patch = { schedule_last_run_at: now };
    if (plan.mode === 'once' && ok) patch.schedule_done = true;
    await CampaignRelease.updateOne({ key: release.key }, { $set: patch });
  }
  }
  return launched;
}
