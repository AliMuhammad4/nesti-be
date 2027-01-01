import CampaignEvent from '../../models/CampaignEvent.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import User from '../../models/User.js';
import { monthlyMrrCentsForProfessionalSub } from '../billing/plans.js';
import { canonicalClientTier, monthlyMrrCentsForClientSub } from '../client/plans.js';
import { allCampaigns, stepsFor } from './campaignCatalog.js';
import { parseCampaignDeliveryKey } from './campaignCore.js';
import { campaignDeliveryKeyFilter } from './deliveryKeyRange.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SETTLED_MS = 2 * DAY_MS;
const MIN_VARIANT_SAMPLE = 100;
const ROLE_LABELS = { agent: 'Agents', mortgage_broker: 'Mortgage Brokers', lawyer: 'Lawyers', client: 'Clients' };
const RENEWAL_KEY = 'subscription_renewal';

/** People who were emailed by these campaigns and never clicked. Unique by email. */
export async function emailedNoClickPeople(keys, { start = null, end = null } = {}) {
  const inRange = start || end ? { createdAt: { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) } } : {};
  const [sent, clicked] = await Promise.all([
    CampaignEvent.find({ campaign_id: { $in: keys }, kind: 'sent', ...inRange }).select('email campaign_id createdAt').lean(),
    CampaignEvent.distinct('email', { campaign_id: { $in: keys }, kind: 'clicked' }),
  ]);
  const clickers = new Set(clicked.map((email) => String(email || '').toLowerCase()));
  const seen = new Set();
  const people = [];
  for (const row of sent) {
    const email = String(row.email || '').toLowerCase();
    if (!email || clickers.has(email) || seen.has(email)) continue;
    seen.add(email);
    people.push({ email, campaign_id: row.campaign_id, at: row.createdAt });
  }
  if (!sent.length) {
    const enrolled = await EmailCampaignEnrollment.find({ campaign_key: { $in: keys } }).select('email campaign_key').lean();
    for (const row of enrolled) {
      const email = String(row.email || '').toLowerCase();
      if (!email || clickers.has(email) || seen.has(email)) continue;
      seen.add(email);
      people.push({ email, campaign_id: row.campaign_key, at: null });
    }
  }
  return people;
}

export function parseDeliveryKey(key) {
  const parsed = parseCampaignDeliveryKey(key);
  if (parsed) return parsed;
  const follow = /^click-followup:([^:]+):(.+)$/.exec(String(key || ''));
  if (!follow) return null;
  return { campaign_id: follow[1], step_id: 'followup', email: follow[2].toLowerCase(), variant: 'a', cycle: 0 };
}

function sendKey(campaignId, stepId, email, variant, cycle = 0) {
  return `${campaignId}|${stepId}|${String(email || '').toLowerCase()}|${variant || 'a'}|${Number(cycle) || 0}`;
}

function when(row) {
  return new Date(row.occurred_at || row.createdAt || 0);
}

function dayOf(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function rate(part, whole) {
  return whole ? part / whole : 0;
}

function skippedSend(send) {
  return /no longer|waited more than 14 days|not sent|skipped|replaced|unsubscribed|stopped|ended|no longer exists/i.test(String(send?.error || ''));
}

function resolveStatus(send, now) {
  if (send.bounced) return 'bounced';
  if (send.delivery === 'sent') return 'sent';
  if (send.delivery === 'failed' || send.delivery === 'uncertain') return 'failed';
  if (send.delivery === 'queued' || send.delivery === 'sending') return 'queued';
  if (send.sentEvent) return 'sent';
  if (send.failedEvent) return 'failed';
  if (send.queued_at && now - send.queued_at.getTime() > SETTLED_MS) return 'failed';
  return 'queued';
}

function positive(row) {
  return Number(row.amount_cents || 0) > 0;
}

/** Amount kept after refunds and open or lost disputes. */
export function netCents(row) {
  return Math.max(0, Number(row.amount_cents || 0) - Number(row.refunded_cents || 0) - Number(row.disputed_cents || 0));
}

const CREDIT_WINDOW_MS = 30 * DAY_MS;

/** Keep only signups whose address clicked that campaign in the 30 days before signing up. */
export function clickedBeforeSignup(signups, clicks, accountCreated) {
  const byPair = new Map();
  for (const click of clicks) {
    const pair = `${click.campaign_id}|${String(click.email || '').toLowerCase()}`;
    if (!byPair.has(pair)) byPair.set(pair, []);
    byPair.get(pair).push(new Date(click.occurred_at || click.createdAt || 0).getTime());
  }
  return signups.filter((row) => {
    const at = accountCreated.get(String(row.user_id)) || 0;
    if (!at) return false;
    return (byPair.get(`${row.campaign_id}|${row.email}`) || []).some((time) => time <= at && at - time <= CREDIT_WINDOW_MS);
  });
}

function revenueKindOf(row) {
  if (!positive(row)) return 'trial';
  return row.revenue_kind || (row.billing_reason === 'subscription_cycle' ? 'renewal' : 'first');
}

function summarize(sends, events, payments, signups, enrollments, keys, trialUsers, extras = {}) {
  const inKeys = (id) => keys.includes(id);
  const list = sends.filter((send) => inKeys(send.campaign_id));
  const sent = list.filter((send) => send.status === 'sent');
  const recipients = new Set(sent.map((send) => send.email));
  const clicks = events.filter((row) => row.kind === 'clicked' && inKeys(row.campaign_id));
  const clickers = new Set(clicks.map((row) => row.email));
  const paidClickers = new Set(clicks.filter((row) => row.link === 'paid').map((row) => row.email));
  const visitors = new Set(events.filter((row) => row.kind === 'visited' && inKeys(row.campaign_id)).map((row) => row.email));
  const unsubscribed = new Set(events.filter((row) => row.kind === 'unsubscribed' && inKeys(row.campaign_id)).map((row) => row.email));
  const complained = new Set(events.filter((row) => row.kind === 'complained' && inKeys(row.campaign_id)).map((row) => row.email));
  const opened = new Set(events.filter((row) => row.kind === 'opened' && inKeys(row.campaign_id)).map((row) => row.email));
  const delivered = events.filter((row) => row.kind === 'delivered' && inKeys(row.campaign_id)).length;
  const scoped = payments.filter((row) => inKeys(row.campaign_id));
  const paid = scoped.filter(positive);
  const customers = new Set(paid.filter((row) => revenueKindOf(row) === 'first').map((row) => String(row.user_id || row._id)));
  const renewalCustomers = new Set(paid.filter((row) => revenueKindOf(row) === 'renewal').map((row) => String(row.user_id || row._id)));
  const joined = signups.filter((row) => inKeys(row.campaign_id));
  const signupEmails = new Set(joined.map((row) => row.email));
  const trials = new Set(joined.filter((row) => row.user_id && trialUsers.has(row.user_id)).map((row) => row.user_id));
  for (const row of scoped) if (!positive(row) && row.user_id) trials.add(String(row.user_id));
  const trialToPaid = new Set([...customers].filter((id) => trialUsers.has(id)));
  const freeProfileToPaid = new Set([...customers].filter((id) => !trialUsers.has(id)));
  const upgrades = paid.filter((row) => revenueKindOf(row) === 'upgrade').length;
  const emailedNoClick = [...recipients].filter((email) => !clickers.has(email)).length;
  const forecast = extras.forecastByCampaign
    ? keys.reduce((sum, key) => {
      const row = extras.forecastByCampaign.get(key) || {};
      return { expected: sum.expected + Number(row.expected_cents || 0), possible: sum.possible + Number(row.possible_cents || 0), mrr: sum.mrr + Number(row.mrr_cents || 0) };
    }, { expected: 0, possible: 0, mrr: 0 })
    : { expected: 0, possible: 0, mrr: 0 };
  const mrrByUser = extras.mrrByUser || new Map();
  const mrrCents = [...customers].reduce((sum, id) => sum + Number(mrrByUser.get(id) || 0), 0);
  const enrolled = (status) => enrollments.filter((row) => inKeys(row._id?.key) && (!status || row._id?.status === status)).reduce((sum, row) => sum + row.count, 0);
  const revenue = (kind) => paid.filter((row) => !kind || revenueKindOf(row) === kind).reduce((sum, row) => sum + netCents(row), 0);
  const gross = paid.reduce((sum, row) => sum + Number(row.amount_cents || 0), 0);
  const refunded = paid.reduce((sum, row) => sum + Number(row.refunded_cents || 0) + Number(row.disputed_cents || 0), 0);
  const ctaCounts = new Map();
  for (const row of clicks) {
    const label = String(row.link || 'primary').trim() || 'primary';
    ctaCounts.set(label, (ctaCounts.get(label) || 0) + 1);
  }
  const ctaPerformance = [...ctaCounts.entries()]
    .map(([cta, total]) => ({ cta, clicks: total, share: rate(total, clicks.length) }))
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, 10);

  return {
    sent: sent.length,
    recipients: recipients.size,
    queued: list.filter((send) => send.status === 'queued').length,
    failed: list.filter((send) => send.status === 'failed' && !skippedSend(send)).length,
    skipped: list.filter((send) => send.status === 'failed' && skippedSend(send)).length,
    bounced: list.filter((send) => send.status === 'bounced').length,
    delivered,
    delivery_rate: rate(delivered, sent.length),
    opened: opened.size,
    open_rate: rate(opened.size, recipients.size || sent.length),
    clicks: clicks.length,
    clickers: clickers.size,
    paid_clickers: paidClickers.size,
    visitors: visitors.size,
    click_rate: rate(clickers.size, recipients.size),
    cta_performance: ctaPerformance,
    unsubscribed: unsubscribed.size,
    unsubscribe_rate: rate(unsubscribed.size, recipients.size),
    complained: complained.size,
    complaint_rate: rate(complained.size, sent.length),
    signups: signupEmails.size,
    trials: trials.size,
    conversions: customers.size,
    new_customers: customers.size,
    renewals: renewalCustomers.size,
    emailed_no_click: emailedNoClick,
    conversion_rate: rate(customers.size, recipients.size),
    signup_conversion_rate: rate(customers.size, signupEmails.size),
    trial_to_paid_conversions: trialToPaid.size,
    free_profile_to_paid_conversions: freeProfileToPaid.size,
    abandoned_checkout_recoveries: Number(extras.abandonedCheckoutRecoveries || 0),
    subscription_upgrades: upgrades,
    payments: paid.length,
    revenue_cents: revenue(),
    gross_revenue_cents: gross,
    refunded_cents: refunded,
    first_revenue_cents: revenue('first'),
    renewal_revenue_cents: revenue('renewal'),
    upgrade_revenue_cents: revenue('upgrade'),
    mrr_cents: extras.forecastByCampaign ? forecast.mrr : mrrCents,
    expected_earnings_cents: forecast.expected,
    possible_earnings_cents: forecast.possible,
    contacts: enrolled(),
    active: enrolled('active'),
    paused: enrolled('paused'),
    completed: enrolled('completed'),
    stopped: enrolled('stopped'),
  };
}

function variantSide(sends, payments, signups, variant, stepId = '') {
  const match = (row) => (row.variant || 'a') === variant && (!stepId || row.step_id === stepId);
  const rows = sends.filter(match);
  const sentRows = rows.filter((send) => send.status === 'sent');
  const clickers = new Set(rows.filter((send) => send.clicks).map((send) => send.email));
  const joined = new Set(signups.filter((row) => row.variant && match(row)).map((row) => row.email));
  const paid = payments.filter((row) => positive(row) && row.variant && match(row));
  const customers = new Set(paid.map((row) => String(row.user_id || row._id)));
  return {
    sent: sentRows.length,
    clickers: clickers.size,
    click_rate: rate(clickers.size, sentRows.length),
    signups: joined.size,
    conversions: customers.size,
    conversion_rate: rate(customers.size, sentRows.length),
    revenue_cents: paid.reduce((sum, row) => sum + netCents(row), 0),
  };
}

const FORECAST_PAID = ['active', 'trialing', 'past_due'];

/**
 * Per campaign: monthly recurring revenue and expected earnings (renewals due in
 * the next 30 days, leaving out plans set to cancel), plus possible earnings from
 * open trials and checkouts. Possible earnings are never added to expected.
 */
export async function campaignForecast(ids, payments, now = new Date()) {
  const result = new Map(ids.map((id) => [id, { mrr_cents: 0, expected_cents: 0, possible_cents: 0, expected_people: [], possible_people: [] }]));
  if (!ids.length) return result;
  const firstPayments = await SubscriptionPayment.find({ amount_cents: { $gt: 0 }, revenue_kind: 'first', user_id: { $ne: null }, purchase_type: { $ne: 'storefront_template' } })
    .sort({ paid_at: 1 })
    .select('user_id campaign_id original_campaign_id')
    .lean();
  const campaignByUser = new Map();
  for (const row of firstPayments) {
    const uid = String(row.user_id);
    if (!campaignByUser.has(uid)) campaignByUser.set(uid, row.original_campaign_id || (row.campaign_id !== RENEWAL_KEY ? row.campaign_id : ''));
  }
  for (const row of payments) if (row.user_id && row.campaign_id && !campaignByUser.has(String(row.user_id))) campaignByUser.set(String(row.user_id), row.campaign_id);
  const userIds = [...campaignByUser.keys()].filter((uid) => ids.includes(campaignByUser.get(uid)));
  if (!userIds.length) return result;
  const horizon = new Date(now.getTime() + 30 * DAY_MS);
  const [proSubs, clientSubs, openCheckouts, users] = await Promise.all([
    Subscription.find({ user_id: { $in: userIds } }).select('user_id plan_key status billing_period current_period_end cancel_at_period_end trial_end').lean(),
    ClientSubscription.find({ user_id: { $in: userIds } }).select('user_id tier status billing_period current_period_end cancel_at_period_end').lean(),
    CheckoutIntent.find({ user_id: { $in: userIds }, status: 'open' }).select('user_id plan_key billing_period audience').lean(),
    User.find({ _id: { $in: userIds } }).select('email role client_trial_ends_at').lean(),
  ]);
  const emailByUser = new Map(users.map((user) => [String(user._id), String(user.email || '').toLowerCase()]));
  const add = (uid, field, cents, due = null) => {
    const entry = result.get(campaignByUser.get(uid));
    if (!entry || !(cents > 0)) return;
    entry[field] += cents;
    const list = field === 'expected_cents' ? entry.expected_people : field === 'possible_cents' ? entry.possible_people : null;
    if (list) list.push({ user_id: uid, email: emailByUser.get(uid) || '', amount_cents: cents, due_at: due });
  };
  const paidUsers = new Set();
  for (const sub of [...proSubs.map((row) => ({ ...row, monthly: monthlyMrrCentsForProfessionalSub(row), charge: String(row.billing_period) === 'year' ? monthlyMrrCentsForProfessionalSub(row) * 12 : monthlyMrrCentsForProfessionalSub(row) })),
    ...clientSubs.map((row) => ({ ...row, monthly: monthlyMrrCentsForClientSub(row), charge: ['year', 'yearly', 'annual'].includes(String(row.billing_period)) ? monthlyMrrCentsForClientSub(row) * 12 : monthlyMrrCentsForClientSub(row) }))]) {
    const uid = String(sub.user_id);
    if (sub.status === 'active') {
      const entry = result.get(campaignByUser.get(uid));
      if (entry) entry.mrr_cents += sub.monthly;
    }
    if (!FORECAST_PAID.includes(String(sub.status))) continue;
    paidUsers.add(uid);
    const due = sub.current_period_end ? new Date(sub.current_period_end) : null;
    if (due && due >= now && due <= horizon && !sub.cancel_at_period_end) add(uid, 'expected_cents', sub.charge, due);
    if (sub.status === 'trialing') add(uid, 'possible_cents', sub.charge, sub.trial_end || due);
  }
  for (const sub of proSubs) {
    const uid = String(sub.user_id);
    if (sub.status === 'free_trial' && sub.trial_end && new Date(sub.trial_end) >= now && !paidUsers.has(uid)) add(uid, 'possible_cents', monthlyMrrCentsForProfessionalSub(sub), sub.trial_end);
  }
  for (const user of users) {
    const uid = String(user._id);
    if (user.role === 'client' && user.client_trial_ends_at && new Date(user.client_trial_ends_at) >= now && !paidUsers.has(uid)) add(uid, 'possible_cents', monthlyMrrCentsForClientSub({ tier: 'essential', billing_period: 'month' }), user.client_trial_ends_at);
  }
  for (const intent of openCheckouts) {
    const uid = String(intent.user_id);
    if (paidUsers.has(uid)) continue;
    const monthly = intent.audience === 'client' ? monthlyMrrCentsForClientSub({ tier: intent.plan_key, billing_period: intent.billing_period }) : monthlyMrrCentsForProfessionalSub({ plan_key: intent.plan_key, billing_period: intent.billing_period });
    add(uid, 'possible_cents', String(intent.billing_period) === 'year' ? monthly * 12 : monthly, null);
  }
  return result;
}

function variantResult(sends, payments, signups, stepId = '') {
  const a = variantSide(sends, payments, signups, 'a', stepId);
  const b = variantSide(sends, payments, signups, 'b', stepId);
  const enough = Math.min(a.sent, b.sent) >= MIN_VARIANT_SAMPLE;
  let leader = '';
  if (enough) {
    if (a.conversion_rate !== b.conversion_rate) leader = a.conversion_rate > b.conversion_rate ? 'a' : 'b';
    else if (a.click_rate !== b.click_rate) leader = a.click_rate > b.click_rate ? 'a' : 'b';
  }
  return { a, b, enough, leader, min_sample: MIN_VARIANT_SAMPLE };
}

const STATS_CACHE_MS = 15 * 1000;
const statsCache = new Map();
const rawStatsCache = new Map();

export function clearCampaignStatsCache() {
  statsCache.clear();
  rawStatsCache.clear();
}

function holdStats(cache, cacheKey, value) {
  const entry = { at: Infinity, value };
  cache.set(cacheKey, entry);
  value.then(() => {
    entry.at = Date.now();
  }, () => {
    if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
  });
  return value;
}

function loadRawCampaignStats(ids, dateFilter) {
  const cacheKey = JSON.stringify({
    ids,
    createdAt: dateFilter('createdAt'),
    paidAt: dateFilter('paid_at'),
    updatedAt: dateFilter('updatedAt'),
  });
  const held = rawStatsCache.get(cacheKey);
  if (held && Date.now() - held.at < STATS_CACHE_MS) return held.value;
  const deliveryKeyFilter = campaignDeliveryKeyFilter(ids);
  const value = Promise.all([
    ids.length ? CampaignEvent.find({ campaign_id: { $in: ids }, ...dateFilter('createdAt') }).select('campaign_id step_id variant cycle email kind message_id occurred_at detail link createdAt').batchSize(5000).lean() : [],
    ids.length ? EmailDelivery.find({ ...deliveryKeyFilter, ...dateFilter('createdAt') }).select('idempotency_key status last_error provider_message_id createdAt updatedAt').batchSize(5000).lean() : [],
    ids.length ? SubscriptionPayment.find({ campaign_id: { $in: ids }, purchase_type: { $ne: 'storefront_template' }, ...dateFilter('paid_at') }).select('campaign_id step_id variant link user_id amount_cents refunded_cents disputed_cents billing_period billing_reason revenue_kind plan_key paid_at createdAt').lean() : [],
    ids.length ? User.find({ 'acquisition.campaign_id': { $in: ids } }).select('email role acquisition.campaign_id acquisition.step_id acquisition.variant client_trial_started_at createdAt').lean() : [],
    ids.length ? EmailCampaignEnrollment.find({ campaign_key: { $in: ids } }).select('campaign_key email user_id variant status createdAt').batchSize(5000).lean() : [],
    CheckoutIntent.countDocuments({ status: 'paid', 'recovery_sent.0': { $exists: true }, ...dateFilter('updatedAt') }),
  ]).then(([rawEvents, rawDeliveries, rawPayments, signups, contacts, recoveredCheckouts]) => ({
    rawEvents, rawDeliveries, rawPayments, signups, contacts, recoveredCheckouts,
  }));
  return holdStats(rawStatsCache, cacheKey, value);
}

function statsCacheKey(keys, options) {
  return JSON.stringify({
    keys: keys || [],
    historyLimit: options.historyLimit || 0,
    historyPage: options.historyPage || 1,
    historySearch: options.historySearch || '',
    historyEmails: options.historyEmails || [],
    historyStatus: options.historyStatus || 'all',
    days: options.days || 30,
    startDate: options.startDate || null,
    endDate: options.endDate || null,
    profession: options.profession || '',
    subscriptionTier: options.subscriptionTier || '',
    accountType: options.accountType || '',
    rangeTotals: Boolean(options.rangeTotals),
  });
}

export async function campaignStats(keys, options = {}) {
  const cacheKey = statsCacheKey(keys, options);
  const held = statsCache.get(cacheKey);
  if (held && Date.now() - held.at < STATS_CACHE_MS) return held.value;
  const value = buildCampaignStats(keys, options);
  return holdStats(statsCache, cacheKey, value);
}

async function buildCampaignStats(keys, {
  historyLimit = 0,
  historyPage = 1,
  historySearch = '',
  historyEmails = [],
  historyStatus = 'all',
  days = 30,
  now = new Date(),
  known: knownList = null,
  startDate = null,
  endDate = null,
  profession = '',
  subscriptionTier = '',
  accountType = '',
  rangeTotals = false,
} = {}) {
  const known = (knownList || await allCampaigns()).filter((item) => item.key !== RENEWAL_KEY);
  let ids = (keys && keys.length ? keys : known.map((item) => item.key)).filter((id) => id !== RENEWAL_KEY);
  if (profession && profession !== 'all') {
    ids = ids.filter((id) => known.find((item) => item.key === id)?.role === profession);
  }
  if (accountType === 'client') {
    ids = ids.filter((id) => known.find((item) => item.key === id)?.audience === 'client');
  } else if (accountType === 'professional') {
    ids = ids.filter((id) => known.find((item) => item.key === id)?.audience === 'professional');
  }

  const rangeEnd = endDate ? new Date(endDate) : (rangeTotals ? now : null);
  const rangeStart = startDate
    ? new Date(startDate)
    : (rangeTotals && !endDate ? new Date(now.getTime() - (Math.max(1, Number(days) || 30) - 1) * DAY_MS) : null);
  if (rangeStart && !startDate) rangeStart.setUTCHours(0, 0, 0, 0);
  const dateFilter = (field) => {
    if (!rangeStart && !rangeEnd) return {};
    const cond = {};
    if (rangeStart && !Number.isNaN(rangeStart.getTime())) cond.$gte = rangeStart;
    if (rangeEnd && !Number.isNaN(rangeEnd.getTime())) cond.$lte = rangeEnd;
    return Object.keys(cond).length ? { [field]: cond } : {};
  };

  const { rawEvents, rawDeliveries, rawPayments, signups, contacts, recoveredCheckouts } = await loadRawCampaignStats(ids, dateFilter);

  const contactEmails = [...new Set(contacts.map((row) => String(row.email || '').toLowerCase()))];
  const linkedIds = [...new Set(contacts.filter((row) => row.user_id).map((row) => String(row.user_id)))];
  const accounts = contactEmails.length || linkedIds.length
    ? await User.find({ $or: [{ email: { $in: contactEmails } }, { _id: { $in: linkedIds } }] }).select('email role createdAt client_trial_started_at').lean()
    : [];
  const accountByEmail = new Map(accounts.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));

  const allUserIds = [...new Set([
    ...accounts.map((a) => String(a._id)),
    ...rawPayments.map((p) => String(p.user_id || '')).filter(Boolean),
  ])];
  const [proSubs, clientSubs] = allUserIds.length ? await Promise.all([
    Subscription.find({ user_id: { $in: allUserIds } }).select('user_id plan_key status billing_period trial_start').lean(),
    ClientSubscription.find({ user_id: { $in: allUserIds } }).select('user_id tier status billing_period').lean(),
  ]) : [[], []];

  const mrrByUser = new Map();
  const tierByUser = new Map();
  for (const s of proSubs) {
    const uid = String(s.user_id);
    const active = ['active', 'trialing'].includes(String(s.status || ''));
    tierByUser.set(uid, active ? String(s.plan_key || 'basic').toLowerCase() : 'free');
    if (active) mrrByUser.set(uid, (mrrByUser.get(uid) || 0) + monthlyMrrCentsForProfessionalSub(s));
  }
  for (const s of clientSubs) {
    const uid = String(s.user_id);
    const active = ['active', 'trialing'].includes(String(s.status || ''));
    const ct = canonicalClientTier(s.tier) || 'essential';
    tierByUser.set(uid, active ? ct : 'free');
    if (active) mrrByUser.set(uid, (mrrByUser.get(uid) || 0) + monthlyMrrCentsForClientSub(s));
  }

  let allowedEmails = null;
  if (subscriptionTier && subscriptionTier !== 'all') {
    const wanted = String(subscriptionTier).toLowerCase();
    allowedEmails = new Set();
    for (const [email, acc] of accountByEmail.entries()) {
      const t = tierByUser.get(String(acc._id)) || 'free';
      if (t === wanted || (wanted === 'basic' && t === 'essential')) allowedEmails.add(email);
    }
    if (wanted === 'free') {
      for (const email of contactEmails) {
        if (!accountByEmail.has(email)) allowedEmails.add(email);
      }
    }
  }
  if (accountType === 'prospect') {
    const prospectSet = new Set(contactEmails.filter((email) => !accountByEmail.has(email)));
    allowedEmails = allowedEmails ? new Set([...allowedEmails].filter((e) => prospectSet.has(e))) : prospectSet;
  }

  const events = allowedEmails ? rawEvents.filter((row) => allowedEmails.has(String(row.email || '').toLowerCase())) : rawEvents;
  const deliveries = allowedEmails
    ? rawDeliveries.filter((row) => {
      const parts = parseDeliveryKey(row.idempotency_key);
      return parts && allowedEmails.has(String(parts.email || '').toLowerCase());
    })
    : rawDeliveries;
  const payments = allowedEmails
    ? rawPayments.filter((row) => {
      const acc = accountById.get(String(row.user_id || ''));
      return acc && allowedEmails.has(String(acc.email || '').toLowerCase());
    })
    : rawPayments;
  const scopedContacts = allowedEmails ? contacts.filter((row) => allowedEmails.has(String(row.email || '').toLowerCase())) : contacts;

  const enrollMap = new Map();
  for (const row of scopedContacts) {
    const k = `${row.campaign_key}|${row.status}`;
    const cur = enrollMap.get(k);
    if (cur) cur.count += 1;
    else enrollMap.set(k, { _id: { key: row.campaign_key, status: row.status }, count: 1 });
  }
  const enrollments = [...enrollMap.values()];

  const signupCandidates = [];
  const signupSeen = new Set();
  const trialCandidates = new Map();
  const accountCreated = new Map();
  const addSignup = (row) => {
    const pair = `${row.campaign_id}|${row.email}`;
    if (!ids.includes(row.campaign_id) || signupSeen.has(pair)) return;
    if (allowedEmails && !allowedEmails.has(row.email)) return;
    signupSeen.add(pair);
    signupCandidates.push(row);
  };
  for (const row of signups) {
    const campaignId = row.acquisition?.campaign_id;
    if (campaignId === 'clients' && row.role !== 'client') continue;
    if (!accountById.has(String(row._id))) accountById.set(String(row._id), row);
    trialCandidates.set(String(row._id), row);
    addSignup({ campaign_id: campaignId, email: String(row.email || row._id).toLowerCase(), user_id: String(row._id), step_id: row.acquisition?.step_id || '', variant: row.acquisition?.variant || '' });
  }
  for (const row of scopedContacts) {
    const email = String(row.email || '').toLowerCase();
    if (!email) continue;
    const account = (row.user_id && accountById.get(String(row.user_id))) || accountByEmail.get(email);
    if (!account || !account.createdAt || !row.createdAt) continue;
    if (new Date(account.createdAt).getTime() <= new Date(row.createdAt).getTime()) continue;
    if (row.campaign_key === 'clients' && account.role !== 'client') continue;
    trialCandidates.set(String(account._id), account);
    addSignup({ campaign_id: row.campaign_key, email, user_id: String(account._id), step_id: '', variant: row.variant || '' });
  }
  // A signup counts only after a click, and only inside the selected date range.
  const missingCreated = signupCandidates.map((row) => row.user_id).filter((id) => !accountById.has(id));
  if (missingCreated.length) {
    const extra = await User.find({ _id: { $in: missingCreated } }).select('createdAt client_trial_started_at').lean();
    for (const row of extra) accountById.set(String(row._id), row);
  }
  for (const row of signupCandidates) {
    const created = accountById.get(String(row.user_id))?.createdAt;
    if (created) accountCreated.set(String(row.user_id), new Date(created).getTime());
  }
  const signupEmailsForClicks = [...new Set(signupCandidates.map((row) => row.email))];
  const signupClicks = signupEmailsForClicks.length
    ? await CampaignEvent.find({ email: { $in: signupEmailsForClicks }, kind: 'clicked', campaign_id: { $in: ids } }).select('campaign_id email occurred_at createdAt').lean()
    : [];
  const range = dateFilter('createdAt').createdAt || null;
  const signupRows = clickedBeforeSignup(signupCandidates, signupClicks, accountCreated).filter((row) => {
    if (!range) return true;
    const at = accountCreated.get(String(row.user_id)) || 0;
    return (!range.$gte || at >= range.$gte.getTime()) && (!range.$lte || at <= range.$lte.getTime());
  });

  const candidateIds = [...trialCandidates.keys()];
  const trialUsers = new Set(candidateIds.filter((id) => trialCandidates.get(id)?.client_trial_started_at));
  for (const s of proSubs) {
    if (s.trial_start || ['free_trial', 'trialing'].includes(String(s.status || ''))) {
      trialUsers.add(String(s.user_id));
    }
  }

  const sends = new Map();
  const ensure = (campaignId, stepId, email, variant, at, cycle = 0) => {
    const key = sendKey(campaignId, stepId, email, variant, cycle);
    let send = sends.get(key);
    if (!send) {
      send = { campaign_id: campaignId, step_id: stepId, email: String(email || '').toLowerCase(), variant: variant || 'a', cycle: Number(cycle) || 0, queued_at: at ? new Date(at) : null };
      sends.set(key, send);
    } else if (at && (!send.queued_at || new Date(at) < send.queued_at)) {
      send.queued_at = new Date(at);
    }
    return send;
  };
  for (const row of events) {
    if (row.kind === 'queued') ensure(row.campaign_id, row.step_id, row.email, row.variant, when(row), row.cycle);
  }
  for (const row of deliveries) {
    const parts = parseDeliveryKey(row.idempotency_key);
    if (!parts) continue;
    const send = ensure(parts.campaign_id, parts.step_id, parts.email, parts.variant, row.createdAt, parts.cycle);
    send.delivery = row.status;
    send.error = row.last_error || '';
    send.sent_at = row.status === 'sent' ? new Date(row.updatedAt || row.createdAt) : send.sent_at;
  }
  for (const row of events) {
    if (!row.step_id || !['sent', 'failed', 'delivered', 'opened', 'clicked', 'bounced', 'complained'].includes(row.kind)) continue;
    const send = sends.get(sendKey(row.campaign_id, row.step_id, row.email, row.variant, row.cycle));
    if (!send) continue;
    const at = when(row);
    if (row.kind === 'sent') { send.sentEvent = true; send.sent_at = send.sent_at || at; }
    if (row.kind === 'failed') { send.failedEvent = true; send.error = send.error || row.detail || ''; }
    if (row.kind === 'delivered') send.delivered_at = send.delivered_at || at;
    if (row.kind === 'opened') send.opened_at = send.opened_at || at;
    if (row.kind === 'clicked') { send.clicks = (send.clicks || 0) + 1; send.clicked_at = send.clicked_at || at; }
    if (row.kind === 'bounced') send.bounced = true;
    if (row.kind === 'complained') send.complained = true;
  }
  const all = [...sends.values()];
  const nowMs = now.getTime();
  for (const send of all) send.status = resolveStatus(send, nowMs);

  const upgradesByCampaign = new Map();
  const upgradeCandidates = payments.filter((row) => positive(row) && row.user_id && row.billing_reason !== 'subscription_cycle' && revenueKindOf(row) !== 'first');
  if (upgradeCandidates.length) {
    const upgradeUserIds = [...new Set(upgradeCandidates.map((row) => String(row.user_id)))];
    const histories = await SubscriptionPayment.find({ user_id: { $in: upgradeUserIds }, amount_cents: { $gt: 0 } })
      .select('user_id plan_key paid_at createdAt')
      .sort({ paid_at: 1 })
      .lean();
    const historyByUser = new Map();
    for (const row of histories) {
      const uid = String(row.user_id);
      if (!historyByUser.has(uid)) historyByUser.set(uid, []);
      historyByUser.get(uid).push(row);
    }
    const tierRank = { basic: 1, essential: 1, standard: 2, plus: 2, enterprise: 3, premium: 3, pro: 3 };
    const rankOf = (plan) => tierRank[String(plan || '').toLowerCase().replace(/^client_/, '')] || 0;
    for (const row of upgradeCandidates) {
      const at = new Date(row.paid_at || row.createdAt).getTime();
      const earlier = (historyByUser.get(String(row.user_id)) || []).filter((item) => new Date(item.paid_at || item.createdAt).getTime() < at);
      const previous = earlier[earlier.length - 1];
      if (!previous || !row.plan_key || !previous.plan_key) continue;
      if (rankOf(row.plan_key) > rankOf(previous.plan_key)) {
        upgradesByCampaign.set(row.campaign_id, (upgradesByCampaign.get(row.campaign_id) || 0) + 1);
      }
    }
  }
  const forecastByCampaign = await campaignForecast(ids, payments, now);
  const extras = { mrrByUser, abandonedCheckoutRecoveries: recoveredCheckouts, upgradesByCampaign, forecastByCampaign };
  const totals = summarize(all, events, payments, signupRows, enrollments, ids, trialUsers, extras);
  const roles = ids.map((id) => ({ key: id, ...summarize(all, events, payments, signupRows, enrollments, [id], trialUsers, { mrrByUser, forecastByCampaign }) }));
  const roleOf = new Map(known.map((item) => [item.key, item.role]));
  const byRole = Object.keys(ROLE_LABELS)
    .map((role) => {
      const roleKeys = ids.filter((id) => roleOf.get(id) === role);
      if (!roleKeys.length) return null;
      return { role, label: ROLE_LABELS[role], campaigns: roleKeys.length, ...summarize(all, events, payments, signupRows, enrollments, roleKeys, trialUsers, { mrrByUser, forecastByCampaign }) };
    })
    .filter(Boolean);
  const scopedSends = all.filter((send) => ids.includes(send.campaign_id));
  const variantSteps = known.length ? stepsFor(known.find((item) => item.key === ids[0]) || known[0]) : [];
  const variants = {
    ...variantResult(scopedSends, payments, signupRows),
    steps: variantSteps.map((step) => ({ id: step.id, day: step.day + 1, ...variantResult(scopedSends, payments, signupRows, step.id) })),
  };
  const endMs = rangeEnd && !Number.isNaN(rangeEnd.getTime()) ? rangeEnd.getTime() : nowMs;
  const start = rangeStart && !Number.isNaN(rangeStart.getTime())
    ? new Date(rangeStart)
    : new Date(endMs - (days - 1) * DAY_MS);
  start.setUTCHours(0, 0, 0, 0);
  const spanDays = Math.min(90, Math.max(1, Math.floor((endMs - start.getTime()) / DAY_MS) + 1));
  const daily = [];
  const byDay = new Map();
  for (let index = 0; index < spanDays; index += 1) {
    const date = dayOf(start.getTime() + index * DAY_MS);
    const row = { date, sent: 0, clicks: 0, failed: 0, queued: 0, conversions: 0 };
    daily.push(row);
    byDay.set(date, row);
  }
  for (const send of all) {
    const at = send.sent_at || send.queued_at;
    if (!at) continue;
    const row = byDay.get(dayOf(at));
    if (!row) continue;
    if (send.status === 'sent') row.sent += 1;
    if (send.status === 'queued' || send.status === 'sending') row.queued += 1;
    if (send.status === 'failed' || send.status === 'bounced') row.failed += 1;
  }
  for (const row of events) {
    if (row.kind !== 'clicked') continue;
    const day = byDay.get(dayOf(when(row)));
    if (day) day.clicks += 1;
  }
  for (const row of payments) {
    if (!positive(row)) continue;
    const day = byDay.get(dayOf(row.paid_at || row.createdAt));
    if (day) day.conversions += 1;
  }
  const steps = ids.length === 1 && known.find((item) => item.key === ids[0])
    ? stepsFor(known.find((item) => item.key === ids[0])).map((step) => {
      const rows = all.filter((send) => send.step_id === step.id);
      const sentRows = rows.filter((send) => send.status === 'sent');
      const clickers = new Set(rows.filter((send) => send.clicks).map((send) => send.email));
      return {
        id: step.id,
        day: step.day + 1,
        subject: step.subject,
        sent: sentRows.length,
        failed: rows.filter((send) => send.status === 'failed' || send.status === 'bounced').length,
        queued: rows.filter((send) => send.status === 'queued').length,
        opened: rows.filter((send) => send.opened_at).length,
        delivered: rows.filter((send) => send.delivered_at).length,
        clicks: rows.reduce((sum, send) => sum + (send.clicks || 0), 0),
        clickers: clickers.size,
        click_rate: rate(clickers.size, sentRows.length),
      };
    })
    : [];
  const dayByStep = new Map(known.flatMap((item) => stepsFor(item).map((step) => [`${item.key}|${step.id}`, step.day + 1])));
  const historySize = Math.max(0, Number(historyLimit) || 0);
  const historySearchTerm = String(historySearch || '').trim().toLowerCase();
  const historyEmailSet = new Set((historyEmails || []).map((email) => String(email || '').toLowerCase()).filter(Boolean));
  const historyStatusFilter = String(historyStatus || 'all');
  const historyRows = historySize
    ? all
      .filter((send) => {
        const email = String(send.email || '').toLowerCase();
        if (historySearchTerm && !email.includes(historySearchTerm) && !historyEmailSet.has(email)) return false;
        if (historyStatusFilter === 'sent') return send.status === 'sent';
        if (historyStatusFilter === 'queued') return send.status === 'queued';
        if (historyStatusFilter === 'not_sent') return send.status === 'failed' || send.status === 'bounced';
        return true;
      })
      .sort((a, b) => (b.queued_at?.getTime() || 0) - (a.queued_at?.getTime() || 0))
    : [];
  const historyTotal = historySize ? historyRows.length : all.length;
  const historyOffset = historySize ? (Math.max(1, Number(historyPage) || 1) - 1) * historySize : 0;
  const history = historySize
    ? historyRows
      .slice(historyOffset, historyOffset + historySize)
      .map((send) => ({
        campaign_id: send.campaign_id,
        email: send.email,
        step_id: send.step_id,
        day: dayByStep.get(`${send.campaign_id}|${send.step_id}`) || null,
        variant: send.variant,
        cycle: send.cycle || 0,
        status: send.status,
        queued_at: send.queued_at,
        sent_at: send.sent_at || null,
        delivered_at: send.delivered_at || null,
        opened_at: send.opened_at || null,
        clicked_at: send.clicked_at || null,
        clicks: send.clicks || 0,
        error: ['failed', 'queued', 'sending'].includes(send.status) ? String(send.error || '').slice(0, 200) : '',
      }))
    : [];
  const recipientEmails = [...new Set(all.filter((send) => ids.includes(send.campaign_id) && send.status === 'sent').map((send) => String(send.email || '').toLowerCase()).filter(Boolean))];
  return { totals, roles, by_role: byRole, variants, daily, steps, history, history_total: historyTotal, total_sends: all.length, recipient_emails: recipientEmails };
}
