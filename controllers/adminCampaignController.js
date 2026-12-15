import { CAMPAIGNS, stepsFor } from '../services/campaign/campaignCatalog.js';
import { renderCampaignEmail } from '../services/campaign/campaignMail.js';
import CampaignEvent from '../models/CampaignEvent.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import CampaignPromotion from '../models/CampaignPromotion.js';
import EmailCampaignEnrollment from '../models/EmailCampaignEnrollment.js';
import ProspectContact from '../models/ProspectContact.js';
import { isSuppressed } from '../services/campaign/campaignLedger.js';
import { postalFooter } from '../services/campaign/campaignCore.js';
import CampaignRelease from '../models/CampaignRelease.js';
import User from '../models/User.js';
import Subscription from '../models/Subscription.js';
import CheckoutIntent from '../models/CheckoutIntent.js';
import NewsletterSubscriber from '../models/NewsletterSubscriber.js';
import EnterpriseInquiry from '../models/EnterpriseInquiry.js';
import EmailDelivery from '../models/EmailDelivery.js';
import CampaignTemplate from '../models/CampaignTemplate.js';
import { defaultCampaignContent } from '../services/campaign/campaignCopy.js';
import { publishedContent } from '../services/campaign/campaignMail.js';
import { greetingName } from '../services/campaign/contactName.js';
import { normalizeImportRow } from '../services/campaign/prospectImport.js';
import { campaignStats } from '../services/campaign/campaignStats.js';
import { nextWeekdayWindow } from '../services/campaign/campaignSchedule.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const TORONTO = 'America/Toronto';

function sendMoment(from) {
  const at = nextWeekdayWindow(from, TORONTO);
  if (at.getTime() !== from.getTime()) at.setUTCMinutes(0, 0, 0);
  return at;
}

async function overviewActions(now, releaseByKey) {
  const keys = CAMPAIGNS.map((c) => c.key);
  const [enrollments, clickerEmails, drafts, published] = await Promise.all([
    EmailCampaignEnrollment.find({ status: 'active', campaign_key: { $in: keys } }).select('campaign_key email variant step_index next_send_at').lean(),
    CampaignEvent.distinct('email', { kind: 'clicked', campaign_id: { $in: keys } }),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: 'draft' }).select('campaign_key step_id variant revision').lean(),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: 'published' }).select('campaign_key step_id variant revision').lean(),
  ]);
  const currentKey = (row) => {
    const step = stepsFor(CAMPAIGNS.find((item) => item.key === row.campaign_key))[row.step_index];
    return step ? `campaign:${row.campaign_key}:${step.id}:${row.email}:${row.variant}` : '';
  };
  const inFlight = new Set((await EmailDelivery.find({
    source: 'campaign',
    status: { $in: ['queued', 'sending', 'sent'] },
    idempotency_key: { $in: enrollments.map(currentKey).filter(Boolean) },
  }).select('idempotency_key').lean()).map((row) => row.idempotency_key));
  const schedule = new Map(keys.map((key) => [key, { active: 0, confirming: 0, due: 0, next_at: null }]));
  for (const row of enrollments) {
    const entry = schedule.get(row.campaign_key);
    entry.active += 1;
    if (inFlight.has(currentKey(row))) {
      entry.confirming += 1;
      continue;
    }
    const at = row.next_send_at ? new Date(row.next_send_at) : null;
    if (!at) continue;
    if (at.getTime() <= now.getTime()) entry.due += 1;
    if (!entry.next_at || at < entry.next_at) entry.next_at = at;
  }
  const emails = clickerEmails.map((email) => String(email || '').toLowerCase()).filter(Boolean);
  const users = emails.length ? await User.find({ email: { $in: emails } }).select('email').lean() : [];
  const known = new Set(users.map((user) => String(user.email || '').toLowerCase()));
  const publishedRevision = new Map(published.map((row) => [`${row.campaign_key}|${row.step_id}|${row.variant || ''}`, row.revision || 0]));
  const unpublished = new Map();
  for (const row of drafts) {
    const revision = publishedRevision.get(`${row.campaign_key}|${row.step_id}|${row.variant || ''}`);
    if (revision === undefined || revision < (row.revision || 0)) unpublished.set(row.campaign_key, (unpublished.get(row.campaign_key) || 0) + 1);
  }
  const open = nextWeekdayWindow(now, TORONTO);
  return {
    window: { open: open.getTime() === now.getTime(), opens_at: sendMoment(now), zone: TORONTO },
    next_sends: keys.filter((key) => schedule.get(key).active).map((key) => {
      const row = schedule.get(key);
      const release = releaseByKey.get(key);
      return {
        key,
        live: release?.status === 'live' && !release?.paused,
        active: row.active,
        confirming: row.confirming,
        due: row.due,
        next_at: row.next_at,
        send_at: row.next_at ? sendMoment(row.next_at.getTime() > now.getTime() ? row.next_at : now) : null,
      };
    }),
    clicked_unsigned: emails.filter((email) => !known.has(email)).length,
    unpublished: keys.map((key) => ({ key, count: unpublished.get(key) || 0 })).filter((row) => row.count),
    webhook_configured: Boolean(String(process.env.RESEND_WEBHOOK_SECRET || '').trim()),
  };
}

export async function adminCampaignOverview(req, res) {
  const requested = String(req.query?.campaign || '');
  const scope = CAMPAIGNS.some((c) => c.key === requested) ? [requested] : [];
  const now = new Date();
  const [stats, releases, enrollmentCounts] = await Promise.all([
    campaignStats(scope),
    CampaignRelease.find({}).select('key status paused').lean(),
    EmailCampaignEnrollment.aggregate([{ $group: { _id: { key: '$campaign_key', status: '$status' }, count: { $sum: 1 } } }]),
  ]);
  const { totals, roles } = stats;
  const releaseByKey = new Map(releases.map((row) => [row.key, row]));
  const actions = await overviewActions(now, releaseByKey);
  return res.json({
    success: true,
    data: {
      scope: scope[0] || 'all',
      sent: totals.sent,
      clicked: totals.clicks,
      paid: totals.conversions,
      revenue_cents: totals.revenue_cents,
      click_rate: totals.click_rate,
      failed: totals.failed + totals.bounced,
      bounced: totals.bounced,
      paused: totals.paused,
      totals,
      roles,
      daily: stats.daily,
      actions,
      campaigns: CAMPAIGNS.map((c) => ({
        key: c.key,
        role: c.role,
        audience: c.audience,
        status: releaseByKey.get(c.key)?.status || 'draft',
        paused: Boolean(releaseByKey.get(c.key)?.paused),
        active_contacts: enrollmentCounts.filter((row) => row._id?.key === c.key && row._id?.status === 'active').reduce((sum, row) => sum + row.count, 0),
        paused_contacts: enrollmentCounts.filter((row) => row._id?.key === c.key && row._id?.status === 'paused').reduce((sum, row) => sum + row.count, 0),
        steps: stepsFor(c).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject, theme: step.theme, cta: step.cta })),
      })),
    },
  });
}

export async function adminCampaignPreview(req, res) {
  const campaign = CAMPAIGNS.find((c) => c.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const step = stepsFor(campaign).find((item) => item.id === (req.body?.step || req.query.step)) || stepsFor(campaign)[0];
  const variant = req.body?.variant === 'b' || req.query.variant === 'b' ? 'b' : 'a';
  const posted = req.body?.subject || req.body?.body;
  const content = posted
    ? {
      subject: String(req.body.subject || '').slice(0, 180),
      preheader: String(req.body.preheader || '').slice(0, 180),
      body: String(req.body.body || '').slice(0, 8000),
      cta: String(req.body.cta || 'Continue').slice(0, 80),
    }
    : req.query.draft === '1'
      ? await draftOrPublished(campaign, step, variant)
      : await publishedContent(campaign, step, variant);
  const sample = await previewPerson(req.body?.email || req.query.email);
  const rendered = renderCampaignEmail(campaign, step, sample, variant, { content, preview: true });
  return res.json({ success: true, data: { html: rendered.html, subject: rendered.subject, step_id: step.id, name: greetingName(sample.first_name) } });
}

async function draftOrPublished(campaign, step, variant) {
  const defaults = defaultCampaignContent(campaign, step, variant);
  if (CampaignTemplate.db?.readyState !== 1) return defaults;
  const variantKey = step.id === 'd1' ? variant : '';
  const draft = await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: step.id, variant: variantKey, status: 'draft' }).sort({ revision: -1 }).lean();
  if (draft) return { subject: draft.subject, preheader: draft.preheader, body: draft.body, cta: draft.cta, revision: draft.revision };
  return publishedContent(campaign, step, variant);
}

async function previewPerson(email) {
  const address = String(email || '').trim().toLowerCase();
  if (!address || !address.includes('@')) return { email: 'alex@example.com', first_name: 'Alex' };
  const [lead, user] = await Promise.all([
    EnterpriseInquiry.findOne({ email: address }).select('full_name').lean(),
    User.findOne({ email: address }).select('first_name').lean(),
  ]);
  return { email: address, first_name: lead?.full_name || user?.first_name || '' };
}

export async function adminCampaignPause(req, res) {
  const campaign = CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  if (typeof req.body?.paused !== 'boolean') {
    return res.status(400).json({ success: false, message: 'Say whether the campaign should be paused.' });
  }
  const release = await CampaignRelease.findOne({ key: campaign.key });
  if (!release || release.status !== 'live') {
    return res.status(400).json({ success: false, message: 'Launch the campaign before pausing or resuming it.' });
  }
  const pausedFlag = req.body.paused;
  release.paused = pausedFlag;
  await release.save();
  const from = pausedFlag ? 'active' : 'paused';
  const status = pausedFlag ? 'paused' : 'active';
  const result = await EmailCampaignEnrollment.updateMany(
    { campaign_key: campaign.key, status: from, journey: 'acquisition' },
    { $set: { status } },
  );
  await EnterpriseInquiry.updateMany(
    { campaign_id: campaign.key, campaign_status: from },
    { $set: { campaign_status: status } },
  );
  return res.json({ success: true, data: { matched: result.matchedCount || 0, status, paused: pausedFlag } });
}

const CONTACT_STATUSES = ['active', 'paused', 'completed', 'stopped'];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function adminCampaignContacts(req, res) {
  const campaign = CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const status = CONTACT_STATUSES.includes(req.query.status) ? req.query.status : '';
  const search = String(req.query.search || '').trim().slice(0, 80);
  const base = { campaign_key: campaign.key };
  const filter = { ...base };
  if (status) filter.status = status;
  if (search) {
    const pattern = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ email: pattern }, { first_name: pattern }];
  }
  const steps = stepsFor(campaign);
  const [rows, total, grouped, imported] = await Promise.all([
    EmailCampaignEnrollment.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
      .select('email first_name status step_index variant next_send_at clicked createdAt').lean(),
    EmailCampaignEnrollment.countDocuments(filter),
    EmailCampaignEnrollment.aggregate([{ $match: base }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    ProspectContact.countDocuments({ role: campaign.role, consent_basis: { $ne: '' } }),
  ]);
  const emails = rows.map((row) => row.email);
  const [prospects, inquiries, sent] = emails.length ? await Promise.all([
    ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name phone').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name phone company_name').lean(),
    EmailDelivery.aggregate([
      { $match: { source: 'campaign', status: 'sent', recipient: { $in: emails }, idempotency_key: { $regex: `^campaign:${campaign.key}:` } } },
      { $group: { _id: '$recipient', last: { $max: '$updatedAt' } } },
    ]),
  ]) : [[], [], []];
  const prospectBy = new Map(prospects.map((row) => [row.email, row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const sentBy = new Map(sent.map((row) => [row._id, row.last]));
  const counts = { all: 0, active: 0, paused: 0, completed: 0, stopped: 0 };
  for (const row of grouped) {
    counts[row._id] = row.count;
    counts.all += row.count;
  }
  const items = rows.map((row) => {
    const prospect = prospectBy.get(row.email);
    const inquiry = inquiryBy.get(row.email);
    const step = steps[row.step_index];
    const prospectName = prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '';
    return {
      email: row.email,
      name: prospectName || inquiry?.full_name || row.first_name || '',
      phone: prospect?.phone || inquiry?.phone || '',
      company: inquiry?.company_name || '',
      status: row.status,
      step_day: step ? step.day + 1 : null,
      step_number: step ? row.step_index + 1 : null,
      steps_total: steps.length,
      variant: row.variant,
      clicked: Boolean(row.clicked),
      last_sent_at: sentBy.get(row.email) || null,
      next_send_at: row.status === 'active' ? row.next_send_at : null,
      joined_at: row.createdAt,
    };
  });
  return res.json({ success: true, data: { items, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit, counts, imported } });
}

export async function adminCampaignAnalytics(req, res) {
  const all = req.params.key === 'all';
  const campaign = all ? { key: 'all' } : CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const keys = all ? CAMPAIGNS.map((item) => item.key) : [campaign.key];
  const [stats, events, payments] = await Promise.all([
    campaignStats(keys, { historyLimit: 100 }),
    CampaignEvent.aggregate([
      { $match: { campaign_id: { $in: keys } } },
      { $group: { _id: { step: '$step_id', variant: '$variant', kind: '$kind' }, count: { $sum: 1 } } },
    ]),
    SubscriptionPayment.aggregate([
      { $match: { campaign_id: { $in: keys } } },
      { $group: { _id: { variant: '$variant', period: '$billing_period' }, revenue: { $sum: '$amount_cents' }, count: { $sum: 1 } } },
    ]),
  ]);
  const totals = payments.reduce((sum, row) => sum + (row.count || 0), 0);
  const ranked = payments.reduce((best, row) => {
    const count = row.count || 0;
    if (!best || count > best.count) return { variant: row._id?.variant || 'a', count };
    return best;
  }, null);
  const winner = totals >= 20 ? ranked?.variant || null : null;
  return res.json({ success: true, data: { events, payments, sample: totals, winner, totals: stats.totals, steps: stats.steps, daily: stats.daily, history: stats.history, total_sends: stats.total_sends } });
}

export async function adminGetPromotion(_req, res) {
  const row = await CampaignPromotion.findOne({ key: 'annual' }).lean();
  return res.json({ success: true, data: row || { key: 'annual', annual_percent_off: 20, active: true } });
}

export async function adminSavePromotion(req, res) {
  const percent = Number(req.body?.annual_percent_off);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    return res.status(400).json({ success: false, message: 'Annual discount must be between 0 and 100.' });
  }
  const row = await CampaignPromotion.findOneAndUpdate(
    { key: 'annual' },
    { $set: {
      annual_percent_off: percent,
      active: req.body?.active !== false,
      eligible: req.body?.eligible || 'all',
      starts_at: req.body?.starts_at ? new Date(req.body.starts_at) : null,
      ends_at: req.body?.ends_at ? new Date(req.body.ends_at) : null,
    } },
    { upsert: true, new: true },
  );
  return res.json({ success: true, data: row });
}

export async function adminCampaignLaunch(req, res) {
  const campaign = CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const existing = await CampaignRelease.findOne({ key: campaign.key }).select('status').lean();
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

export async function adminImportProspects(req, res) {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  let imported = 0;
  let linked = 0;
  const skipped = { email: 0, suppressed: 0, role: 0, consent: 0 };
  for (const row of rows.slice(0, 500)) {
    const parsed = normalizeImportRow(row);
    if (!parsed.ok) {
      skipped[parsed.reason] += 1;
      continue;
    }
    if (await isSuppressed(parsed.email)) {
      skipped.suppressed += 1;
      continue;
    }
    const optedOut = await EnterpriseInquiry.exists({ email: parsed.email, email_opted_out: true });
    if (optedOut) {
      skipped.suppressed += 1;
      continue;
    }
    await ProspectContact.updateOne(
      { email: parsed.email },
      { $set: {
        first_name: parsed.first_name,
        last_name: parsed.last_name,
        phone: parsed.phone,
        role: parsed.role,
        region: parsed.region,
        consent_basis: parsed.basis,
        consent_at: parsed.consentAt,
        source: 'import',
      } },
      { upsert: true },
    );
    const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ');
    const existing = await EnterpriseInquiry.findOne({ email: parsed.email }).select('_id phone full_name').lean();
    if (!existing) {
      await EnterpriseInquiry.create({
        email: parsed.email,
        full_name: fullName,
        phone: parsed.phone,
        preferred_contact: parsed.phone ? 'either' : 'email',
        interest_role: parsed.role,
        company_name: parsed.company || 'Imported contact',
        source: 'contact',
        pipeline_stage: 'new',
        message: 'Imported from a campaign list.',
        voice_pipeline: { follow_up_consent: parsed.basis === 'express', role: parsed.role, role_known: true },
      });
      linked += 1;
    } else {
      const patch = {};
      if (!existing.full_name && fullName) patch.full_name = fullName;
      if (!existing.phone && parsed.phone) patch.phone = parsed.phone;
      if (Object.keys(patch).length) await EnterpriseInquiry.updateOne({ _id: existing._id }, { $set: patch });
      linked += 1;
    }
    imported += 1;
  }
  return res.json({ success: true, data: { imported, linked, skipped, received: rows.length } });
}

function templateVariant(stepId, variant) {
  return stepId === 'd1' && variant === 'b' ? 'b' : stepId === 'd1' ? 'a' : '';
}

async function syncDay1Shared(campaign, step, variant, status, shared) {
  if (step.id !== 'd1') return;
  const other = variant === 'b' ? 'a' : 'b';
  const filter = { campaign_key: campaign.key, step_id: 'd1', variant: other, status };
  const existing = await CampaignTemplate.findOne(filter).sort({ revision: -1 });
  if (existing) {
    if (existing.body === shared.body && existing.cta === shared.cta) return;
    await CampaignTemplate.updateOne({ _id: existing._id }, { $set: { body: shared.body, cta: shared.cta, revision: (existing.revision || 0) + 1 } });
    return;
  }
  const source = status === 'draft' ? await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: 'd1', variant: other, status: 'published' }).sort({ revision: -1 }).lean() : null;
  const defaults = defaultCampaignContent(campaign, step, other);
  await CampaignTemplate.create({ ...filter, subject: source?.subject || defaults.subject, preheader: source?.preheader || '', body: shared.body, cta: shared.cta, revision: 1 });
}

export async function adminCampaignTemplate(req, res) {
  const campaign = CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const step = stepsFor(campaign).find((item) => item.id === req.query.step) || stepsFor(campaign)[0];
  const variant = req.query.variant === 'b' ? 'b' : 'a';
  const defaults = defaultCampaignContent(campaign, step, variant);
  const live = await publishedContent(campaign, step, variant);
  const draft = await draftOrPublished(campaign, step, variant);
  return res.json({ success: true, data: { step_id: step.id, variant: templateVariant(step.id, variant), defaults, published: live, draft } });
}

export async function adminSaveCampaignTemplate(req, res) {
  const campaign = CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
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
    { $set: { subject, preheader: String(req.body?.preheader || '').slice(0, 180), body, cta, revision } },
    { upsert: true, new: true },
  );
  await syncDay1Shared(campaign, step, variant, 'draft', { body, cta });
  return res.json({ success: true, data: saved });
}

export async function adminPublishCampaignTemplate(req, res) {
  const campaign = CAMPAIGNS.find((item) => item.key === req.params.key);
  if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const step = stepsFor(campaign).find((item) => item.id === req.body?.step_id);
  if (!step) return res.status(404).json({ success: false, message: 'Email not found.' });
  const variant = templateVariant(step.id, req.body?.variant);
  const draft = await CampaignTemplate.findOne({ campaign_key: campaign.key, step_id: step.id, variant, status: 'draft' }).sort({ revision: -1 });
  if (!draft) return res.status(400).json({ success: false, message: 'Save a draft before publishing.' });
  const published = await CampaignTemplate.findOneAndUpdate(
    { campaign_key: campaign.key, step_id: step.id, variant, status: 'published' },
    { $set: { subject: draft.subject, preheader: draft.preheader, body: draft.body, cta: draft.cta, revision: draft.revision } },
    { upsert: true, new: true },
  );
  await syncDay1Shared(campaign, step, variant, 'published', { body: draft.body, cta: draft.cta });
  await syncDay1Shared(campaign, step, variant, 'draft', { body: draft.body, cta: draft.cta });
  return res.json({ success: true, data: published });
}

export async function adminCampaignAudiences(_req, res) {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [prospects, inquiries, newsletter, accounts, trials, checkout] = await Promise.all([
    ProspectContact.countDocuments({ consent_basis: { $ne: '' } }),
    EnterpriseInquiry.countDocuments({ email_opted_out: { $ne: true }, email: { $ne: '' } }),
    NewsletterSubscriber.countDocuments({ unsubscribed_at: null }),
    User.countDocuments({ is_active: { $ne: false } }),
    Subscription.countDocuments({ status: 'free_trial' }),
    CheckoutIntent.countDocuments({ status: 'open' }),
  ]);
  const inactive = await User.countDocuments({ last_login_at: { $ne: null, $lte: weekAgo } });
  return res.json({
    success: true,
    data: {
      prospects: Math.min(prospects, 5000),
      inquiries: Math.min(inquiries, 5000),
      newsletter: Math.min(newsletter, 5000),
      accounts: Math.min(accounts, 5000),
      trials: Math.min(trials, 5000),
      inactive: Math.min(inactive, 5000),
      abandoned_checkout: Math.min(checkout, 5000),
      capped: [prospects, inquiries, newsletter, accounts, trials, inactive, checkout].some((value) => value > 5000),
    },
  });
}
