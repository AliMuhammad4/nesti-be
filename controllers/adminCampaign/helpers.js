import { normalizeEmailStyle, publishedContent } from '../../services/campaign/campaignMail.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { defaultCampaignContent } from '../../services/campaign/campaignCopy.js';
import { nextWeekdayWindow } from '../../services/campaign/campaignSchedule.js';

export const TORONTO = 'America/Toronto';

export function campaignNotFound(res) {
  return res.status(404).json({ success: false, message: 'Campaign not found.' });
}

export function normalEmail(value) {
  return String(value || '').trim().toLowerCase();
}

export function releaseRows() {
  return CampaignRelease.find({}).select('key status paused ended').lean();
}

export function releaseMap(rows) {
  return new Map(rows.map((row) => [row.key, row]));
}

export function releaseState(release) {
  return release?.status === 'live' && release.ended ? 'ended' : release?.status === 'live' ? (release.paused ? 'paused' : 'live') : 'draft';
}

export function sendMoment(from) {
  const at = nextWeekdayWindow(from, TORONTO);
  if (at.getTime() !== from.getTime()) at.setUTCMinutes(0, 0, 0);
  return at;
}

export async function draftOrPublished(campaign, step, variant) {
  const defaults = defaultCampaignContent(campaign, step, variant);
  if (CampaignTemplate.db?.readyState !== 1) return defaults;
  const variantKey = step.id === 'd1' || variant === 'b' ? variant : '';
  const draft = await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: step.id, variant: variantKey, status: 'draft' }).sort({ revision: -1 }).lean();
  if (draft) return { subject: draft.subject, preheader: draft.preheader, body: draft.body, cta: draft.cta, style: normalizeEmailStyle(draft.style), revision: draft.revision };
  return publishedContent(campaign, step, variant);
}

export async function blockedEmails(emails) {
  const blocked = new Set();
  if (!emails.length) return blocked;
  const [events, suppressions] = await Promise.all([
    CampaignEvent.find({ email: { $in: emails }, kind: { $in: ['unsubscribed', 'bounced', 'complained'] } }).select('email').lean(),
    EmailSuppression.find({ email: { $in: emails.map((email) => String(email || '').toLowerCase()) } }).select('email').lean(),
  ]);
  for (const row of events) blocked.add(String(row.email || '').toLowerCase());
  for (const row of suppressions) if (row.email) blocked.add(String(row.email).toLowerCase());
  return blocked;
}
