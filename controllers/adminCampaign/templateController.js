import { enqueueEmail } from '../../services/email/emailDeliveryService.js';
import crypto from 'crypto';
import { resolveCampaign, stepsFor } from '../../services/campaign/campaignCatalog.js';
import { activeAnnualPercent, normalizeEmailStyle, publishedContent, renderCampaignEmail } from '../../services/campaign/campaignMail.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { defaultCampaignContent } from '../../services/campaign/campaignCopy.js';
import { greetingName } from '../../services/campaign/contactName.js';
import { campaignNotFound, normalEmail, draftOrPublished } from './helpers.js';
import { RENEWAL_CAMPAIGN_KEY, renewalDestination, renewalEditorTemplate, renewalStepById, renewalSteps, renderRenewalEmail } from '../../services/campaign/subscriptionRenewal.js';
import { isLifecycleGroupKey, lifecycleAppPath, lifecycleEditorTemplate, lifecycleStepById, lifecycleStepsFor, renderLifecycleBrandedEmail } from '../../services/campaign/lifecycleTemplates.js';

export async function adminCampaignPreview(req, res) {
  if (isRenewalKey(req.params.key)) return renewalPreview(req, res);
  if (isLifecycleGroupKey(req.params.key)) return lifecyclePreview(req, res);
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
  if (isRenewalKey(req.params.key)) return renewalTemplateGet(req, res);
  if (isLifecycleGroupKey(req.params.key)) return lifecycleTemplateGet(req, res);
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
  if (isRenewalKey(req.params.key)) return renewalTemplateSave(req, res);
  if (isLifecycleGroupKey(req.params.key)) return lifecycleTemplateSave(req, res);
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
  if (isRenewalKey(req.params.key)) return renewalTemplatePublish(req, res);
  if (isLifecycleGroupKey(req.params.key)) return lifecycleTemplatePublish(req, res);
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

export async function adminSendCampaignTestEmail(req, res) {
  if (isRenewalKey(req.params.key)) return renewalTemplateTest(req, res);
  if (isLifecycleGroupKey(req.params.key)) return lifecycleTemplateTest(req, res);
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const to = normalEmail(req.body?.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return res.status(400).json({ success: false, message: 'Enter a valid email address for the test.' });
  const step = stepsFor(campaign).find((item) => item.id === req.body?.step_id) || stepsFor(campaign)[0];
  const variant = req.body?.variant === 'b' ? 'b' : 'a';
  const posted = req.body?.subject || req.body?.body;
  const content = posted
    ? {
      subject: String(req.body.subject || '').slice(0, 180),
      preheader: String(req.body.preheader || '').slice(0, 180),
      body: String(req.body.body || '').slice(0, 8000),
      cta: String(req.body.cta || 'Continue').slice(0, 80),
      style: normalizeEmailStyle(req.body.style),
    }
    : await draftOrPublished(campaign, step, variant);
  const sample = await previewPerson(to);
  const rendered = renderCampaignEmail(campaign, step, { ...sample, email: to }, variant, { content, preview: true, annualPercent: await activeAnnualPercent() });
  const result = await enqueueEmail({
    email: to,
    subject: `[TEST] ${rendered.subject}`.slice(0, 200),
    message: rendered.text,
    htmlMessage: rendered.html,
    idempotencyKey: `campaign-test:${campaign.key}:${step.id}:${variant}:${to}:${crypto.randomUUID()}`,
    source: 'campaign_test',
  });
  if (!result?.queued) return res.status(500).json({ success: false, message: 'The test email could not be queued.' });
  return res.json({ success: true, data: { queued: true, email: to, step_id: step.id } });
}
function isRenewalKey(key) {
  return String(key || '') === RENEWAL_CAMPAIGN_KEY;
}

function renewalPosted(body, base) {
  return {
    ...base,
    subject: String(body?.subject || base.subject || '').slice(0, 180),
    preheader: String(body?.preheader ?? base.preheader ?? '').slice(0, 180),
    body: String(body?.body || base.body || '').slice(0, 8000),
    cta: String(body?.cta || base.cta || 'Review my membership').slice(0, 80),
    cta_path: String(body?.cta_path ?? base.cta_path ?? '').slice(0, 300),
    style: body?.style ? normalizeEmailStyle(body.style) : base.style || null,
  };
}

async function renewalTemplateGet(req, res) {
  const steps = renewalSteps();
  const step = steps.find((item) => item.id === req.query.step) || steps[0];
  const data = await renewalEditorTemplate(step.id);
  return res.json({ success: true, data: { step_id: step.id, variant: '', defaults: data.defaults, published: data.published, draft: data.draft } });
}

async function renewalPreview(req, res) {
  const steps = renewalSteps();
  const step = steps.find((item) => item.id === (req.body?.step || req.query.step)) || steps[0];
  const data = await renewalEditorTemplate(step.id);
  const posted = req.body?.subject || req.body?.body;
  const base = posted ? data.draft : req.query.draft === '1' ? data.draft : data.published;
  const content = posted ? renewalPosted(req.body, data.draft) : base;
  const sample = await previewPerson(req.body?.email || req.query.email);
  const rendered = renderRenewalEmail({ ...step, ...content, id: step.id }, sample, true);
  return res.json({ success: true, data: { html: rendered.html, subject: rendered.subject, step_id: step.id, name: greetingName(sample.first_name) } });
}

async function renewalTemplateSave(req, res) {
  const step = renewalStepById(String(req.body?.step_id || ''));
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const subject = String(req.body?.subject || '').trim();
  const body = String(req.body?.body || '').trim();
  const cta = String(req.body?.cta || '').trim();
  if (!subject || !body || !cta) return res.status(400).json({ success: false, message: 'Subject, message, and button label are required.' });
  if (subject.length > 180 || cta.length > 80 || body.length > 8000) {
    return res.status(400).json({ success: false, message: 'Shorten the subject, button, or message.' });
  }
  const destination = String(req.body?.cta_path || '').trim();
  if (destination && !renewalDestination(destination)) {
    return res.status(400).json({ success: false, message: 'Use a page path such as /billing or a nesti.ca link.' });
  }
  const filter = { campaign_key: RENEWAL_CAMPAIGN_KEY, step_id: step.id, status: 'draft' };
  const current = await CampaignTemplate.findOne(filter).sort({ revision: -1 });
  if (current && Number(req.body?.revision) && Number(req.body.revision) !== current.revision) {
    return res.status(409).json({ success: false, message: 'This draft changed in another window. Reload it before saving.' });
  }
  const saved = await CampaignTemplate.findOneAndUpdate(
    filter,
    { $set: { variant: '', subject, preheader: String(req.body?.preheader || '').slice(0, 180), body, cta, cta_path: String(req.body?.cta_path || '').slice(0, 300), schedule_days: req.body?.schedule_days !== undefined && req.body?.schedule_days !== '' && req.body?.schedule_days !== null ? Number(req.body.schedule_days) : null, schedule_note: String(req.body?.schedule_note || '').slice(0, 180), style: normalizeEmailStyle(req.body?.style), revision: (current?.revision || 0) + 1 } },
    { upsert: true, new: true },
  );
  return res.json({ success: true, data: saved });
}

async function renewalTemplatePublish(req, res) {
  const step = renewalStepById(String(req.body?.step_id || ''));
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const draft = await CampaignTemplate.findOne({ campaign_key: RENEWAL_CAMPAIGN_KEY, step_id: step.id, status: 'draft' }).sort({ revision: -1 });
  if (!draft) return res.status(400).json({ success: false, message: 'Save a draft before publishing.' });
  const fields = { variant: '', subject: draft.subject, preheader: draft.preheader, body: draft.body, cta: draft.cta, cta_path: draft.cta_path || '', schedule_days: draft.schedule_days ?? null, schedule_note: draft.schedule_note || '', style: normalizeEmailStyle(draft.style), revision: draft.revision };
  const latest = await CampaignTemplate.findOne({ campaign_key: RENEWAL_CAMPAIGN_KEY, step_id: step.id, status: 'published' }).sort({ revision: -1 });
  const published = latest
    ? await CampaignTemplate.findOneAndUpdate({ _id: latest._id }, { $set: fields }, { new: true })
    : await CampaignTemplate.create({ campaign_key: RENEWAL_CAMPAIGN_KEY, step_id: step.id, status: 'published', ...fields });
  return res.json({ success: true, data: published });
}

async function renewalTemplateTest(req, res) {
  const to = normalEmail(req.body?.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return res.status(400).json({ success: false, message: 'Enter a valid email address for the test.' });
  const steps = renewalSteps();
  const step = steps.find((item) => item.id === req.body?.step_id) || steps[0];
  const data = await renewalEditorTemplate(step.id);
  const posted = req.body?.subject || req.body?.body;
  const content = posted ? renewalPosted(req.body, data.draft) : data.draft;
  const sample = await previewPerson(to);
  const rendered = renderRenewalEmail({ ...step, ...content, id: step.id }, { ...sample, email: to }, true);
  const result = await enqueueEmail({
    email: to,
    subject: `[TEST] ${rendered.subject}`.slice(0, 200),
    message: rendered.text,
    htmlMessage: rendered.html,
    idempotencyKey: `campaign-test:${RENEWAL_CAMPAIGN_KEY}:${step.id}::${to}:${crypto.randomUUID()}`,
    source: 'campaign_test',
  });
  if (!result?.queued) return res.status(500).json({ success: false, message: 'The test email could not be queued.' });
  return res.json({ success: true, data: { queued: true, email: to, step_id: step.id } });
}

async function lifecycleTemplateGet(req, res) {
  const groupKey = String(req.params.key || '');
  const steps = lifecycleStepsFor(groupKey);
  const step = steps.find((item) => item.id === req.query.step) || steps[0];
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const data = await lifecycleEditorTemplate(groupKey, step.id);
  return res.json({ success: true, data: { step_id: step.id, variant: '', defaults: data.defaults, published: data.published, draft: data.draft } });
}

async function lifecyclePreview(req, res) {
  const groupKey = String(req.params.key || '');
  const steps = lifecycleStepsFor(groupKey);
  const step = steps.find((item) => item.id === (req.body?.step || req.query.step)) || steps[0];
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const data = await lifecycleEditorTemplate(groupKey, step.id);
  const posted = req.body?.subject || req.body?.body;
  const base = posted ? data.draft : req.query.draft === '1' ? data.draft : data.published;
  const content = posted ? renewalPosted(req.body, data.draft) : base;
  const sample = await previewPerson(req.body?.email || req.query.email);
  const rendered = renderLifecycleBrandedEmail({
    groupKey,
    stepId: step.id,
    template: { ...step, ...content, customized: Boolean(posted || data.draftRevision) },
    email: sample.email,
    firstName: sample.first_name,
    persona: 'realtor',
    ctaPath: content.cta_path || step.cta_path || '/dashboard',
    preview: true,
    keepSubjectTokens: true,
  });
  return res.json({ success: true, data: { html: rendered.html, subject: rendered.subject, step_id: step.id, name: greetingName(sample.first_name) } });
}

async function lifecycleTemplateSave(req, res) {
  const groupKey = String(req.params.key || '');
  const step = lifecycleStepById(groupKey, String(req.body?.step_id || ''));
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const subject = String(req.body?.subject || '').trim();
  const body = String(req.body?.body || '').trim();
  const cta = String(req.body?.cta || '').trim();
  if (!subject || !body || !cta) return res.status(400).json({ success: false, message: 'Subject, message, and button label are required.' });
  if (subject.length > 180 || cta.length > 80 || body.length > 8000) {
    return res.status(400).json({ success: false, message: 'Shorten the subject, button, or message.' });
  }
  const rawPath = String(req.body?.cta_path || '').trim().slice(0, 300);
  const ctaPath = rawPath ? lifecycleAppPath(rawPath) : '';
  if (rawPath && !ctaPath) return res.status(400).json({ success: false, message: 'Use a Nesti page for the destination link, for example /pricing.' });
  const rawDays = req.body?.schedule_days;
  const scheduleDays = rawDays === undefined || rawDays === null || rawDays === '' ? null : Number(rawDays);
  if (scheduleDays !== null && (!Number.isInteger(scheduleDays) || scheduleDays < 0 || scheduleDays > 365)) {
    return res.status(400).json({ success: false, message: 'Day must be a whole number from 0 to 365.' });
  }
  const filter = { campaign_key: groupKey, step_id: step.id, status: 'draft' };
  const current = await CampaignTemplate.findOne(filter).sort({ revision: -1 });
  if (current && Number(req.body?.revision) && Number(req.body.revision) !== current.revision) {
    return res.status(409).json({ success: false, message: 'This draft changed in another window. Reload it before saving.' });
  }
  const saved = await CampaignTemplate.findOneAndUpdate(
    filter,
    {
      $set: {
        variant: '',
        subject,
        preheader: String(req.body?.preheader || '').slice(0, 180),
        body,
        cta,
        cta_path: ctaPath,
        schedule_days: scheduleDays,
        schedule_note: String(req.body?.schedule_note || '').slice(0, 180),
        style: normalizeEmailStyle(req.body?.style),
        revision: (current?.revision || 0) + 1,
      },
    },
    { upsert: true, new: true },
  );
  return res.json({ success: true, data: saved });
}

async function lifecycleTemplatePublish(req, res) {
  const groupKey = String(req.params.key || '');
  const step = lifecycleStepById(groupKey, String(req.body?.step_id || ''));
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const draft = await CampaignTemplate.findOne({ campaign_key: groupKey, step_id: step.id, status: 'draft' }).sort({ revision: -1 });
  if (!draft) return res.status(400).json({ success: false, message: 'Save a draft before publishing.' });
  const fields = {
    variant: '',
    subject: draft.subject,
    preheader: draft.preheader,
    body: draft.body,
    cta: draft.cta,
    cta_path: draft.cta_path || '',
    schedule_days: draft.schedule_days ?? null,
    schedule_note: draft.schedule_note || '',
    style: normalizeEmailStyle(draft.style),
    revision: draft.revision,
  };
  const latest = await CampaignTemplate.findOne({ campaign_key: groupKey, step_id: step.id, status: 'published' }).sort({ revision: -1 });
  const published = latest
    ? await CampaignTemplate.findOneAndUpdate({ _id: latest._id }, { $set: fields }, { new: true })
    : await CampaignTemplate.create({ campaign_key: groupKey, step_id: step.id, status: 'published', ...fields });
  return res.json({ success: true, data: published });
}

async function lifecycleTemplateTest(req, res) {
  const groupKey = String(req.params.key || '');
  const to = normalEmail(req.body?.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return res.status(400).json({ success: false, message: 'Enter a valid email address for the test.' });
  const steps = lifecycleStepsFor(groupKey);
  const step = steps.find((item) => item.id === req.body?.step_id) || steps[0];
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const data = await lifecycleEditorTemplate(groupKey, step.id);
  const posted = req.body?.subject || req.body?.body;
  const content = posted ? renewalPosted(req.body, data.draft) : data.draft;
  const sample = await previewPerson(to);
  const rendered = renderLifecycleBrandedEmail({
    groupKey,
    stepId: step.id,
    template: { ...step, ...content, customized: true },
    email: to,
    firstName: sample.first_name,
    persona: 'realtor',
    ctaPath: content.cta_path || step.cta_path || '/dashboard',
    preview: true,
  });
  const result = await enqueueEmail({
    email: to,
    subject: `[TEST] ${rendered.subject}`.slice(0, 200),
    message: rendered.text,
    htmlMessage: rendered.html,
    idempotencyKey: `campaign-test:${groupKey}:${step.id}::${to}:${crypto.randomUUID()}`,
    source: 'campaign_test',
  });
  if (!result?.queued) return res.status(500).json({ success: false, message: 'The test email could not be queued.' });
  return res.json({ success: true, data: { queued: true, email: to, step_id: step.id } });
}

