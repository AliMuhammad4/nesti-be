import { readCampaignToken } from '../services/campaign/campaignCore.js';
import { optOutMarketingEmail, recordCampaignEvent } from '../services/campaign/campaignLedger.js';
import { PREFERENCE_CATEGORIES, PREFERENCE_LABELS, readEmailPreferences, saveEmailPreferences } from '../services/campaign/emailPreferences.js';
import EmailSuppression from '../models/EmailSuppression.js';
import EnterpriseInquiry from '../models/EnterpriseInquiry.js';
import NewsletterSubscriber from '../models/NewsletterSubscriber.js';
import LeadProfile from '../models/LeadProfile.js';
import EmailCampaignEnrollment from '../models/EmailCampaignEnrollment.js';

function tokenEmail(req) {
  const token = String(req.query?.token || req.body?.token || '');
  const data = readCampaignToken(token);
  if (!data?.email || !['unsub', 'prefs'].includes(data.kind)) return '';
  return String(data.email).toLowerCase();
}

function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  if (!domain) return '';
  const head = name.slice(0, 2);
  return `${head}${'*'.repeat(Math.max(1, name.length - 2))}@${domain}`;
}

function categories() {
  return PREFERENCE_CATEGORIES.map((id) => ({ id, label: PREFERENCE_LABELS[id][0], description: PREFERENCE_LABELS[id][1] }));
}

export async function publicGetEmailPreferences(req, res) {
  const email = tokenEmail(req);
  if (!email) return res.status(404).json({ success: false, message: 'That preferences link is not valid.' });
  const preferences = await readEmailPreferences(email);
  return res.json({ success: true, data: { email: maskEmail(email), preferences, categories: categories() } });
}

export async function publicSaveEmailPreferences(req, res) {
  const email = tokenEmail(req);
  if (!email) return res.status(404).json({ success: false, message: 'That preferences link is not valid.' });
  const body = req.body || {};
  const input = {};
  for (const category of PREFERENCE_CATEGORIES) {
    if (typeof body[category] === 'boolean') input[category] = body[category];
  }
  if (typeof body.unsubscribed_all === 'boolean') input.unsubscribed_all = body.unsubscribed_all;
  const before = await readEmailPreferences(email);
  const wantsBack = input.unsubscribed_all === false
    || (input.unsubscribed_all !== true && before.unsubscribed_all && PREFERENCE_CATEGORIES.some((category) => input[category] === true));
  if (wantsBack) {
    const suppression = await EmailSuppression.findOne({ email }).select('reason').lean();
    if (suppression && suppression.reason !== 'unsubscribe') {
      return res.status(409).json({ success: false, message: 'This address cannot be re-subscribed here. Contact Nesti support.' });
    }
    if (suppression) await EmailSuppression.deleteOne({ email, reason: 'unsubscribe' });
    await EnterpriseInquiry.updateMany({ email }, { $set: { email_opted_out: false } });
    await NewsletterSubscriber.updateMany({ email }, { $set: { unsubscribed_at: null } });
    await LeadProfile.updateMany({ $or: [{ 'identity.email': email }, { 'identity.canonical_email': email }] }, { $set: { nurture_opted_out: false } });
    input.unsubscribed_all = false;
  }
  const preferences = await saveEmailPreferences(email, input, 'preferences');
  if (preferences?.unsubscribed_all) {
    await optOutMarketingEmail(email, 'preferences');
    const keys = await EmailCampaignEnrollment.distinct('campaign_key', { email }).catch(() => []);
    for (const campaignId of keys.length ? keys : ['']) {
      await recordCampaignEvent({ email, kind: 'unsubscribed', campaign_id: campaignId || '' }).catch(() => {});
    }
  }
  const fresh = await readEmailPreferences(email);
  const message = fresh.unsubscribed_all
    ? 'You will not receive more marketing emails from Nesti.'
    : 'Your email preferences are saved.';
  return res.json({ success: true, message, data: { email: maskEmail(email), preferences: fresh, categories: categories() } });
}
