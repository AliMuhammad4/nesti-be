import { resolveCampaign, stepsFor } from '../../services/campaign/campaignCatalog.js';
import { renderCampaignEmail } from '../../services/campaign/campaignMail.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { postalFooter } from '../../services/campaign/campaignCore.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import CampaignAbTest from '../../models/CampaignAbTest.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { sendBlockReasons } from '../../services/campaign/campaignEligibility.js';
import { campaignNotFound, blockedEmails } from './helpers.js';
import { prefixRange } from '../../services/campaign/deliveryKeyRange.js';
import { enrollCampaignContacts } from './contactActionController.js';
import { clearCampaignStatsCache } from '../../services/campaign/campaignStats.js';

export async function adminCampaignPause(req, res) {
  const campaign = await resolveCampaign(req.params.key);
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
  clearCampaignStatsCache();
  return res.json({ success: true, data: { matched: result.matchedCount || 0, status, paused: pausedFlag } });
}

export async function adminCampaignEnd(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key });
  if (!release || release.status !== 'live') return res.status(400).json({ success: false, message: 'Only a live campaign can be ended.' });
  if (release.ended) return res.status(400).json({ success: false, message: 'This campaign has already ended.' });
  release.ended = true;
  release.paused = true;
  await release.save();
  const stopped = await EmailCampaignEnrollment.updateMany(
    { campaign_key: campaign.key, status: { $in: ['active', 'paused'] } },
    { $set: { status: 'stopped', held: false, stop_reason: 'campaign_ended' } },
  );
  await EnterpriseInquiry.updateMany(
    { campaign_id: campaign.key, campaign_status: { $in: ['active', 'paused'] } },
    { $set: { campaign_status: 'stopped' } },
  );
  const cancelled = await cancelQueuedCampaignEmails(campaign.key);
  clearCampaignStatsCache();
  return res.json({ success: true, data: { ended: true, stopped: stopped.modifiedCount || 0, cancelled } });
}

export async function cancelQueuedCampaignEmails(key) {
  const safe = String(key || '').replace(/[^a-z0-9_]/gi, '');
  if (!safe) return 0;
  const result = await EmailDelivery.updateMany(
    { source: 'campaign', status: 'queued', ...prefixRange(`campaign:${safe}:`) },
    { $set: { status: 'failed', last_error: 'The campaign ended.', lease_until: null, settled_at: new Date() } },
  );
  return result.modifiedCount || 0;
}

async function restartEligibility(campaign, scope) {
  const rows = await EmailCampaignEnrollment.find({ campaign_key: campaign.key, status: { $in: scope }, journey: 'acquisition' }).select('email user_id stopped_by_admin stop_reason').lean();
  const blocked = await blockedEmails(rows.map((row) => row.email));
  const emails = [];
  const counts = { blocked: 0, signed_up: 0, paid: 0, no_consent: 0, in_other_campaign: 0, stopped_by_admin: 0 };
  const addresses = [...new Set(rows.map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
  for (const row of rows) {
    if (row.stopped_by_admin) {
      counts.stopped_by_admin += 1;
      continue;
    }
    if (blocked.has(row.email)) {
      counts.blocked += 1;
      continue;
    }
  }
  const remaining = rows.filter((row) => !row.stopped_by_admin && !blocked.has(row.email));
  const reasons = await sendBlockReasons(remaining.map((row) => ({ email: row.email, userId: row.user_id })), { campaignKey: campaign.key, elsewhere: true, allowUnpaidAccount: true });
  for (const row of remaining) {
    const reason = reasons.get(String(row.email || '').trim().toLowerCase()) || '';
    if (reason) {
      const bucket = ['suppressed', 'opted_out', 'invalid'].includes(reason) ? 'blocked' : reason;
      counts[bucket] = (counts[bucket] || 0) + 1;
      continue;
    }
    emails.push(row.email);
  }
  return { rows, emails, counts, skipped: rows.length - emails.length };
}

export async function adminCampaignRestartPreview(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  if (!release || release.status !== 'live') return res.status(400).json({ success: false, message: 'Launch the campaign before restarting contacts.' });
  const scope = req.query?.scope === 'completed' ? ['completed'] : ['completed', 'stopped'];
  const preview = await restartEligibility(campaign, scope);
  return res.json({ success: true, data: { eligible: preview.emails.length, skipped: preview.skipped, ...preview.counts } });
}

export async function adminCampaignRestart(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  if (!release || release.status !== 'live') return res.status(400).json({ success: false, message: 'Launch the campaign before restarting contacts.' });
  const scope = req.body?.scope === 'completed' ? ['completed'] : ['completed', 'stopped'];
  const preview = await restartEligibility(campaign, scope);
  const emails = preview.emails;
  const status = release.paused || release.ended ? 'paused' : 'active';
  const result = emails.length
    ? await EmailCampaignEnrollment.updateMany(
      { campaign_key: campaign.key, email: { $in: emails }, status: { $in: scope } },
      { $set: { status, step_index: 0, clicked: false, held: false, stop_reason: '', next_send_at: new Date() }, $inc: { enrollment_cycle: 1 } },
    )
    : { modifiedCount: 0 };
  if (emails.length) {
    await CampaignEvent.insertMany(emails.map((email) => ({ campaign_id: campaign.key, email: String(email).toLowerCase(), kind: 'restarted', detail: 'admin' })), { ordered: false }).catch(() => {});
    await EnterpriseInquiry.updateMany(
      { email: { $in: emails }, campaign_id: campaign.key },
      { $set: { campaign_status: status } },
    ).catch(() => null);
  }
  clearCampaignStatsCache();
  return res.json({ success: true, data: { restarted: result.modifiedCount || 0, skipped: preview.skipped, eligible: emails.length, ...preview.counts, status } });
}

async function rememberLaunchError(key, message) {
  if (!key) return;
  await CampaignRelease.updateOne({ key }, { $set: { last_launch_error: String(message || '').slice(0, 240) } }).catch(() => null);
}

async function clearLaunchError(key) {
  if (!key) return;
  await CampaignRelease.updateOne({ key }, { $set: { last_launch_error: '' } }).catch(() => null);
}

export async function launchCampaign(campaign) {
  const existing = await CampaignRelease.findOne({ key: campaign.key }).select('status ended').lean();
  if (existing?.status === 'live' && existing.ended) {
    const release = await CampaignRelease.findOneAndUpdate({ key: campaign.key }, { $set: { ended: false, paused: false, last_launch_error: '' } }, { new: true });
    await EmailCampaignEnrollment.updateMany({ campaign_key: campaign.key, status: 'paused', held: { $ne: true } }, { $set: { status: 'active' } });
    const stoppedRemaining = await EmailCampaignEnrollment.countDocuments({ campaign_key: campaign.key, status: 'stopped', stop_reason: 'campaign_ended' });
    if (!campaign.import_batch) return { ok: true, release, stopped_remaining: stoppedRemaining };
    try {
      const enrollment = await enrollCampaignContacts(campaign, release);
      await clearLaunchError(campaign.key);
      return { ok: true, release, enrollment };
    } catch {
      await rememberLaunchError(campaign.key, 'This campaign is live, but enrollment did not finish. Retry to continue the same batch.');
      return { ok: false, status: 409, message: 'This campaign is live, but enrollment did not finish. Retry to continue the same batch.', data: { enrollment_incomplete: true } };
    }
  }
  if (existing?.status === 'live' && !existing.ended && campaign.import_batch) {
    const release = await CampaignRelease.findOne({ key: campaign.key });
    try {
      const enrollment = await enrollCampaignContacts(campaign, release);
      await clearLaunchError(campaign.key);
      return { ok: true, release, enrollment, continued: true };
    } catch {
      await rememberLaunchError(campaign.key, 'This campaign is live, but enrollment did not finish. Retry to continue the same batch.');
      return { ok: false, status: 409, message: 'This campaign is live, but enrollment did not finish. Retry to continue the same batch.', data: { enrollment_incomplete: true } };
    }
  }
  if (existing?.status === 'live') {
    return { ok: false, status: 409, message: 'This campaign is already live. Use Pause or Resume.' };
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
  const ravi = renderCampaignEmail(campaign, steps.find((item) => item.theme === 'ravi'), { email: 'alex@example.com', first_name: 'Alex' }, 'a');
  if (plain.html.includes('there')) checks.push('name_fallback');
  if (annual.html.includes('Save 20% with annual billing')) checks.push('annual_terms');
  if (founder.html.includes('/images/ravinna-report.jpg') && preview.html.includes('/logo/logo.png') && ravi.html.includes('/ravi/hello.webp')) checks.push('absolute_images');
  const required = ['eleven_steps', 'unsubscribe', 'postal', 'tracked_links', 'name_fallback', 'annual_terms', 'absolute_images'];
  const missing = required.filter((id) => !checks.includes(id));
  if (missing.length) {
    await rememberLaunchError(campaign.key, 'Launch checks failed.');
    return { ok: false, status: 400, message: 'Launch checks failed.', data: { checks, missing } };
  }
  const release = await CampaignRelease.findOneAndUpdate(
    { key: campaign.key },
    { $set: { status: 'live', paused: false, checks, launched_at: new Date(), last_launch_error: '' } },
    { upsert: true, new: true },
  );
  if (campaign.import_batch) {
    try {
      const enrollment = await enrollCampaignContacts(campaign, release);
      await clearLaunchError(campaign.key);
      return { ok: true, release, enrollment };
    } catch {
      await rememberLaunchError(campaign.key, 'This campaign is live, but enrollment did not finish. Retry to continue the same batch.');
      return { ok: false, status: 409, message: 'This campaign is live, but enrollment did not finish. Retry to continue the same batch.', data: { enrollment_incomplete: true } };
    }
  }
  await clearLaunchError(campaign.key);
  return { ok: true, release };
}

export async function startBatchCampaign(key) {
  const campaign = await resolveCampaign(key);
  if (!campaign?.import_batch) return { key, started: false, message: 'Campaign not found.' };
  const outcome = await launchCampaign(campaign);
  if (!outcome.ok) return { key, name: campaign.name, started: false, status: outcome.data?.enrollment_incomplete ? 'live' : 'draft', message: outcome.message, incomplete: Boolean(outcome.data?.enrollment_incomplete), missing: outcome.data?.missing || [] };
  return { key, name: campaign.name, started: true, status: 'live', enrolled: outcome.enrollment?.enrolled || 0, skipped: outcome.enrollment?.skipped || null };
}

export async function adminCampaignLaunch(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const outcome = await launchCampaign(campaign);
  if (!outcome.ok) return res.status(outcome.status).json({ success: false, message: outcome.message, ...(outcome.data ? { data: outcome.data } : {}) });
  clearCampaignStatsCache();
  if (!outcome.enrollment) return res.json({ success: true, data: outcome.release });
  const data = typeof outcome.release.toObject === 'function' ? outcome.release.toObject() : { ...outcome.release };
  return res.json({ success: true, data: { ...data, enrollment: outcome.enrollment } });
}

export async function adminCampaignDeleteDraft(req, res) {
  const key = String(req.params.key || '').trim();
  if (!/^(imp|sel|dup)_[a-f0-9]+$/.test(key)) {
    return res.status(400).json({ success: false, message: 'Only custom draft campaigns can be deleted.' });
  }
  const release = await CampaignRelease.findOne({ key }).lean();
  if (!release) return campaignNotFound(res);
  if (release.status !== 'draft') {
    return res.status(409).json({ success: false, message: 'Only draft campaigns can be deleted.' });
  }
  if (await EmailCampaignEnrollment.exists({ campaign_key: key })) {
    return res.status(409).json({ success: false, message: 'Campaigns with enrolled contacts cannot be deleted.' });
  }
  await CampaignRelease.deleteOne({ key, status: 'draft' });
  if (release.import_batch) {
    await ProspectContact.updateMany({ import_batch: release.import_batch }, { $set: { import_batch: '' } });
  }
  await CampaignTemplate.deleteMany({ campaign_key: key });
  await CampaignAbTest.deleteMany({ campaign_key: key });
  return res.json({ success: true, data: { key, deleted: true } });
}
