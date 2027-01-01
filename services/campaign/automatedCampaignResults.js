import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { campaignForecast, clickedBeforeSignup, netCents } from './campaignStats.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function kindOf(row) {
  return row.revenue_kind || (row.billing_reason === 'subscription_cycle' ? 'renewal' : 'first');
}

/**
 * Real signup, trial, customer and revenue results for the automated campaigns
 * (trial, free profile, weekly, behavioral) and subscription renewal.
 */
export async function automatedCampaignResults(keys, { start = null, end = null, now = new Date() } = {}) {
  const out = new Map();
  if (!keys.length) return out;
  const paidRange = start || end ? { paid_at: { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) } } : {};
  const [payments, signups] = await Promise.all([
    SubscriptionPayment.find({ campaign_id: { $in: keys }, purchase_type: { $ne: 'storefront_template' }, ...paidRange })
      .select('campaign_id user_id amount_cents refunded_cents disputed_cents revenue_kind billing_reason paid_at')
      .lean(),
    User.find({ 'acquisition.campaign_id': { $in: keys } }).select('email acquisition.campaign_id createdAt client_trial_started_at').lean(),
  ]);
  const emails = [...new Set(signups.map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
  const clicks = emails.length
    ? await CampaignEvent.find({ email: { $in: emails }, kind: 'clicked', campaign_id: { $in: keys } }).select('campaign_id email occurred_at createdAt').lean()
    : [];
  const created = new Map(signups.map((row) => [String(row._id), row.createdAt ? new Date(row.createdAt).getTime() : 0]));
  const candidates = signups.map((row) => ({ campaign_id: row.acquisition.campaign_id, email: String(row.email || '').toLowerCase(), user_id: String(row._id) }));
  const credited = clickedBeforeSignup(candidates, clicks, created).filter((row) => {
    const at = created.get(row.user_id) || 0;
    return (!start || at >= start.getTime()) && (!end || at <= end.getTime());
  });
  const signupIds = [...new Set(credited.map((row) => row.user_id))];
  const [proSubs, clientSubs, forecast] = await Promise.all([
    signupIds.length ? Subscription.find({ user_id: { $in: signupIds } }).select('user_id status trial_start').lean() : [],
    signupIds.length ? ClientSubscription.find({ user_id: { $in: signupIds } }).select('user_id status').lean() : [],
    campaignForecast(keys, payments, now),
  ]);
  const trialUsers = new Set([
    ...signups.filter((row) => row.client_trial_started_at).map((row) => String(row._id)),
    ...proSubs.filter((row) => row.trial_start || ['free_trial', 'trialing'].includes(String(row.status))).map((row) => String(row.user_id)),
    ...clientSubs.filter((row) => row.status === 'trialing').map((row) => String(row.user_id)),
  ]);
  for (const key of keys) {
    const rows = payments.filter((row) => row.campaign_id === key && Number(row.amount_cents || 0) > 0);
    const sum = (kind) => rows.filter((row) => !kind || kindOf(row) === kind).reduce((total, row) => total + netCents(row), 0);
    const mine = credited.filter((row) => row.campaign_id === key);
    const trials = new Set(mine.filter((row) => trialUsers.has(row.user_id)).map((row) => row.user_id));
    for (const row of payments) if (row.campaign_id === key && !(Number(row.amount_cents || 0) > 0) && row.user_id) trials.add(String(row.user_id));
    const money = forecast.get(key) || {};
    out.set(key, {
      signups: new Set(mine.map((row) => row.email)).size,
      trials: trials.size,
      conversions: new Set(rows.filter((row) => kindOf(row) === 'first').map((row) => String(row.user_id || row._id))).size,
      new_customers: new Set(rows.filter((row) => kindOf(row) === 'first').map((row) => String(row.user_id || row._id))).size,
      renewals: new Set(rows.filter((row) => kindOf(row) === 'renewal').map((row) => String(row.user_id || row._id))).size,
      subscription_upgrades: rows.filter((row) => kindOf(row) === 'upgrade').length,
      revenue_cents: sum(),
      first_revenue_cents: sum('first'),
      renewal_revenue_cents: sum('renewal'),
      upgrade_revenue_cents: sum('upgrade'),
      refunded_cents: rows.reduce((total, row) => total + Number(row.refunded_cents || 0) + Number(row.disputed_cents || 0), 0),
      mrr_cents: money.mrr_cents || 0,
      expected_earnings_cents: money.expected_cents || 0,
      possible_earnings_cents: money.possible_cents || 0,
    });
  }
  return out;
}

export function rangeFromQuery({ days = 30, startDate = null, endDate = null, allTime = false } = {}, now = new Date()) {
  if (allTime && !startDate && !endDate) return { start: null, end: null };
  const end = endDate ? new Date(endDate) : now;
  const start = startDate ? new Date(startDate) : new Date(end.getTime() - (Math.max(1, Number(days) || 30) - 1) * DAY_MS);
  if (!startDate) start.setUTCHours(0, 0, 0, 0);
  return { start, end };
}
