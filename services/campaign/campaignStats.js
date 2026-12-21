import CampaignEvent from '../../models/CampaignEvent.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import Subscription from '../../models/Subscription.js';
import User from '../../models/User.js';
import { allCampaigns, stepsFor } from './campaignCatalog.js';
import { parseCampaignDeliveryKey } from './campaignCore.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SETTLED_MS = 2 * DAY_MS;
const MIN_VARIANT_SAMPLE = 100;
const ROLE_LABELS = { agent: 'Realtors', mortgage_broker: 'Mortgage Brokers', lawyer: 'Lawyers', client: 'Clients' };

export function parseDeliveryKey(key) {
  return parseCampaignDeliveryKey(key);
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

function resolveStatus(send, now) {
  if (send.bounced) return 'bounced';
  if (send.delivery === 'sent') return 'sent';
  if (send.delivery === 'failed' || send.delivery === 'uncertain') return 'failed';
  if (send.delivery === 'queued' || send.delivery === 'sending') return 'queued';
  if (send.sentEvent) return 'sent';
  if (send.failedEvent) return 'failed';
  if (send.queued_at && now - send.queued_at.getTime() > SETTLED_MS) return 'sent';
  return 'queued';
}

function positive(row) {
  return Number(row.amount_cents || 0) > 0;
}

function revenueKindOf(row) {
  if (!positive(row)) return 'trial';
  return row.revenue_kind || (row.billing_reason === 'subscription_cycle' ? 'renewal' : 'first');
}

function summarize(sends, events, payments, signups, enrollments, keys, trialUsers) {
  const inKeys = (id) => keys.includes(id);
  const list = sends.filter((send) => inKeys(send.campaign_id));
  const sent = list.filter((send) => send.status === 'sent');
  const recipients = new Set(sent.map((send) => send.email));
  const clicks = events.filter((row) => row.kind === 'clicked' && inKeys(row.campaign_id));
  const clickers = new Set(clicks.map((row) => row.email));
  const paidClickers = new Set(clicks.filter((row) => row.link === 'paid').map((row) => row.email));
  const visitors = new Set(events.filter((row) => row.kind === 'visited' && inKeys(row.campaign_id)).map((row) => row.email));
  const unsubscribed = new Set(events.filter((row) => row.kind === 'unsubscribed' && inKeys(row.campaign_id)).map((row) => row.email));
  const opened = new Set(events.filter((row) => row.kind === 'opened' && inKeys(row.campaign_id)).map((row) => row.email));
  const delivered = events.filter((row) => row.kind === 'delivered' && inKeys(row.campaign_id)).length;
  const scoped = payments.filter((row) => inKeys(row.campaign_id));
  const paid = scoped.filter(positive);
  const customers = new Set(paid.map((row) => String(row.user_id || row._id)));
  const joined = signups.filter((row) => inKeys(row.campaign_id));
  const signupEmails = new Set(joined.map((row) => row.email));
  const trials = new Set(joined.filter((row) => row.user_id && trialUsers.has(row.user_id)).map((row) => row.user_id));
  for (const row of scoped) if (!positive(row) && row.user_id) trials.add(String(row.user_id));
  const enrolled = (status) => enrollments.filter((row) => inKeys(row._id?.key) && (!status || row._id?.status === status)).reduce((sum, row) => sum + row.count, 0);
  const revenue = (kind) => paid.filter((row) => !kind || revenueKindOf(row) === kind).reduce((sum, row) => sum + Number(row.amount_cents || 0), 0);
  return {
    sent: sent.length,
    recipients: recipients.size,
    queued: list.filter((send) => send.status === 'queued').length,
    failed: list.filter((send) => send.status === 'failed').length,
    bounced: list.filter((send) => send.status === 'bounced').length,
    delivered,
    opened: opened.size,
    clicks: clicks.length,
    clickers: clickers.size,
    paid_clickers: paidClickers.size,
    visitors: visitors.size,
    click_rate: rate(clickers.size, recipients.size),
    unsubscribed: unsubscribed.size,
    unsubscribe_rate: rate(unsubscribed.size, recipients.size),
    signups: signupEmails.size,
    trials: trials.size,
    conversions: customers.size,
    conversion_rate: rate(customers.size, recipients.size),
    signup_conversion_rate: rate(customers.size, signupEmails.size),
    payments: paid.length,
    revenue_cents: revenue(),
    first_revenue_cents: revenue('first'),
    renewal_revenue_cents: revenue('renewal'),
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

export async function campaignStats(keys, { historyLimit = 0, days = 30, now = new Date(), known: knownList = null } = {}) {
  const known = knownList || await allCampaigns();
  const ids = keys && keys.length ? keys : known.map((item) => item.key);
  const pattern = `^campaign:(${ids.map((id) => id.replace(/[^a-z0-9_]/gi, '')).join('|')}):`;
  const [events, deliveries, payments, signups, contacts] = await Promise.all([
    CampaignEvent.find({ campaign_id: { $in: ids } }).select('campaign_id step_id variant cycle email kind message_id occurred_at detail link createdAt').lean(),
    EmailDelivery.find({ source: 'campaign', idempotency_key: { $regex: pattern } }).select('idempotency_key status last_error provider_message_id createdAt updatedAt').lean(),
    SubscriptionPayment.find({ campaign_id: { $in: ids } }).select('campaign_id step_id variant link user_id amount_cents billing_period billing_reason revenue_kind paid_at createdAt').lean(),
    User.find({ 'acquisition.campaign_id': { $in: ids } }).select('email role acquisition.campaign_id acquisition.step_id acquisition.variant client_trial_started_at').lean(),
    EmailCampaignEnrollment.find({ campaign_key: { $in: ids } }).select('campaign_key email user_id variant status createdAt').lean(),
  ]);
  const enrollMap = new Map();
  for (const row of contacts) {
    const k = `${row.campaign_key}|${row.status}`;
    const cur = enrollMap.get(k);
    if (cur) cur.count += 1;
    else enrollMap.set(k, { _id: { key: row.campaign_key, status: row.status }, count: 1 });
  }
  const enrollments = [...enrollMap.values()];
  const contactEmails = [...new Set(contacts.map((row) => String(row.email || '').toLowerCase()))];
  const linkedIds = [...new Set(contacts.filter((row) => row.user_id).map((row) => String(row.user_id)))];
  const accounts = contactEmails.length || linkedIds.length ? await User.find({ $or: [{ email: { $in: contactEmails } }, { _id: { $in: linkedIds } }] }).select('email role createdAt client_trial_started_at').lean() : [];
  const accountByEmail = new Map(accounts.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));
  const signupRows = [];
  const signupSeen = new Set();
  const trialCandidates = new Map();
  const addSignup = (row) => {
    const pair = `${row.campaign_id}|${row.email}`;
    if (!ids.includes(row.campaign_id) || signupSeen.has(pair)) return;
    signupSeen.add(pair);
    signupRows.push(row);
  };
  for (const row of signups) {
    const campaignId = row.acquisition?.campaign_id;
    if (campaignId === 'clients' && row.role !== 'client') continue;
    trialCandidates.set(String(row._id), row);
    addSignup({ campaign_id: campaignId, email: String(row.email || row._id).toLowerCase(), user_id: String(row._id), step_id: row.acquisition?.step_id || '', variant: row.acquisition?.variant || '' });
  }
  for (const row of contacts) {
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
  if (candidateIds.length) {
    const trialing = await Subscription.find({
      user_id: { $in: candidateIds },
      $or: [{ trial_start: { $ne: null } }, { status: { $in: ['free_trial', 'trialing'] } }],
    }).distinct('user_id');
    for (const id of trialing) trialUsers.add(String(id));
  }
  const sends = new Map();
  const ensure = (campaignId, stepId, email, variant, at, cycle = 0) => {
    const key = sendKey(campaignId, stepId, email, variant, cycle);
    let send = sends.get(key);
    if (!send) {
      send = { campaign_id: campaignId, step_id: stepId, email: String(email || '').toLowerCase(), variant: variant || 'a', queued_at: at ? new Date(at) : null };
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
  const totals = summarize(all, events, payments, signupRows, enrollments, ids, trialUsers);
  const roles = ids.map((id) => ({ key: id, ...summarize(all, events, payments, signupRows, enrollments, [id], trialUsers) }));
  const roleOf = new Map(known.map((item) => [item.key, item.role]));
  const byRole = Object.keys(ROLE_LABELS)
    .map((role) => {
      const roleKeys = ids.filter((id) => roleOf.get(id) === role);
      if (!roleKeys.length) return null;
      return { role, label: ROLE_LABELS[role], campaigns: roleKeys.length, ...summarize(all, events, payments, signupRows, enrollments, roleKeys, trialUsers) };
    })
    .filter(Boolean);
  const scopedSends = all.filter((send) => ids.includes(send.campaign_id));
  const variantSteps = stepsFor(known.find((item) => item.key === ids[0]) || known[0]);
  const variants = {
    ...variantResult(scopedSends, payments, signupRows),
    steps: variantSteps.map((step) => ({ id: step.id, day: step.day + 1, ...variantResult(scopedSends, payments, signupRows, step.id) })),
  };
  const start = new Date(nowMs - (days - 1) * DAY_MS);
  start.setUTCHours(0, 0, 0, 0);
  const daily = [];
  const byDay = new Map();
  for (let index = 0; index < days; index += 1) {
    const date = dayOf(start.getTime() + index * DAY_MS);
    const row = { date, sent: 0, clicks: 0, failed: 0, conversions: 0 };
    daily.push(row);
    byDay.set(date, row);
  }
  for (const send of all) {
    const at = send.sent_at || send.queued_at;
    if (!at) continue;
    const row = byDay.get(dayOf(at));
    if (!row) continue;
    if (send.status === 'sent') row.sent += 1;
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
  const steps = ids.length === 1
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
  const history = historyLimit
    ? all
      .sort((a, b) => (b.queued_at?.getTime() || 0) - (a.queued_at?.getTime() || 0))
      .slice(0, historyLimit)
      .map((send) => ({
        campaign_id: send.campaign_id,
        email: send.email,
        step_id: send.step_id,
        day: dayByStep.get(`${send.campaign_id}|${send.step_id}`) || null,
        variant: send.variant,
        status: send.status,
        queued_at: send.queued_at,
        sent_at: send.sent_at || null,
        delivered_at: send.delivered_at || null,
        opened_at: send.opened_at || null,
        clicked_at: send.clicked_at || null,
        clicks: send.clicks || 0,
        error: send.status === 'failed' ? String(send.error || '').slice(0, 200) : '',
      }))
    : [];
  return { totals, roles, by_role: byRole, variants, daily, steps, history, total_sends: all.length };
}
