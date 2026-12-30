import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { campaignByKey, newBatchCampaign, resolveCampaign } from '../../services/campaign/campaignCatalog.js';
import { WEEKLY_TIMEZONES, loadWeeklySchedule, sanitizeWeeklySchedule, saveWeeklySchedule } from '../../services/campaign/weeklySchedule.js';
import { campaignNotFound } from './helpers.js';
import CampaignLifecycleConfig from '../../models/CampaignLifecycleConfig.js';
import { writeLifecycleStatus } from '../../services/campaign/lifecycleAdmin/lifecycleControl.js';

function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function scheduleView(release) {
  const plan = release?.schedule || {};
  return {
    enabled: Boolean(plan.enabled),
    mode: plan.mode === 'weekly' ? 'weekly' : 'once',
    send_at: plan.send_at || null,
    weekday: Number.isInteger(plan.weekday) ? plan.weekday : 1,
    hour: Number.isInteger(plan.hour) ? plan.hour : 10,
    minute: Number.isInteger(plan.minute) ? plan.minute : 0,
    timezone: plan.timezone || 'America/Toronto',
    last_run_at: release?.schedule_last_run_at || null,
    done: Boolean(release?.schedule_done),
  };
}

export async function adminGetWeeklySchedule(_req, res) {
  const schedule = await loadWeeklySchedule();
  return res.json({ success: true, data: { ...schedule, timezones: WEEKLY_TIMEZONES } });
}

export async function adminSaveWeeklySchedule(req, res) {
  const current = await loadWeeklySchedule();
  const { next, errors } = sanitizeWeeklySchedule(req.body || {}, current);
  if (errors.length) return res.status(400).json({ success: false, message: errors[0], data: { errors } });
  const actor = req.admin?.email || req.user?.email || '';
  const saved = await saveWeeklySchedule(next, actor);
  if (!current.enabled && next.enabled) {
    const config = await CampaignLifecycleConfig.findOne({ key: 'weekly_marketing' }).select('status').lean();
    if (config?.status === 'paused') await writeLifecycleStatus('weekly_marketing', 'live', actor);
  }
  return res.json({ success: true, data: { ...saved, timezones: WEEKLY_TIMEZONES } });
}

export async function adminGetCampaignSchedule(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const release = await CampaignRelease.findOne({ key: campaign.key }).lean();
  return res.json({ success: true, data: { key: campaign.key, status: release?.status || 'draft', ended: Boolean(release?.ended), schedule: scheduleView(release), timezones: WEEKLY_TIMEZONES } });
}

export async function adminSaveCampaignSchedule(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const body = req.body || {};
  const mode = body.mode === 'weekly' ? 'weekly' : 'once';
  const enabled = body.enabled === true;
  const timezone = typeof body.timezone === 'string' && validZone(body.timezone) ? body.timezone : 'America/Toronto';
  const plan = { enabled, mode, timezone, send_at: null, weekday: 1, hour: 10, minute: 0 };
  if (mode === 'once') {
    if (body.send_at) {
      const at = new Date(body.send_at);
      if (Number.isNaN(at.getTime())) return res.status(400).json({ success: false, message: 'Choose a valid date and time.' });
      plan.send_at = at;
    }
    if (enabled && !plan.send_at) return res.status(400).json({ success: false, message: 'Choose when this campaign should launch.' });
  } else {
    const weekday = Number(body.weekday);
    const hour = Number(body.hour);
    const minute = Number(body.minute ?? 0);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return res.status(400).json({ success: false, message: 'Choose a day of the week.' });
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return res.status(400).json({ success: false, message: 'Choose a valid time.' });
    plan.weekday = weekday;
    plan.hour = hour;
    plan.minute = minute;
  }
  const release = await CampaignRelease.findOneAndUpdate(
    { key: campaign.key },
    { $set: { schedule: plan, schedule_done: false }, $setOnInsert: { key: campaign.key, status: 'draft' } },
    { upsert: true, new: true },
  );
  return res.json({ success: true, data: { key: campaign.key, schedule: scheduleView(release) } });
}

export async function adminDuplicateCampaign(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const source = await CampaignRelease.findOne({ key: campaign.key }).lean();
  const requested = String(req.body?.name || '').trim().slice(0, 80);
  const baseName = campaign.name || campaignByKey(campaign.key)?.key || campaign.key;
  const name = requested || `Copy of ${baseName}`.slice(0, 80);
  let created = null;
  for (let attempt = 0; attempt < 3 && !created; attempt += 1) {
    const draft = newBatchCampaign('dup', campaign.role, name);
    try {
      created = await CampaignRelease.create({
        ...draft,
        status: 'draft',
        paused: false,
        ended: false,
        duplicated_from: campaign.key,
        ...(source?.schedule ? { schedule: { ...source.schedule, enabled: false } } : {}),
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  if (!created) return res.status(409).json({ success: false, message: 'Could not create the copy. Try again.' });
  const own = await CampaignTemplate.find({ campaign_key: campaign.key }).lean();
  const inherited = !own.length && campaign.base_key ? await CampaignTemplate.find({ campaign_key: campaign.base_key }).lean() : [];
  const templates = own.length ? own : inherited;
  if (templates.length) {
    await CampaignTemplate.insertMany(templates.map((row) => ({
      campaign_key: created.key,
      step_id: row.step_id,
      variant: row.variant || '',
      revision: row.revision || 1,
      status: row.status,
      subject: row.subject || '',
      preheader: row.preheader || '',
      body: row.body || '',
      cta: row.cta || '',
      style: row.style || {},
    })), { ordered: false });
  }
  return res.json({
    success: true,
    data: {
      key: created.key,
      name: created.name,
      role: created.role,
      status: 'draft',
      import_batch: created.import_batch,
      duplicated_from: campaign.key,
      templates_copied: templates.length,
    },
  });
}
