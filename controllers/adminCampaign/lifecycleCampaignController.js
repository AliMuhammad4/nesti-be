import mongoose from 'mongoose';
import CampaignLifecycleHold from '../../models/CampaignLifecycleHold.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { lifecyclePublishedSubjects, lifecycleStepsFor } from '../../services/campaign/lifecycleTemplates.js';
import {
  LIFECYCLE_ADMIN_NAMES,
  cancelPendingLifecycleEmails,
  isLifecycleAdminKey,
  lifecycleDeliveryFilter,
  loadLifecycleConfig,
  pendingLifecycleCount,
  saveLifecycleSteps,
  writeLifecycleStatus,
} from '../../services/campaign/lifecycleAdmin/lifecycleControl.js';
import {
  clearLifecycleSnapshots,
  lifecycleAnalytics,
  lifecycleContactCounts,
  lifecycleContactDetail,
  lifecycleContactTarget,
  lifecycleContacts,
  lifecycleSentEmails,
} from '../../services/campaign/lifecycleAdmin/lifecycleData.js';

function keyOf(req, res) {
  const key = String(req.params.key || '');
  if (!isLifecycleAdminKey(key)) {
    res.status(404).json({ success: false, message: 'Campaign not found.' });
    return '';
  }
  return key;
}

function actor(req) {
  return String(req.user?.email || req.user?._id || '');
}

export async function adminLifecycleSummaries(_req, res) {
  const keys = Object.keys(LIFECYCLE_ADMIN_NAMES);
  const data = await Promise.all(keys.map(async (key) => {
    const [config, counts, sent] = await Promise.all([loadLifecycleConfig(key), lifecycleContactCounts(key), lifecycleSentEmails(key, { limit: 1 })]);
    return { campaign_key: key, name: LIFECYCLE_ADMIN_NAMES[key], status: config.status, contacts: counts.all || 0, sent: sent.status_counts?.sent || 0, emails: sent.status_counts?.all || 0 };
  }));
  return res.json({ success: true, data });
}

export async function adminLifecycleSummary(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const [config, counts, pending, queueIssues] = await Promise.all([
    loadLifecycleConfig(key),
    lifecycleContactCounts(key),
    pendingLifecycleCount(key),
    EmailDelivery.countDocuments({ status: { $in: ['failed', 'uncertain'] }, ...lifecycleDeliveryFilter(key) }),
  ]);
  return res.json({
    success: true,
    data: {
      campaign_key: key,
      name: LIFECYCLE_ADMIN_NAMES[key],
      config,
      contacts: counts.all || 0,
      contact_counts: counts,
      pending,
      queue_issues: queueIssues,
    },
  });
}

export async function adminLifecycleOverview(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 30));
  const [config, analytics, subjects] = await Promise.all([loadLifecycleConfig(key), lifecycleAnalytics(key, { days }), lifecyclePublishedSubjects(key)]);
  const disabled = new Set(config.disabled_steps);
  const steps = lifecycleStepsFor(key).map((step) => ({
    id: step.id,
    day: step.day,
    timing: step.timing || '',
    subject: subjects.get(step.id) || step.subject || '',
    customized: subjects.has(step.id),
    enabled: !disabled.has(step.id),
  }));
  return res.json({
    success: true,
    data: { campaign_key: key, name: LIFECYCLE_ADMIN_NAMES[key], config, steps, analytics },
  });
}

export async function adminLifecycleSaveSettings(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  if (!Array.isArray(req.body?.disabled_steps)) return res.status(400).json({ success: false, message: 'Send the list of turned-off emails.' });
  const saved = await saveLifecycleSteps(key, req.body.disabled_steps, actor(req));
  clearLifecycleSnapshots();
  return res.json({ success: true, data: saved });
}

export async function adminLifecycleContacts(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const data = await lifecycleContacts(key, {
    search: String(req.query.search || ''),
    filter: String(req.query.filter || 'all'),
    role: String(req.query.role || 'all'),
    page: parseInt(req.query.page, 10) || 1,
    limit: parseInt(req.query.limit, 10) || 25,
  });
  return res.json({ success: true, data });
}

export async function adminLifecycleContactDetail(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const detail = await lifecycleContactDetail(key, String(req.params.contactId || ''));
  if (!detail) return res.status(404).json({ success: false, message: 'Contact not found in this campaign.' });
  return res.json({ success: true, data: detail });
}

export async function adminLifecycleContactAction(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const action = String(req.body?.action || '');
  const holds = { pause: 'paused', resume: '', stop: 'stopped' };
  if (!Object.hasOwn(holds, action)) return res.status(400).json({ success: false, message: 'Choose pause, resume or stop.' });
  const contact = await lifecycleContactTarget(key, String(req.params.contactId || ''));
  if (!contact) return res.status(404).json({ success: false, message: 'Contact not found in this campaign.' });
  const now = new Date();
  if (contact.email) {
    await CampaignLifecycleHold.updateMany(
      {
        campaign_key: key,
        contact_key: { $ne: contact.contact_key },
        $or: [{ email: contact.email }, { contact_key: { $in: [contact.email, contact.user_id].filter(Boolean) } }],
      },
      { $set: { hold: '', hold_at: null, hold_by: '' } },
    );
  }
  await CampaignLifecycleHold.findOneAndUpdate(
    { campaign_key: key, contact_key: contact.contact_key },
    {
      $set: {
        email: contact.email,
        user_id: contact.user_id && mongoose.Types.ObjectId.isValid(contact.user_id) ? contact.user_id : null,
        hold: holds[action],
        hold_at: holds[action] ? now : null,
        hold_by: holds[action] ? actor(req) : '',
      },
    },
    { upsert: true },
  );
  let cancelled = 0;
  if (action === 'stop' && contact.email) {
    const result = await EmailDelivery.updateMany(
      { status: 'queued', recipient: contact.email, ...lifecycleDeliveryFilter(key) },
      { $set: { status: 'failed', last_error: 'This campaign is stopped for this contact.', lease_until: null, settled_at: now } },
    );
    cancelled = Number(result?.modifiedCount || 0);
  }
  clearLifecycleSnapshots();
  return res.json({ success: true, data: { hold: holds[action], cancelled } });
}

export async function adminLifecycleSentEmails(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const data = await lifecycleSentEmails(key, {
    page: parseInt(req.query.page, 10) || 1,
    limit: parseInt(req.query.limit || req.query.pageSize, 10) || 25,
    search: String(req.query.search || ''),
    status: String(req.query.status || 'all'),
    step: String(req.query.step || 'all'),
  });
  return res.json({ success: true, data });
}

export async function adminLifecycleAnalytics(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 30));
  const data = await lifecycleAnalytics(key, { days });
  return res.json({ success: true, data });
}

export async function adminLifecyclePause(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const current = await loadLifecycleConfig(key);
  if (current.status === 'stopped') return res.status(400).json({ success: false, message: 'Start this campaign again before pausing it.' });
  const saved = await writeLifecycleStatus(key, 'paused', actor(req));
  clearLifecycleSnapshots();
  return res.json({ success: true, data: saved });
}

export async function adminLifecycleResume(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const current = await loadLifecycleConfig(key);
  if (current.status === 'stopped') return res.status(400).json({ success: false, message: 'Start this campaign again before resuming it.' });
  const saved = await writeLifecycleStatus(key, 'live', actor(req));
  clearLifecycleSnapshots();
  return res.json({ success: true, data: saved });
}

export async function adminLifecycleStopPreview(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const pending = await pendingLifecycleCount(key);
  return res.json({ success: true, data: { pending } });
}

export async function adminLifecycleStop(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const pending = await pendingLifecycleCount(key);
  const cancelled = await cancelPendingLifecycleEmails(key, LIFECYCLE_ADMIN_NAMES[key] + ' was stopped.');
  const saved = await writeLifecycleStatus(key, 'stopped', actor(req));
  clearLifecycleSnapshots();
  return res.json({ success: true, data: { ...saved, pending, cancelled } });
}

export async function adminLifecycleStart(req, res) {
  const key = keyOf(req, res);
  if (!key) return undefined;
  const saved = await writeLifecycleStatus(key, 'live', actor(req));
  clearLifecycleSnapshots();
  return res.json({ success: true, data: saved });
}
