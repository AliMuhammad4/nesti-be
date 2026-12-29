import CampaignLifecycleConfig from '../../../models/CampaignLifecycleConfig.js';
import CampaignLifecycleHold from '../../../models/CampaignLifecycleHold.js';
import CampaignWeeklySchedule from '../../../models/CampaignWeeklySchedule.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import User from '../../../models/User.js';
import { hasPaidPlan } from '../campaignEligibility.js';
import { LIFECYCLE_GROUP_KEYS, LIFECYCLE_GROUP_NAMES, lifecycleStepsFor } from '../lifecycleTemplates.js';
import { lifecycleDeliveryKeyFilter } from '../deliveryKeyRange.js';

export const LIFECYCLE_ADMIN_KEYS = LIFECYCLE_GROUP_KEYS;
export const LIFECYCLE_ADMIN_NAMES = LIFECYCLE_GROUP_NAMES;

export function isLifecycleAdminKey(key) {
  return LIFECYCLE_ADMIN_KEYS.includes(String(key || ''));
}

const DELIVERY_PATTERNS = {
  trial_sequence: /^trial-(pro|client|ended|ending)-/,
  free_profile: /^onboarding:/,
  weekly_marketing: /^weekly:/,
  behavioral_automation: /^(behavior:|checkout-recovery:|inactive(-return)?:)/,
};

export function lifecycleDeliveryFilter(key) {
  return lifecycleDeliveryKeyFilter(key);
}

export function lifecycleGroupForDelivery(idempotencyKey) {
  const value = String(idempotencyKey || '');
  return LIFECYCLE_ADMIN_KEYS.find((key) => DELIVERY_PATTERNS[key]?.test(value)) || '';
}

export function lifecycleEventCampaignIds(key) {
  const k = String(key || '');
  if (k === 'trial_sequence') return ['trial_sequence'];
  if (k === 'free_profile') return ['free_profile'];
  if (k === 'weekly_marketing') return ['weekly_monday', 'weekly_wednesday', 'weekly_friday', 'weekly_founder', 'weekly_marketing'];
  if (k === 'behavioral_automation') return ['behavioral', 'checkout_recovery', 'behavioral_automation', 'inactive'];
  return [];
}

const LEGACY_TRIAL = { start: 'day0', ending: 'day3' };

export function lifecycleStepFromKey(key, idempotencyKey, eventStep = '') {
  const parts = String(idempotencyKey || '').split(':');
  const k = String(key || '');
  if (k === 'trial_sequence') {
    const raw = String(idempotencyKey || '');
    if (raw.startsWith('trial-ended-')) return 'day3';
    if (raw.startsWith('trial-ending-')) return 'day3';
    const m = raw.match(/^trial-(?:pro|client)-([a-z0-9]+)-/);
    const id = m ? m[1] : '';
    return LEGACY_TRIAL[id] || id;
  }
  if (k === 'free_profile') return parts[2] || '';
  if (k === 'weekly_marketing') {
    if (parts[1] === 'founder') return 'monthly_founder';
    return eventStep || (parts[1] ? 'weekly_' + parts[1] : '');
  }
  if (k === 'behavioral_automation') {
    if (parts[0] === 'checkout-recovery') return 'abandoned_checkout';
    if (parts[0] === 'inactive' || parts[0] === 'inactive-return') return 'inactive_14d';
    const text = String(parts[1] || eventStep || '').toLowerCase();
    if (text.includes('incomplete')) return 'incomplete_profile';
    if (text.includes('new_match')) return 'new_potential_match';
    if (text.includes('approaching')) return 'approaching_allowance';
    if (text.includes('allowance') || text.includes('limit')) return 'limit_reached';
    if (text.includes('storefront')) return 'storefront_viewed';
    if (text.includes('ravi')) return 'frequent_ravi';
    if (text.includes('30')) return 'inactive_30d';
    if (text.includes('14') || text.includes('inactive')) return 'inactive_14d';
    if (text.includes('cancel')) return 'subscription_cancellation';
    return text;
  }
  return '';
}

export function lifecycleStepLabel(key, stepId) {
  const step = lifecycleStepsFor(key).find((s) => s.id === stepId);
  if (step) return step.timing || step.id;
  if (String(stepId || '').startsWith('weekly_')) {
    const day = String(stepId).slice(7);
    const name = day ? day.charAt(0).toUpperCase() + day.slice(1) : 'Weekly';
    return `${name} (earlier sends, week not recorded)`;
  }
  return String(stepId || '').replaceAll('_', ' ') || 'Email';
}

function ignoreUnlessStrict(strict) {
  return (error) => {
    if (strict) throw error;
    return null;
  };
}

async function weeklyEnabled(strict) {
  if (CampaignWeeklySchedule.db?.readyState !== 1) return true;
  const saved = await CampaignWeeklySchedule.findOne({ key: 'weekly' }).select('enabled').lean().catch(ignoreUnlessStrict(strict));
  return saved?.enabled !== false;
}

export async function loadLifecycleConfig(key, { strict = false } = {}) {
  const doc = CampaignLifecycleConfig.db?.readyState === 1
    ? await CampaignLifecycleConfig.findOne({ key }).lean().catch(ignoreUnlessStrict(strict))
    : null;
  let status = doc?.status || 'live';
  if (key === 'weekly_marketing' && status === 'live' && !(await weeklyEnabled(strict))) status = 'paused';
  const validSteps = new Set(lifecycleStepsFor(key).map((s) => s.id));
  return {
    key,
    name: LIFECYCLE_ADMIN_NAMES[key] || key,
    status,
    enabled: status === 'live',
    disabled_steps: (doc?.disabled_steps || []).filter((id) => validSteps.has(id)),
    updated_at: doc?.updatedAt || null,
    updated_by: doc?.updated_by || '',
  };
}

export async function writeLifecycleStatus(key, status, updatedBy = '') {
  await CampaignLifecycleConfig.findOneAndUpdate(
    { key },
    { $set: { status, updated_by: String(updatedBy || '') } },
    { upsert: true },
  );
  if (key === 'weekly_marketing') {
    await CampaignWeeklySchedule.findOneAndUpdate(
      { key: 'weekly' },
      { $set: { enabled: status === 'live' }, $setOnInsert: { calendar_start: new Date() } },
      { upsert: true },
    );
  }
  return loadLifecycleConfig(key);
}

export async function saveLifecycleSteps(key, disabledSteps, updatedBy = '') {
  const validSteps = new Set(lifecycleStepsFor(key).map((s) => s.id));
  const list = [...new Set((Array.isArray(disabledSteps) ? disabledSteps : []).map(String).filter((id) => validSteps.has(id)))];
  await CampaignLifecycleConfig.findOneAndUpdate(
    { key },
    { $set: { disabled_steps: list, updated_by: String(updatedBy || '') }, $setOnInsert: { status: 'live' } },
    { upsert: true },
  );
  return loadLifecycleConfig(key);
}

export async function pendingLifecycleCount(key) {
  return EmailDelivery.countDocuments({ source: 'campaign_journey', status: { $in: ['queued', 'sending'] }, ...lifecycleDeliveryFilter(key) });
}

export async function cancelPendingLifecycleEmails(key, reason, now = new Date()) {
  const result = await EmailDelivery.updateMany(
    { source: 'campaign_journey', status: 'queued', ...lifecycleDeliveryFilter(key) },
    { $set: { status: 'failed', last_error: reason, lease_until: null, settled_at: now } },
  );
  return Number(result?.modifiedCount || 0);
}

export async function lifecycleStepDisabled(key, stepId) {
  try {
    if (!isLifecycleAdminKey(key) || !stepId || CampaignLifecycleConfig.db?.readyState !== 1) return false;
    const cfg = await loadLifecycleConfig(key);
    return cfg.disabled_steps.includes(stepId);
  } catch {
    return false;
  }
}

export async function lifecycleSendAllowed(key, { userId = null, email = '', stepId = '' } = {}) {
  try {
    if (!isLifecycleAdminKey(key) || CampaignLifecycleConfig.db?.readyState !== 1) return true;
    const cfg = await loadLifecycleConfig(key, { strict: true });
    if (cfg.status !== 'live') return false;
    if (stepId && cfg.disabled_steps.includes(stepId)) return false;
    const address = String(email || '').trim().toLowerCase();
    const contactKeys = [userId ? String(userId) : '', address].filter(Boolean);
    if (!contactKeys.length) return true;
    const held = await CampaignLifecycleHold.exists({
      campaign_key: key,
      hold: { $in: ['paused', 'stopped'] },
      $or: [{ contact_key: { $in: contactKeys } }, ...(address ? [{ email: address }] : [])],
    });
    return !held;
  } catch {
    return false;
  }
}

export async function lifecycleDispatchState(delivery) {
  const idempotencyKey = String(delivery?.idempotency_key || '');
  const key = /^inactive(-return)?:/.test(idempotencyKey) ? 'behavioral_automation' : lifecycleGroupForDelivery(idempotencyKey);
  if (!key || CampaignLifecycleConfig.db?.readyState !== 1) return '';
  try {
    const cfg = await loadLifecycleConfig(key, { strict: true });
    if (cfg.status !== 'live') return cfg.status;
    const email = String(delivery.recipient || '').trim().toLowerCase();
    if (!email) return '';
    if (key === 'trial_sequence' || key === 'free_profile') {
      const account = await User.findOne({ email }).select('_id').lean();
      if (account && await hasPaidPlan(account._id)) return 'converted';
    }
    const row = await CampaignLifecycleHold.findOne({
      campaign_key: key,
      hold: { $in: ['paused', 'stopped'] },
      $or: [{ email }, { contact_key: email }],
    }).select('hold').lean();
    return row?.hold || '';
  } catch {
    return 'paused';
  }
}
