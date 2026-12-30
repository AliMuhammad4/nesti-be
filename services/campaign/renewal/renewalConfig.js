import CampaignRenewalConfig from '../../../models/CampaignRenewalConfig.js';
import { DEFAULT_TRIAL_WINBACK_DAYS, RENEWAL_CAMPAIGN_KEY } from './renewalConstants.js';

export function trialWinbackDays(cfg = {}) {
  const days = parseInt(cfg?.trial_winback_days, 10);
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_TRIAL_WINBACK_DAYS;
}

export function renewalStatusOf(cfg) {
  if (cfg?.status === 'stopped' || cfg?.status === 'paused' || cfg?.status === 'live') return cfg.status;
  return cfg?.enabled === false ? 'paused' : 'live';
}

export function reminderSwitches(cfg = {}) {
  const days = Array.isArray(cfg.reminder_days) ? cfg.reminder_days.map((day) => Number(day)) : [7, 1];
  const seven = cfg.reminder_7d_enabled === undefined ? days.includes(7) : Boolean(cfg.reminder_7d_enabled);
  const one = cfg.reminder_1d_enabled === undefined ? days.includes(1) : Boolean(cfg.reminder_1d_enabled);
  if (Array.isArray(cfg.reminder_days) && cfg.reminder_days.length === 0 && cfg.reminder_7d_enabled === undefined && cfg.reminder_1d_enabled === undefined) {
    return { seven: false, one: false };
  }
  return { seven, one };
}

export function normalizeRenewalConfig(doc) {
  const status = renewalStatusOf(doc || { enabled: true });
  const switches = reminderSwitches(doc || {});
  const reminderDays = [switches.seven ? 7 : null, switches.one ? 1 : null].filter(Boolean);
  return {
    key: RENEWAL_CAMPAIGN_KEY,
    enabled: status === 'live',
    status,
    reminder_days: reminderDays,
    reminder_7d_enabled: switches.seven,
    reminder_1d_enabled: switches.one,
    past_due_enabled: doc?.past_due_enabled !== false,
    cancellation_feedback_enabled: doc?.cancellation_feedback_enabled !== false,
    winback_enabled: doc?.winback_enabled !== false,
    winback_days: Number(doc?.winback_days || 14),
    trial_winback_enabled: doc?.trial_winback_enabled !== false,
    trial_winback_days: trialWinbackDays(doc || {}),
    trial_cutoff: doc?.trial_cutoff || null,
    pro_upgrades_enabled: doc?.pro_upgrades_enabled !== false,
    client_upgrades_enabled: doc?.client_upgrades_enabled !== false,
    trigger_cutoff: doc?.trigger_cutoff || null,
    last_run_at: doc?.last_run_at || null,
    updated_by: doc?.updated_by || '',
  };
}

const RENEWAL_CONFIG_MS = 15 * 1000;
let renewalConfigCache = null;

export function clearRenewalConfigCache() {
  renewalConfigCache = null;
}

export async function loadRenewalConfig() {
  if (renewalConfigCache && Date.now() - renewalConfigCache.at < RENEWAL_CONFIG_MS) return renewalConfigCache.value;
  const value = readRenewalConfig();
  renewalConfigCache = { at: Date.now(), value };
  value.catch(() => {
    renewalConfigCache = null;
  });
  return value;
}

async function readRenewalConfig() {
  let doc = await CampaignRenewalConfig.findOne({ key: RENEWAL_CAMPAIGN_KEY }).lean();
  if (!doc?.trial_cutoff) {
    doc = await CampaignRenewalConfig.findOneAndUpdate(
      { key: RENEWAL_CAMPAIGN_KEY, $or: [{ trial_cutoff: null }, { trial_cutoff: { $exists: false } }] },
      { $set: { trial_cutoff: new Date() } },
      { upsert: !doc, new: true },
    ).lean().catch(() => null) || await CampaignRenewalConfig.findOne({ key: RENEWAL_CAMPAIGN_KEY }).lean();
  }
  return normalizeRenewalConfig(doc);
}

export async function saveRenewalConfig(patch = {}, updatedBy = '') {
  const current = await loadRenewalConfig();
  const seven = patch.reminder_7d_enabled === undefined
    ? (Array.isArray(patch.reminder_days) ? patch.reminder_days.map(Number).includes(7) : current.reminder_7d_enabled)
    : Boolean(patch.reminder_7d_enabled);
  const one = patch.reminder_1d_enabled === undefined
    ? (Array.isArray(patch.reminder_days) ? patch.reminder_days.map(Number).includes(1) : current.reminder_1d_enabled)
    : Boolean(patch.reminder_1d_enabled);
  const next = {
    enabled: current.status === 'live',
    status: current.status,
    reminder_7d_enabled: seven,
    reminder_1d_enabled: one,
    reminder_days: [seven ? 7 : null, one ? 1 : null].filter(Boolean),
    past_due_enabled: patch.past_due_enabled === undefined ? Boolean(current.past_due_enabled) : Boolean(patch.past_due_enabled),
    cancellation_feedback_enabled: patch.cancellation_feedback_enabled === undefined ? Boolean(current.cancellation_feedback_enabled) : Boolean(patch.cancellation_feedback_enabled),
    winback_enabled: patch.winback_enabled === undefined ? Boolean(current.winback_enabled) : Boolean(patch.winback_enabled),
    winback_days: patch.winback_days === undefined ? Number(current.winback_days || 14) : Math.max(3, Math.min(60, parseInt(patch.winback_days, 10) || 14)),
    trial_winback_enabled: patch.trial_winback_enabled === undefined ? Boolean(current.trial_winback_enabled) : Boolean(patch.trial_winback_enabled),
    trial_winback_days: patch.trial_winback_days === undefined ? trialWinbackDays(current) : Math.max(1, Math.min(30, parseInt(patch.trial_winback_days, 10) || 3)),
    trial_cutoff: current.trial_cutoff,
    pro_upgrades_enabled: patch.pro_upgrades_enabled === undefined ? Boolean(current.pro_upgrades_enabled) : Boolean(patch.pro_upgrades_enabled),
    client_upgrades_enabled: patch.client_upgrades_enabled === undefined ? Boolean(current.client_upgrades_enabled) : Boolean(patch.client_upgrades_enabled),
    trigger_cutoff: current.trigger_cutoff,
    last_run_at: current.last_run_at,
    updated_by: String(updatedBy || ''),
  };
  const saved = await CampaignRenewalConfig.findOneAndUpdate(
    { key: RENEWAL_CAMPAIGN_KEY },
    { $set: next },
    { upsert: true, new: true },
  ).lean();
  clearRenewalConfigCache();
  return normalizeRenewalConfig(saved);
}

export async function writeRenewalStatus(status, updatedBy, extra = {}) {
  const current = await loadRenewalConfig();
  const saved = await CampaignRenewalConfig.findOneAndUpdate(
    { key: RENEWAL_CAMPAIGN_KEY },
    {
      $set: {
        status,
        enabled: status === 'live',
        reminder_days: current.reminder_days,
        reminder_7d_enabled: current.reminder_7d_enabled,
        reminder_1d_enabled: current.reminder_1d_enabled,
        past_due_enabled: current.past_due_enabled,
        cancellation_feedback_enabled: current.cancellation_feedback_enabled,
        winback_enabled: current.winback_enabled,
        winback_days: current.winback_days,
        trial_winback_enabled: current.trial_winback_enabled,
        trial_winback_days: current.trial_winback_days,
        pro_upgrades_enabled: current.pro_upgrades_enabled,
        client_upgrades_enabled: current.client_upgrades_enabled,
        updated_by: String(updatedBy || ''),
        ...extra,
      },
    },
    { upsert: true, new: true },
  ).lean();
  clearRenewalConfigCache();
  return normalizeRenewalConfig(saved);
}
