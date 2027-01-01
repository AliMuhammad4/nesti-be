import User from '../../models/User.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import { allCampaigns } from '../../services/campaign/campaignCatalog.js';
import { campaignForecast, clickedBeforeSignup, emailedNoClickPeople, netCents } from '../../services/campaign/campaignStats.js';
import { rangeFromQuery } from '../../services/campaign/automatedCampaignResults.js';
import { LIFECYCLE_GROUP_KEYS } from '../../services/campaign/lifecycleTemplates.js';

const METRICS = ['signups', 'trials', 'new_customers', 'renewals', 'upgrades', 'revenue', 'emailed_no_click', 'expected', 'possible'];
const AUTOMATED = [...LIFECYCLE_GROUP_KEYS, 'subscription_renewal'];

function kindOf(row) {
  return row.revenue_kind || (row.billing_reason === 'subscription_cycle' ? 'renewal' : 'first');
}

/** The people behind one campaign result number. */
export async function adminCampaignPeople(req, res) {
  const metric = METRICS.includes(String(req.query.metric)) ? String(req.query.metric) : '';
  if (!metric) return res.status(400).json({ success: false, message: 'Choose which number to open.' });
  const known = await allCampaigns();
  const requested = String(req.params.key || '');
  const roleKeys = known.filter((item) => item.role === requested).map((item) => item.key);
  const keys = requested === 'all'
    ? [...known.map((item) => item.key), ...AUTOMATED]
    : (known.some((item) => item.key === requested) || AUTOMATED.includes(requested) ? [requested] : roleKeys);
  if (!keys.length) return res.status(404).json({ success: false, message: 'Campaign not found.' });
  const ranged = Boolean(req.query.days || req.query.start_date || req.query.end_date);
  const { start, end } = ranged ? rangeFromQuery({ days: req.query.days, startDate: req.query.start_date || null, endDate: req.query.end_date || null }) : { start: null, end: null };
  const inRange = (field) => (start || end ? { [field]: { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) } } : {});
  let people = [];

  if (metric === 'signups' || metric === 'trials') {
    const users = await User.find({ 'acquisition.campaign_id': { $in: keys } }).select('email first_name last_name acquisition.campaign_id createdAt client_trial_started_at').lean();
    const emails = users.map((row) => String(row.email || '').toLowerCase());
    const clicks = emails.length ? await CampaignEvent.find({ email: { $in: emails }, kind: 'clicked', campaign_id: { $in: keys } }).select('campaign_id email occurred_at createdAt').lean() : [];
    const created = new Map(users.map((row) => [String(row._id), row.createdAt ? new Date(row.createdAt).getTime() : 0]));
    const credited = clickedBeforeSignup(users.map((row) => ({ campaign_id: row.acquisition.campaign_id, email: String(row.email || '').toLowerCase(), user_id: String(row._id) })), clicks, created)
      .filter((row) => !start || ((created.get(row.user_id) || 0) >= start.getTime() && (created.get(row.user_id) || 0) <= end.getTime()));
    const byId = new Map(users.map((row) => [String(row._id), row]));
    people = credited
      .filter((row) => metric === 'signups' || byId.get(row.user_id)?.client_trial_started_at)
      .map((row) => ({ email: row.email, name: [byId.get(row.user_id)?.first_name, byId.get(row.user_id)?.last_name].filter(Boolean).join(' '), campaign_id: row.campaign_id, at: byId.get(row.user_id)?.createdAt || null }));
  } else if (metric === 'emailed_no_click') {
    people = await emailedNoClickPeople(keys, { start, end });
  } else if (metric === 'expected' || metric === 'possible') {
    const forecast = await campaignForecast(keys);
    for (const key of keys) {
      const entry = forecast.get(key);
      for (const row of (metric === 'expected' ? entry?.expected_people : entry?.possible_people) || []) people.push({ ...row, campaign_id: key, at: row.due_at });
    }
  } else {
    const kind = { new_customers: 'first', renewals: 'renewal', upgrades: 'upgrade' }[metric] || '';
    const rows = await SubscriptionPayment.find({ campaign_id: { $in: keys }, amount_cents: { $gt: 0 }, purchase_type: { $ne: 'storefront_template' }, ...inRange('paid_at') })
      .sort({ paid_at: -1 })
      .limit(1000)
      .lean();
    const userIds = [...new Set(rows.map((row) => String(row.user_id || '')).filter(Boolean))];
    const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select('email first_name last_name').lean() : [];
    const byId = new Map(users.map((row) => [String(row._id), row]));
    people = rows.filter((row) => !kind || kindOf(row) === kind).map((row) => {
      const user = byId.get(String(row.user_id || ''));
      return {
        email: user?.email || '',
        name: [user?.first_name, user?.last_name].filter(Boolean).join(' '),
        campaign_id: row.campaign_id,
        plan: row.plan_key,
        amount_cents: netCents(row),
        refunded_cents: Number(row.refunded_cents || 0) + Number(row.disputed_cents || 0),
        at: row.paid_at,
      };
    });
  }
  return res.json({ success: true, data: { metric, campaign: requested, people: people.slice(0, 500), total: people.length } });
}
