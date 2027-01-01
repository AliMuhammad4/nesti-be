import EmailSuppression from '../../models/EmailSuppression.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import LeadProfile from '../../models/LeadProfile.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { stopJourneys } from './campaignJourney.js';

/** A bounce blocks email only. A spam complaint also stops waiting calls. */
export function complaintStopsCalls(reason) {
  return reason === 'complaint';
}

export async function isSuppressed(email) {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return false;
  if (EmailSuppression.db?.readyState !== 1) return false;
  return Boolean(await EmailSuppression.exists({ email: address }));
}

export async function suppressEmail(email, reason = 'unsubscribe', source = '') {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return null;
  const doc = await EmailSuppression.findOneAndUpdate(
    { email: address },
    { $setOnInsert: { email: address, reason, source } },
    { upsert: true, returnDocument: 'after' },
  );
  const emailMatch = new RegExp('^\\s*' + address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
  if (EnterpriseInquiry.db?.readyState === 1 && (reason === 'unsubscribe' || reason === 'complaint' || reason === 'do_not_call')) {
    await EnterpriseInquiry.updateMany(
      { email: emailMatch },
      { $set: { email_opted_out: true, email_opted_out_at: new Date(), 'call_queue.status': 'cancelled' } },
    ).catch(() => {});
  }
  if (reason === 'bounce' || reason === 'complaint') {
    await stopSuppressedContact(address, emailMatch, reason).catch(() => {});
  }
  return doc;
}


async function stopSuppressedContact(address, emailMatch, reason) {
  const EmailCampaignEnrollment = (await import('../../models/EmailCampaignEnrollment.js')).default;
  if (EmailCampaignEnrollment.db?.readyState === 1) {
    await EmailCampaignEnrollment.updateMany(
      { email: emailMatch, status: { $in: ['active', 'paused'] } },
      { $set: { status: 'stopped', stop_reason: reason === 'bounce' ? 'bounced' : 'complained', held: false } },
    );
  }
  if (EmailDelivery.db?.readyState === 1) {
    await EmailDelivery.updateMany(
      { recipient: emailMatch, status: 'queued' },
      { $set: { status: 'failed', last_error: reason === 'bounce' ? 'The email address bounced.' : 'The recipient reported spam.', lease_until: null } },
    );
  }
  // A bounce blocks email only. A spam complaint also stops waiting calls.
  if (complaintStopsCalls(reason) && EnterpriseInquiry.db?.readyState === 1) {
    await EnterpriseInquiry.updateMany(
      { email: emailMatch, 'call_queue.status': { $in: ['pending', 'approved', 'held', 'snoozed', 'retry', 'needs_review', 'calling'] } },
      { $set: { 'call_queue.status': 'cancelled' } },
    );
  }
}

export async function seedEmailSuppressions() {
  if (EmailSuppression.db?.readyState !== 1) return 0;
  const [inquiries, subscribers, profiles] = await Promise.all([
    EnterpriseInquiry.find({ email_opted_out: true, email: { $ne: '' } }).select('email').lean(),
    NewsletterSubscriber.find({ unsubscribed_at: { $ne: null } }).select('email').lean(),
    LeadProfile.find({ nurture_opted_out: true }).select('identity.email identity.canonical_email').lean(),
  ]);
  const rows = [
    ...inquiries.map((row) => [row.email, 'inquiry']),
    ...subscribers.map((row) => [row.email, 'newsletter']),
    ...profiles.map((row) => [row.identity?.canonical_email || row.identity?.email, 'nurture']),
  ];
  const seen = new Set();
  const ops = [];
  for (const [email, source] of rows) {
    const address = String(email || '').trim().toLowerCase();
    if (!address || seen.has(address)) continue;
    seen.add(address);
    ops.push({ updateOne: { filter: { email: address }, update: { $setOnInsert: { email: address, reason: 'unsubscribe', source } }, upsert: true } });
  }
  for (let index = 0; index < ops.length; index += 500) {
    await EmailSuppression.bulkWrite(ops.slice(index, index + 500), { ordered: false });
  }
  return ops.length;
}

export async function optOutMarketingEmail(email, source = 'campaign') {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return false;
  await suppressEmail(address, 'unsubscribe', source);
  await EnterpriseInquiry.updateMany({ email: address }, { $set: { email_opted_out: true } });
  await stopJourneys(address, { reason: 'opted_out' });
  return true;
}

export async function journeyCampaignOrigin(delivery) {
  if (delivery?.source !== 'campaign_journey') return null;
  const key = String(delivery.idempotency_key || '');
  if (!key || key.startsWith('renewal:')) return null;
  const fields = 'campaign_id step_id variant cycle';
  const email = String(delivery.recipient || '').trim().toLowerCase();
  let queued = await CampaignEvent.findOne({ kind: 'queued', detail: key }).sort({ createdAt: -1 }).select(fields).lean();
  if (!queued && email && (key.startsWith('inactive:') || key.startsWith('inactive-return:'))) {
    queued = await CampaignEvent.findOne({
      kind: 'queued',
      email,
      campaign_id: 'inactive',
      step_id: key.startsWith('inactive-return:') ? 'inactive_return' : 'inactive',
    }).sort({ createdAt: -1 }).select(fields).lean();
  }
  if (!queued?.campaign_id) return null;
  let cycle = Number(queued.cycle) || 0;
  if (!cycle) {
    const parts = key.split(':');
    const stamp = [...parts].reverse().find((part) => /^\d{10,}$/.test(part));
    const day = parts.find((part) => /^\d{4}-\d{2}(-\d{2})?$/.test(part));
    if (stamp) cycle = Number(stamp);
    else if (day) cycle = Number(day.replace(/-/g, ''));
  }
  return {
    campaign_id: queued.campaign_id,
    step_id: queued.step_id || '',
    variant: queued.variant || 'a',
    cycle,
    email,
  };
}

export async function recordCampaignEvent(fields) {

  try {
    const created = await CampaignEvent.create({
      campaign_id: fields.campaign_id || '',
      step_id: fields.step_id || '',
      variant: fields.variant || 'a',
      cycle: Number(fields.cycle) || 0,
      email: String(fields.email || '').toLowerCase(),
      kind: fields.kind,
      message_id: String(fields.message_id || ''),
      occurred_at: fields.occurred_at || null,
      detail: String(fields.detail || '').slice(0, 500),
      link: String(fields.link || ''),
    });
    if (['clicked', 'visited', 'replied'].includes(fields.kind) && fields.email) {
      void import('../admin/salesCallQueueService.js')
        .then((mod) => mod.syncCampaignEngagementToPipeline({
          email: fields.email,
          kind: fields.kind,
          campaignId: fields.campaign_id || '',
          stepId: fields.step_id || '',
          variant: fields.variant || '',
          link: fields.link || '',
        }))
        .catch(() => {});
    }
    return created;
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }
}
