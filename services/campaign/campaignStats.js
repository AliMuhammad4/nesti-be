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
const ROLE_LABELS = { agent: 'Realtors', mortgage_broker: 'Mortgage Brokers', lawyer: 'Lawyers', client: 'Clients' };
const RENEWAL_KEY = 'subscription_renewal';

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
  const customers = new Set(paid.map((row) => String(row.user_id || row._id)));
  const joined = signups.filter((row) => inKeys(row.campaign_id));
  const signupEmails = new Set(joined.map((row) => row.email));
  const trials = new Set(joined.filter((row) => row.user_id && trialUsers.has(row.user_id)).map((row) => row.user_id));
  for (const row of scoped) if (!positive(row) && row.user_id) trials.add(String(row.user_id));
  const trialToPaid = new Set([...customers].filter((id) => trialUsers.has(id)));
  const freeProfileToPaid = new Set([...customers].filter((id) => !trialUsers.has(id)));
  const upgrades = extras.upgradesByCampaign
    ? keys.reduce((sum, key) => sum + Number(extras.upgradesByCampaign.get(key) || 0), 0)
    : paid.filter((row) => revenueKindOf(row) === 'upgrade').length;
  const mrrByUser = extras.mrrByUser || new Map();
  const mrrCents = [...customers].reduce((sum, id) => sum + Number(mrrByUser.get(id) || 0), 0);
  const enrolled = (status) => enrollments.filter((row) => inKeys(row._id?.key) && (!status || row._id?.status === status)).reduce((sum, row) => sum + row.count, 0);
  const revenue = (kind) => paid.filter((row) => !kind || revenueKindOf(row) === kind).reduce((sum, row) => sum + Number(row.amount_cents || 0), 0);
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
    conversion_rate: rate(customers.size, recipients.size),
    signup_conversion_rate: rate(customers.size, signupEmails.size),
    trial_to_paid_conversions: trialToPaid.size,
    free_profile_to_paid_conversions: freeProfileToPaid.size,
    abandoned_checkout_recoveries: Number(extras.abandonedCheckoutRecoveries || 0),
    subscription_upgrades: upgrades,
    payments: paid.length,
    revenue_cents: revenue(),
    first_revenue_cents: revenue('first'),
    renewal_revenue_cents: revenue('renewal'),
    mrr_cents: mrrCents,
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
    revenue_cents: paid.reduce((sum, row) => sum + Number(row.amount_cents || 0), 0),
  };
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
    ids.length ? SubscriptionPayment.find({ campaign_id: { $in: ids }, ...dateFilter('paid_at') }).select('campaign_id step_id variant link user_id amount_cents billing_period billing_reason revenue_kind plan_key paid_at createdAt').lean() : [],
    ids.length ? User.find({ 'acquisition.campaign_id': { $in: ids } }).select('email role acquisition.campaign_id acquisition.step_id acquisition.variant client_trial_started_at').lean() : [],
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

  const signupRows = [];
  const signupSeen = new Set();
  const trialCandidates = new Map();
  const addSignup = (row) => {
    const pair = `${row.campaign_id}|${row.email}`;
    if (!ids.includes(row.campaign_id) || signupSeen.has(pair)) return;
    if (allowedEmails && !allowedEmails.has(row.email)) return;
    signupSeen.add(pair);
    signupRows.push(row);
  };
  for (const row of signups) {
    const campaignId = row.acquisition?.campaign_id;
    if (campaignId === 'clients' && row.role !== 'client') continue;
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
  const extras = { mrrByUser, abandonedCheckoutRecoveries: recoveredCheckouts, upgradesByCampaign };
  const totals = summarize(all, events, payments, signupRows, enrollments, ids, trialUsers, extras);
  const roles = ids.map((id) => ({ key: id, ...summarize(all, events, payments, signupRows, enrollments, [id], trialUsers, { mrrByUser }) }));
  const roleOf = new Map(known.map((item) => [item.key, item.role]));
  const byRole = Object.keys(ROLE_LABELS)
    .map((role) => {
      const roleKeys = ids.filter((id) => roleOf.get(id) === role);
      if (!roleKeys.length) return null;
      return { role, label: ROLE_LABELS[role], campaigns: roleKeys.length, ...summarize(all, events, payments, signupRows, enrollments, roleKeys, trialUsers, { mrrByUser }) };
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
