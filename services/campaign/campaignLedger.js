import EmailSuppression from '../../models/EmailSuppression.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import LeadProfile from '../../models/LeadProfile.js';
import { stopJourneys } from './campaignJourney.js';

export async function isSuppressed(email) {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return false;
  if (EmailSuppression.db?.readyState !== 1) return false;
  return Boolean(await EmailSuppression.exists({ email: address }));
}

export async function suppressEmail(email, reason = 'unsubscribe', source = '') {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return null;
  return EmailSuppression.findOneAndUpdate(
    { email: address },
    { $setOnInsert: { email: address, reason, source } },
    { upsert: true, returnDocument: 'after' },
  );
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
    return await CampaignEvent.create({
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
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }
}
