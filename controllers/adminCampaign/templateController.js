import { resolveCampaign, stepsFor } from '../../services/campaign/campaignCatalog.js';
import { activeAnnualPercent, normalizeEmailStyle, publishedContent, renderCampaignEmail } from '../../services/campaign/campaignMail.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { defaultCampaignContent } from '../../services/campaign/campaignCopy.js';
import { greetingName } from '../../services/campaign/contactName.js';
import { campaignNotFound, normalEmail, draftOrPublished } from './helpers.js';

export async function adminCampaignPreview(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const step = stepsFor(campaign).find((item) => item.id === (req.body?.step || req.query.step)) || stepsFor(campaign)[0];
  const variant = req.body?.variant === 'b' || req.query.variant === 'b' ? 'b' : 'a';
  const posted = req.body?.subject || req.body?.body;
  const content = posted
    ? {
      subject: String(req.body.subject || '').slice(0, 180),
      preheader: String(req.body.preheader || '').slice(0, 180),
      body: String(req.body.body || '').slice(0, 8000),
      cta: String(req.body.cta || 'Continue').slice(0, 80),
      style: normalizeEmailStyle(req.body.style),
    }
    : req.query.draft === '1'
      ? await draftOrPublished(campaign, step, variant)
      : await publishedContent(campaign, step, variant);
  const sample = await previewPerson(req.body?.email || req.query.email);
  const rendered = renderCampaignEmail(campaign, step, sample, variant, { content, preview: true, annualPercent: await activeAnnualPercent() });
  return res.json({ success: true, data: { html: rendered.html, subject: rendered.subject, step_id: step.id, name: greetingName(sample.first_name) } });
}

async function previewPerson(email) {
  const address = normalEmail(email);
  if (!address || !address.includes('@')) return { email: 'alex@example.com', first_name: 'Alex' };
  const [lead, user] = await Promise.all([
    EnterpriseInquiry.findOne({ email: address }).select('full_name').lean(),
    User.findOne({ email: address }).select('first_name').lean(),
  ]);
  return { email: address, first_name: lead?.full_name || user?.first_name || '' };
}

function templateVariant(stepId, variant) {
  if (variant === 'b') return 'b';
  return stepId === 'd1' ? 'a' : '';
}

async function syncDay1Shared(campaign, step, variant, status, shared) {
  if (step.id !== 'd1') return;
  const other = variant === 'b' ? 'a' : 'b';
  const filter = { campaign_key: campaign.key, step_id: 'd1', variant: other, status };
  const existing = await CampaignTemplate.findOne(filter).sort({ revision: -1 });
  const style = normalizeEmailStyle(shared.style);
  if (existing) {
    const sameStyle = JSON.stringify(normalizeEmailStyle(existing.style)) === JSON.stringify(style);
    if (existing.body === shared.body && existing.cta === shared.cta && sameStyle) return;
    await CampaignTemplate.updateOne({ _id: existing._id }, { $set: { body: shared.body, cta: shared.cta, style, revision: (existing.revision || 0) + 1 } });
    return;
  }
  const source = status === 'draft' ? await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: 'd1', variant: other, status: 'published' }).sort({ revision: -1 }).lean() : null;
  const defaults = defaultCampaignContent(campaign, step, other);
  await CampaignTemplate.create({ ...filter, subject: source?.subject || defaults.subject, preheader: source?.preheader || '', body: shared.body, cta: shared.cta, style, revision: 1 });
}

export async function adminCampaignTemplate(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const step = stepsFor(campaign).find((item) => item.id === req.query.step) || stepsFor(campaign)[0];
  const variant = req.query.variant === 'b' ? 'b' : 'a';
  const defaults = defaultCampaignContent(campaign, step, variant);
  const live = await publishedContent(campaign, step, variant);
  const draft = await draftOrPublished(campaign, step, variant);
  return res.json({ success: true, data: { step_id: step.id, variant: templateVariant(step.id, variant), defaults, published: live, draft } });
}

export async function adminSaveCampaignTemplate(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const step = stepsFor(campaign).find((item) => item.id === req.body?.step_id);
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const subject = String(req.body?.subject || '').trim();
  const body = String(req.body?.body || '').trim();
  const cta = String(req.body?.cta || '').trim();
  if (!subject || !body || !cta) return res.status(400).json({ success: false, message: 'Subject, message, and button label are required.' });
  if (subject.length > 180 || cta.length > 80 || body.length > 8000) {
    return res.status(400).json({ success: false, message: 'Shorten the subject, button, or message.' });
  }
  const variant = templateVariant(step.id, req.body?.variant);
  const current = await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: step.id, variant, status: 'draft' }).sort({ revision: -1 });
  if (current && Number(req.body?.revision) && Number(req.body.revision) !== current.revision) {
    return res.status(409).json({ success: false, message: 'This draft changed in another window. Reload it before saving.' });
  }
  const revision = (current?.revision || 0) + 1;
  const saved = await CampaignTemplate.findOneAndUpdate(
    { campaign_key: campaign.key, step_id: step.id, variant, status: 'draft' },
    { $set: { subject, preheader: String(req.body?.preheader || '').slice(0, 180), body, cta, style: normalizeEmailStyle(req.body?.style), revision } },
    { upsert: true, new: true },
  );
  await syncDay1Shared(campaign, step, variant, 'draft', { body, cta, style: saved.style });
  return res.json({ success: true, data: saved });
}

export async function adminPublishCampaignTemplate(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const step = stepsFor(campaign).find((item) => item.id === req.body?.step_id);
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const variant = templateVariant(step.id, req.body?.variant);
  const draft = await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: step.id, variant, status: 'draft' }).sort({ revision: -1 });
  if (!draft) return res.status(400).json({ success: false, message: 'Save a draft before publishing.' });
  const published = await CampaignTemplate.findOneAndUpdate(
    { campaign_key: campaign.key, step_id: step.id, variant, status: 'published' },
    { $set: { subject: draft.subject, preheader: draft.preheader, body: draft.body, cta: draft.cta, style: normalizeEmailStyle(draft.style), revision: draft.revision } },
    { upsert: true, new: true },
  );
  await syncDay1Shared(campaign, step, variant, 'published', { body: draft.body, cta: draft.cta, style: draft.style });
  await syncDay1Shared(campaign, step, variant, 'draft', { body: draft.body, cta: draft.cta, style: draft.style });
  return res.json({ success: true, data: published });
}
