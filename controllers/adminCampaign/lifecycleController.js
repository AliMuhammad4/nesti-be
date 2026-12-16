import { campaignByKey, stepsFor } from '../../services/campaign/campaignCatalog.js';
import { renderCampaignEmail } from '../../services/campaign/campaignMail.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import { recordCampaignEvent } from '../../services/campaign/campaignLedger.js';
import { postalFooter } from '../../services/campaign/campaignCore.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { campaignNotFound, blockedEmails } from './helpers.js';

export async function adminCampaignPause(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  if (typeof req.body?.paused !== 'boolean') {
    return res.status(400).json({ success: false, message: 'Say whether the campaign should be paused.' });
  }
  const release = await CampaignRelease.findOne({ key: campaign.key });
  if (!release || release.status !== 'live') {
    return res.status(400).json({ success: false, message: 'Launch the campaign before pausing or resuming it.' });
  }
  if (release.ended) {
    return res.status(400).json({ success: false, message: 'This campaign has ended. Start it again first.' });
  }
  const pausedFlag = req.body.paused;
  release.paused = pausedFlag;
  await release.save();
  const from = pausedFlag ? 'active' : 'paused';
  const status = pausedFlag ? 'paused' : 'active';
  const filter = pausedFlag
    ? { campaign_key: campaign.key, status: from, journey: 'acquisition' }
    : { campaign_key: campaign.key, status: from, journey: 'acquisition', held: { $ne: true } };
  const result = await EmailCampaignEnrollment.updateMany(filter, { $set: { status } });
  await EnterpriseInquiry.updateMany(
    { campaign_id: campaign.key, campaign_status: from },
    { $set: { campaign_status: status } },
  );
  return res.json({ success: true, data: { matched: result.matchedCount || 0, status, paused: pausedFlag } });
}

export async function adminCampaignEnd(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key });
  if (!release || release.status !== 'live') return res.status(400).json({ success: false, message: 'Only a live campaign can be ended.' });
  if (release.ended) return res.status(400).json({ success: false, message: 'This campaign has already ended.' });
  release.ended = true;
  release.paused = true;
  await release.save();
  return res.json({ success: true, data: { ended: true } });
}

export async function adminCampaignRestart(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  if (!release || release.status !== 'live') return res.status(400).json({ success: false, message: 'Launch the campaign before restarting contacts.' });
  const scope = req.body?.scope === 'completed' ? ['completed'] : ['completed', 'stopped'];
  const rows = await EmailCampaignEnrollment.find({ campaign_key: campaign.key, status: { $in: scope }, journey: 'acquisition' }).select('email user_id stopped_by_admin').lean();
  const blocked = await blockedEmails(rows.map((row) => row.email));
  const emails = [];
  let signedUp = 0;
  for (const row of rows) {
    if (blocked.has(row.email)) continue;
    if (!row.user_id && row.stopped_by_admin !== true && await User.exists({ email: row.email })) {
      signedUp += 1;
      continue;
    }
    emails.push(row.email);
  }
  const status = release.paused || release.ended ? 'paused' : 'active';
  const result = emails.length
    ? await EmailCampaignEnrollment.updateMany(
      { campaign_key: campaign.key, email: { $in: emails }, status: { $in: scope } },
      { $set: { status, step_index: 0, clicked: false, held: false, next_send_at: new Date() } },
    )
    : { modifiedCount: 0 };
  for (const email of emails) {
    await recordCampaignEvent({ campaign_id: campaign.key, email, kind: 'restarted', detail: 'admin' }).catch(() => {});
  }
  return res.json({ success: true, data: { restarted: result.modifiedCount || 0, skipped: rows.length - emails.length, blocked: rows.filter((row) => blocked.has(row.email)).length, signed_up: signedUp, status } });
}

export async function adminCampaignLaunch(req, res) {
  const campaign = campaignByKey(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const existing = await CampaignRelease.findOne({ key: campaign.key }).select('status ended').lean();
  if (existing?.status === 'live' && existing.ended) {
    const release = await CampaignRelease.findOneAndUpdate({ key: campaign.key }, { $set: { ended: false, paused: false } }, { new: true });
    return res.json({ success: true, data: release });
  }
  if (existing?.status === 'live') {
    return res.status(409).json({ success: false, message: 'This campaign is already live. Use Pause or Resume.' });
  }
  const steps = stepsFor(campaign);
  const checks = [];
  if (steps.length === 11) checks.push('eleven_steps');
  if (postalFooter({ unsubscribeUrl: 'https://nesti.local/unsub' }).includes('Unsubscribe')) checks.push('unsubscribe');
  if (postalFooter().includes('Nesti')) checks.push('postal');
  const preview = renderCampaignEmail(campaign, steps[0], { email: 'alex@example.com', first_name: 'Alex' }, 'a');
  if (preview.html && preview.paid.startsWith('http') && !preview.paid.includes('stripe.com')) checks.push('tracked_links');
  const plain = renderCampaignEmail(campaign, steps[0], { email: 'alex@example.com', first_name: '' }, 'a');
  const annual = renderCampaignEmail(campaign, steps.find((item) => item.id === 'd15'), { email: 'alex@example.com', first_name: 'Alex' }, 'a');
  const founder = renderCampaignEmail(campaign, steps.find((item) => item.id === 'd21'), { email: 'alex@example.com', first_name: 'Alex' }, 'a');
  if (plain.html.includes('there')) checks.push('name_fallback');
  if (annual.html.includes('Save 20% with annual billing')) checks.push('annual_terms');
  if (founder.html.includes('/images/ravinna-report.jpg')) checks.push('absolute_images');
  const required = ['eleven_steps', 'unsubscribe', 'postal', 'tracked_links', 'name_fallback', 'annual_terms', 'absolute_images'];
  const missing = required.filter((id) => !checks.includes(id));
  if (missing.length) return res.status(400).json({ success: false, message: 'Launch checks failed.', data: { checks, missing } });
  const release = await CampaignRelease.findOneAndUpdate(
    { key: campaign.key },
    { $set: { status: 'live', paused: false, checks, launched_at: new Date() } },
    { upsert: true, new: true },
  );
  return res.json({ success: true, data: release });
}
