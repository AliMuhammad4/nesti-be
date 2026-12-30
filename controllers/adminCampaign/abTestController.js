import CampaignAbTest from '../../models/CampaignAbTest.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import { loadFrequencyConfig, saveFrequencyConfig } from '../../services/campaign/campaignEligibility.js';
import { clearAbTestCache } from '../../services/campaign/abTesting.js';
import { resolveCampaign } from '../../services/campaign/campaignCatalog.js';

const TEST_TYPES = ['subject', 'cta', 'design', 'send_time', 'offer'];

function cleanVariant(raw = {}) {
  const sendHour = raw.send_hour === '' || raw.send_hour === null || raw.send_hour === undefined
    ? null
    : Math.max(0, Math.min(23, parseInt(raw.send_hour, 10)));
  return {
    subject: String(raw.subject || '').trim().slice(0, 180),
    preheader: String(raw.preheader || '').trim().slice(0, 180),
    body: String(raw.body || '').trim().slice(0, 8000),
    cta: String(raw.cta || '').trim().slice(0, 80),
    accent: String(raw.accent || '').trim().slice(0, 40),
    header: String(raw.header || '').trim().slice(0, 40),
    send_hour: Number.isNaN(sendHour) ? null : sendHour,
    offer_label: String(raw.offer_label || '').trim().slice(0, 120),
    offer_plan: String(raw.offer_plan || '').trim().slice(0, 40),
    discount_percent: Math.max(0, Math.min(90, Number(raw.discount_percent || 0) || 0)),
  };
}

function summarizeVariant(events, payments, variant) {
  const list = events.filter((e) => (e.variant || 'a') === variant);
  const sentEvents = list.filter((e) => e.kind === 'sent');
  const sent = sentEvents.length || list.filter((e) => e.kind === 'queued').length;
  const opened = new Set(list.filter((e) => e.kind === 'opened').map((e) => e.email)).size;
  const clickers = new Set(list.filter((e) => e.kind === 'clicked').map((e) => e.email)).size;
  const paidRows = payments.filter((p) => (p.variant || 'a') === variant && Number(p.amount_cents || 0) > 0);
  const paidUsers = new Set(paidRows.map((p) => String(p.user_id || p._id))).size;
  const revenueCents = paidRows.reduce((sum, p) => sum + Number(p.amount_cents || 0), 0);
  return {
    sent,
    opened,
    open_rate: sent ? opened / sent : 0,
    clickers,
    click_rate: sent ? clickers / sent : 0,
    paid_conversions: paidUsers,
    conversion_rate: sent ? paidUsers / sent : 0,
    revenue_cents: revenueCents,
  };
}

function recommendedWinner(a, b) {
  if (a.sent < 20 || b.sent < 20) return { winner: '', reason: 'collecting' };
  if (a.conversion_rate > b.conversion_rate) return { winner: 'a', reason: 'paid_conversions' };
  if (b.conversion_rate > a.conversion_rate) return { winner: 'b', reason: 'paid_conversions' };
  if (a.click_rate > b.click_rate) return { winner: 'a', reason: 'clicks' };
  if (b.click_rate > a.click_rate) return { winner: 'b', reason: 'clicks' };
  return { winner: '', reason: 'tie' };
}

export async function adminListAbTests(req, res) {
  const filter = {};
  if (req.query.campaign_key) filter.campaign_key = String(req.query.campaign_key).trim();
  const tests = await CampaignAbTest.find(filter).sort({ updatedAt: -1 }).lean();
  const enriched = await Promise.all(tests.map(async (test) => {
    const [events, payments] = await Promise.all([
      CampaignEvent.find({ campaign_id: test.campaign_key, step_id: test.step_id }).select('variant kind email').lean(),
      SubscriptionPayment.find({ campaign_id: test.campaign_key, step_id: test.step_id, amount_cents: { $gt: 0 } }).select('variant user_id amount_cents').lean(),
    ]);
    const a = summarizeVariant(events, payments, 'a');
    const b = summarizeVariant(events, payments, 'b');
    const recommendation = recommendedWinner(a, b);
    return { ...test, performance: { a, b, recommended_winner: recommendation.winner, recommendation_reason: recommendation.reason } };
  }));
  return res.json({ success: true, data: enriched });
}

export async function adminUpsertAbTest(req, res) {
  const body = req.body || {};
  const campaignKey = String(body.campaign_key || '').trim();
  const stepId = String(body.step_id || '').trim();
  const testType = TEST_TYPES.includes(body.test_type) ? body.test_type : 'subject';
  if (!campaignKey || !stepId) {
    return res.status(400).json({ success: false, message: 'campaign_key and step_id are required.' });
  }
  const unsupported = ['subscription_renewal', 'trial_sequence', 'free_profile', 'weekly_marketing', 'behavioral_automation'];
  if (unsupported.includes(campaignKey) || !(await resolveCampaign(campaignKey))) {
    return res.status(400).json({ success: false, message: 'A/B tests apply to role campaigns only.' });
  }
  const split = Math.max(10, Math.min(90, parseInt(body.split_percent, 10) || 50));
  const winner = ['a', 'b', ''].includes(String(body.winner || '')) ? String(body.winner || '') : '';
  const updatedBy = String(req.user?.email || req.user?._id || '');
  const saved = await CampaignAbTest.findOneAndUpdate(
    { campaign_key: campaignKey, step_id: stepId, test_type: testType },
    {
      $set: {
        name: String(body.name || `${campaignKey} · ${stepId} · ${testType}`).trim().slice(0, 120),
        enabled: body.enabled === undefined ? true : Boolean(body.enabled),
        split_percent: split,
        variant_a: cleanVariant(body.variant_a),
        variant_b: cleanVariant(body.variant_b),
        winner,
        winner_metric: 'paid_conversions',
        updated_by: updatedBy,
      },
    },
    { upsert: true, new: true },
  ).lean();
  clearAbTestCache();
  return res.json({ success: true, data: saved });
}

export async function adminUpdateAbTest(req, res) {
  const id = String(req.params.id || '').trim();
  const body = req.body || {};
  const existing = await CampaignAbTest.findById(id);
  if (!existing) return res.status(404).json({ success: false, message: 'A/B test not found.' });
  if (body.name !== undefined) existing.name = String(body.name || '').trim().slice(0, 120);
  if (body.enabled !== undefined) existing.enabled = Boolean(body.enabled);
  if (body.split_percent !== undefined) existing.split_percent = Math.max(10, Math.min(90, parseInt(body.split_percent, 10) || 50));
  if (body.variant_a !== undefined) existing.variant_a = cleanVariant(body.variant_a);
  if (body.variant_b !== undefined) existing.variant_b = cleanVariant(body.variant_b);
  if (body.winner !== undefined && ['a', 'b', ''].includes(String(body.winner))) existing.winner = String(body.winner);
  existing.updated_by = String(req.user?.email || req.user?._id || '');
  await existing.save();
  clearAbTestCache();
  return res.json({ success: true, data: existing.toObject() });
}

export async function adminDeleteAbTest(req, res) {
  const id = String(req.params.id || '').trim();
  const deleted = await CampaignAbTest.findByIdAndDelete(id).lean();
  if (!deleted) return res.status(404).json({ success: false, message: 'A/B test not found.' });
  clearAbTestCache();
  return res.json({ success: true, data: { id } });
}

export async function adminGetFrequencyRules(_req, res) {
  const data = await loadFrequencyConfig();
  return res.json({ success: true, data });
}

export async function adminSaveFrequencyRules(req, res) {
  const updatedBy = String(req.user?.email || req.user?._id || '');
  const data = await saveFrequencyConfig(req.body || {}, updatedBy);
  return res.json({ success: true, data });
}
