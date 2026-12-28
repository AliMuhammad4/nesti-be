import mongoose from 'mongoose';
import EmailDelivery from '../../models/EmailDelivery.js';
import User from '../../models/User.js';
import CampaignRenewalState from '../../models/CampaignRenewalState.js';
import {
  RENEWAL_CAMPAIGN_KEY,
  listRenewalTemplates,
  loadRenewalConfig,
  renewalAnalytics,
  renewalContactCounts,
  renewalContactDetail,
  renewalContacts,
  renewalListedPhase,
  renewalSentEmails,
  renewalTemplateFor,
  renderRenewalEmail,
  saveRenewalConfig,
  writeRenewalStatus,
} from '../../services/campaign/subscriptionRenewal.js';
import {
  cancelPendingRenewalEmails,
  pendingRenewalCount,
  parseRenewalDeliveryKey,
} from '../../services/campaign/renewalCampaign.js';
import { STEP_PHASE } from '../../services/campaign/renewal/renewalConstants.js';

const RENEWAL_PHASE_KEYS = ['phase1', 'phase2', 'phase3'];

async function effectiveRenewalPhase(userId) {
  return (await renewalListedPhase(userId)) || '';
}

async function dropQueuedRenewalEmailsOutsidePhase(userId, phaseKey, now) {
  const target = Number(String(phaseKey || '').slice(-1));
  if (!target) return;
  const queued = await EmailDelivery.find({
    source: 'campaign_journey',
    status: 'queued',
    idempotency_key: { $regex: `^renewal:[^:]+:[^:]+:${userId}:` },
  }).select('idempotency_key').lean();
  const ids = queued
    .filter((delivery) => {
      const parsed = parseRenewalDeliveryKey(delivery.idempotency_key);
      return parsed && STEP_PHASE[parsed.step_id] && STEP_PHASE[parsed.step_id] !== target;
    })
    .map((delivery) => delivery._id);
  if (!ids.length) return;
  await EmailDelivery.updateMany(
    { _id: { $in: ids }, status: 'queued' },
    { $set: { status: 'failed', last_error: 'This contact was moved to another renewal phase by an admin.', lease_until: null, settled_at: now } },
  );
}

async function writeRenewalPhaseOverride(user, phase, by, now) {
  await CampaignRenewalState.findOneAndUpdate(
    { user_id: user._id },
    { $set: { email: String(user.email || '').toLowerCase(), phase_override: phase === 'auto' ? '' : phase, phase_override_at: phase === 'auto' ? null : now, phase_override_by: phase === 'auto' ? '' : by } },
    { upsert: true },
  );
}

export async function adminGetRenewalOverview(req, res) {
  const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 30));
  const startDate = req.query.start_date || null;
  const endDate = req.query.end_date || null;
  const [config, templates, analytics] = await Promise.all([
    loadRenewalConfig(),
    listRenewalTemplates(),
    renewalAnalytics({
      days,
      startDate,
      endDate,
      historyPage: parseInt(req.query.history_page, 10) || 1,
      historyLimit: parseInt(req.query.history_limit, 10) || 25,
      historySearch: String(req.query.history_search || req.query.search || ''),
      historyStatus: String(req.query.history_status || req.query.status || 'all'),
    }),
  ]);
  return res.json({
    success: true,
    data: {
      campaign_key: RENEWAL_CAMPAIGN_KEY,
      name: 'Subscription renewal',
      config,
      templates,
      analytics,
    },
  });
}

export async function adminGetRenewalSummary(_req, res) {
  const [config, contacts, pending, queueIssues] = await Promise.all([
    loadRenewalConfig(),
    renewalContactCounts(),
    pendingRenewalCount(),
    EmailDelivery.countDocuments({
      source: 'campaign_journey',
      status: { $in: ['failed', 'uncertain'] },
      idempotency_key: { $regex: '^renewal:' },
    }),
  ]);
  return res.json({
    success: true,
    data: {
      campaign_key: RENEWAL_CAMPAIGN_KEY,
      config,
      contacts: contacts.all || 0,
      contact_counts: contacts,
      pending,
      queue_issues: queueIssues,
      last_run_at: config.last_run_at,
    },
  });
}

export async function adminSaveRenewalSettings(req, res) {
  const updatedBy = String(req.user?.email || req.user?._id || '');
  const body = { ...(req.body || {}) };
  delete body.enabled;
  delete body.status;
  const saved = await saveRenewalConfig(body, updatedBy);
  return res.json({ success: true, data: saved });
}

export async function adminPauseRenewal(req, res) {
  const current = await loadRenewalConfig();
  if (current.status === 'stopped') return res.status(400).json({ success: false, message: 'Start the renewal campaign again before pausing it.' });
  const saved = await writeRenewalStatus('paused', req.user?.email || req.user?._id);
  return res.json({ success: true, data: { ...saved, status: 'paused', enabled: false } });
}

export async function adminResumeRenewal(req, res) {
  const current = await loadRenewalConfig();
  if (current.status === 'stopped') return res.status(400).json({ success: false, message: 'Start the renewal campaign again before resuming it.' });
  const saved = await writeRenewalStatus('live', req.user?.email || req.user?._id);
  return res.json({ success: true, data: { ...saved, status: 'live', enabled: true } });
}

export async function adminRenewalStopPreview(_req, res) {
  const pending = await pendingRenewalCount();
  return res.json({ success: true, data: { pending } });
}

export async function adminStopRenewal(req, res) {
  const pending = await pendingRenewalCount();
  const cancelled = await cancelPendingRenewalEmails({ reason: 'The renewal campaign was stopped.' });
  const saved = await writeRenewalStatus('stopped', req.user?.email || req.user?._id);
  return res.json({ success: true, data: { ...saved, status: 'stopped', enabled: false, pending, cancelled } });
}

export async function adminStartRenewal(req, res) {
  const now = new Date();
  const saved = await writeRenewalStatus('live', req.user?.email || req.user?._id, { trigger_cutoff: now });
  return res.json({ success: true, data: { ...saved, status: 'live', enabled: true, trigger_cutoff: now } });
}

export async function adminGetRenewalTemplates(_req, res) {
  const templates = await listRenewalTemplates();
  return res.json({ success: true, data: templates });
}

export async function adminPreviewRenewalTemplate(req, res) {
  const stepId = String(req.params.stepId || '').trim();
  const base = await renewalTemplateFor(stepId);
  if (!base) return res.status(404).json({ success: false, message: 'Renewal template step not found.' });
  const template = {
    ...base,
    subject: String(req.body?.subject || base.subject).slice(0, 180),
    preheader: String(req.body?.preheader || base.preheader).slice(0, 180),
    body: String(req.body?.body || base.body).slice(0, 8000),
    cta: String(req.body?.cta || base.cta).slice(0, 80),
  };
  const rendered = renderRenewalEmail(template, { email: 'alex@example.com', first_name: 'Alex', role: 'agent', audience: 'professional', plan: 'standard', billing_period: 'month', expires_at: '2027-01-15' }, true);
  return res.json({ success: true, data: { html: rendered.html, subject: rendered.subject, step_id: stepId } });
}

export async function adminGetRenewalAnalytics(req, res) {
  const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 30));
  const startDate = req.query.start_date || null;
  const endDate = req.query.end_date || null;
  const data = await renewalAnalytics({
    days,
    startDate,
    endDate,
    historyPage: parseInt(req.query.history_page, 10) || 1,
    historyLimit: parseInt(req.query.history_limit, 10) || 25,
  });
  return res.json({ success: true, data });
}

export async function adminGetRenewalContacts(req, res) {
  const data = await renewalContacts({
    search: String(req.query.search || ''),
    filter: String(req.query.filter || 'all'),
    phase: String(req.query.phase || 'all'),
    role: String(req.query.role || 'all'),
    page: parseInt(req.query.page, 10) || 1,
    limit: parseInt(req.query.limit, 10) || 25,
  });
  return res.json({ success: true, data });
}

export async function adminGetRenewalContactDetail(req, res) {
  const userId = String(req.params.userId || '').trim();
  const detail = await renewalContactDetail(userId);
  if (!detail) return res.status(404).json({ success: false, message: 'Renewal contact not found.' });
  return res.json({ success: true, data: detail });
}

export async function adminRenewalContactAction(req, res) {
  const userId = String(req.params.userId || '').trim();
  const action = String(req.body?.action || '');
  const holds = { pause: 'paused', resume: '', stop: 'stopped' };
  if (!Object.hasOwn(holds, action) && action !== 'move' && action !== 'swap') return res.status(400).json({ success: false, message: 'Choose pause, resume, stop, move or swap.' });
  const user = mongoose.Types.ObjectId.isValid(userId) ? await User.findById(userId).select('email').lean() : null;
  if (!user) return res.status(404).json({ success: false, message: 'Renewal contact not found.' });
  const now = new Date();
  const by = String(req.user?.email || req.user?._id || '');
  if (action === 'move') {
    const phase = String(req.body?.phase || '').trim().toLowerCase();
    if (phase !== 'auto' && !RENEWAL_PHASE_KEYS.includes(phase)) return res.status(400).json({ success: false, message: 'Choose Phase 1, Phase 2, Phase 3 or automatic.' });
    if (!(await effectiveRenewalPhase(user._id))) return res.status(404).json({ success: false, message: 'Renewal contact not found.' });
    await writeRenewalPhaseOverride(user, phase, by, now);
    const phaseKey = await effectiveRenewalPhase(user._id);
    await dropQueuedRenewalEmailsOutsidePhase(user._id, phaseKey, now);
    return res.json({ success: true, data: { phase_override: phase === 'auto' ? '' : phase, phase_key: phaseKey } });
  }
  if (action === 'swap') {
    const otherId = String(req.body?.other_user_id || '').trim();
    if (!mongoose.Types.ObjectId.isValid(otherId) || otherId === String(user._id)) return res.status(400).json({ success: false, message: 'Choose another renewal contact to swap with.' });
    const other = await User.findById(otherId).select('email').lean();
    if (!other) return res.status(404).json({ success: false, message: 'The other renewal contact was not found.' });
    const [phaseA, phaseB] = await Promise.all([effectiveRenewalPhase(user._id), effectiveRenewalPhase(other._id)]);
    if (!phaseA || !phaseB) return res.status(404).json({ success: false, message: 'Both contacts must be in the subscription renewal campaign.' });
    if (phaseA === phaseB) return res.status(400).json({ success: false, message: 'Both contacts are already in the same phase.' });
    await writeRenewalPhaseOverride(user, phaseB, by, now);
    await writeRenewalPhaseOverride(other, phaseA, by, now);
    await dropQueuedRenewalEmailsOutsidePhase(user._id, phaseB, now);
    await dropQueuedRenewalEmailsOutsidePhase(other._id, phaseA, now);
    return res.json({ success: true, data: { phase_key: phaseB, other_phase_key: phaseA } });
  }
  await CampaignRenewalState.findOneAndUpdate(
    { user_id: user._id },
    { $set: { email: String(user.email || '').toLowerCase(), hold: holds[action], hold_at: now, hold_by: String(req.user?.email || req.user?._id || '') } },
    { upsert: true },
  );
  let cancelled = 0;
  if (action === 'stop') {
    const result = await EmailDelivery.updateMany(
      { source: 'campaign_journey', status: 'queued', idempotency_key: { $regex: `^renewal:[^:]+:[^:]+:${user._id}:` } },
      { $set: { status: 'failed', last_error: 'Renewal emails are stopped for this contact.', lease_until: null, settled_at: now } },
    );
    cancelled = Number(result?.modifiedCount || 0);
  }
  return res.json({ success: true, data: { hold: holds[action], cancelled } });
}

export async function adminGetRenewalSentEmails(req, res) {
  const data = await renewalSentEmails({
    page: parseInt(req.query.page, 10) || 1,
    limit: parseInt(req.query.limit || req.query.pageSize, 10) || 25,
    search: String(req.query.search || ''),
    status: String(req.query.status || 'all'),
    step: String(req.query.step || 'all'),
    phase: String(req.query.phase || 'all'),
    days: parseInt(req.query.days, 10) || 0,
    startDate: req.query.start_date || null,
    endDate: req.query.end_date || null,
  });
  return res.json({ success: true, data });
}
