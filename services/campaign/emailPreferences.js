import EmailPreference from '../../models/EmailPreference.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import { isSuppressed } from './campaignLedger.js';

export const PREFERENCE_CATEGORIES = ['weekly', 'promotional', 'behavioral'];

export const PREFERENCE_LABELS = {
  weekly: ['Weekly intelligence and product updates', 'Nesti Intelligence, Discover Nesti and Growth & Opportunities emails, plus product news.'],
  promotional: ['Promotional offers', 'Membership comparisons, annual savings and campaign offers.'],
  behavioral: ['Activity reminders', 'Trial, onboarding and account activity reminders.'],
};

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

export async function readEmailPreferences(email) {
  const address = normal(email);
  const suppressed = await isSuppressed(address);
  const row = address && EmailPreference.db?.readyState === 1
    ? await EmailPreference.findOne({ email: address }).lean().catch(() => null)
    : null;
  const unsubscribed = Boolean(suppressed || row?.unsubscribed_all);
  return {
    weekly: unsubscribed ? false : row?.weekly !== false,
    promotional: unsubscribed ? false : row?.promotional !== false,
    behavioral: unsubscribed ? false : row?.behavioral !== false,
    unsubscribed_all: unsubscribed,
  };
}

export async function preferenceAllows(email, category) {
  const address = normal(email);
  if (!address) return false;
  if (await isSuppressed(address)) return false;
  if (!PREFERENCE_CATEGORIES.includes(category) || EmailPreference.db?.readyState !== 1) return true;
  const row = await EmailPreference.findOne({ email: address }).lean().catch(() => null);
  if (!row) return true;
  if (row.unsubscribed_all) return false;
  return row[category] !== false;
}

export async function preferenceAllowsMany(emails, category) {
  const addresses = [...new Set((emails || []).map(normal).filter(Boolean))];
  const allowed = new Map(addresses.map((email) => [email, true]));
  if (!addresses.length) return allowed;
  const [suppressed, prefs] = await Promise.all([
    EmailSuppression.find({ email: { $in: addresses } }).select('email').lean(),
    PREFERENCE_CATEGORIES.includes(category) && EmailPreference.db?.readyState === 1
      ? EmailPreference.find({ email: { $in: addresses } }).lean().catch(() => [])
      : [],
  ]);
  const suppressedSet = new Set(suppressed.map((row) => normal(row.email)));
  const prefBy = new Map(prefs.map((row) => [normal(row.email), row]));
  for (const email of addresses) {
    if (suppressedSet.has(email)) {
      allowed.set(email, false);
      continue;
    }
    const row = prefBy.get(email);
    if (!row) continue;
    allowed.set(email, !row.unsubscribed_all && row[category] !== false);
  }
  return allowed;
}

export async function saveEmailPreferences(email, input = {}, source = 'preferences') {
  const address = normal(email);
  if (!address) return null;
  const patch = { updated_source: source };
  for (const category of PREFERENCE_CATEGORIES) {
    if (typeof input[category] === 'boolean') patch[category] = input[category];
  }
  if (typeof input.unsubscribed_all === 'boolean') patch.unsubscribed_all = input.unsubscribed_all;
  if (patch.unsubscribed_all === false) {
    for (const category of PREFERENCE_CATEGORIES) {
      if (patch[category] === undefined) patch[category] = true;
    }
  }
  await EmailPreference.findOneAndUpdate({ email: address }, { $set: { email: address, ...patch } }, { upsert: true });
  return readEmailPreferences(address);
}
