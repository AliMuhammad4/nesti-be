import CampaignEvent from '../../models/CampaignEvent.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import User from '../../models/User.js';
import { CAMPAIGNS, stepsFor } from './campaignCatalog.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SETTLED_MS = 2 * DAY_MS;

export function parseDeliveryKey(key) {
  const match = /^campaign:([^:]+):([^:]+):(.+):([^:]+)$/.exec(String(key || ''));
  if (!match) return null;
  return { campaign_id: match[1], step_id: match[2], email: match[3].toLowerCase(), variant: match[4] };
}

function sendKey(campaignId, stepId, email, variant) {
  return `${campaignId}|${stepId}|${String(email || '').toLowerCase()}|${variant || 'a'}`;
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

function summarize(sends, events, payments, signups, enrollments, keys) {
  const inKeys = (id) => keys.includes(id);
  const list = sends.filter((send) => inKeys(send.campaign_id));
  const sent = list.filter((send) => send.status === 'sent');
  const recipients = new Set(sent.map((send) => send.email));
  const clicks = events.filter((row) => row.kind === 'clicked' && inKeys(row.campaign_id));
  const clickers = new Set(clicks.map((row) => row.email));
  const unsubscribed = new Set(events.filter((row) => row.kind === 'unsubscribed' && inKeys(row.campaign_id)).map((row) => row.email));
  const opened = new Set(events.filter((row) => row.kind === 'opened' && inKeys(row.campaign_id)).map((row) => row.email));
  const delivered = events.filter((row) => row.kind === 'delivered' && inKeys(row.campaign_id)).length;
  const paid = payments.filter((row) => inKeys(row.campaign_id));
  const customers = new Set(paid.map((row) => String(row.user_id || row._id)));
  const signupCount = signups.filter((row) => inKeys(row._id)).reduce((sum, row) => sum + row.count, 0);
  const enrolled = (status) => enrollments.filter((row) => inKeys(row._id?.key) && (!status || row._id?.status === status)).reduce((sum, row) => sum + row.count, 0);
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
    click_rate: rate(clickers.size, recipients.size),
    unsubscribed: unsubscribed.size,
    unsubscribe_rate: rate(unsubscribed.size, recipients.size),
    signups: signupCount,
    conversions: customers.size,
    conversion_rate: rate(customers.size, recipients.size),
    payments: paid.length,
    revenue_cents: paid.reduce((sum, row) => sum + Number(row.amount_cents || 0), 0),
    contacts: enrolled(),
    active: enrolled('active'),
    paused: enrolled('paused'),
    completed: enrolled('completed'),
    stopped: enrolled('stopped'),
  };
}

export async function campaignStats(keys, { historyLimit = 0, days = 30, now = new Date() } = {}) {
  const ids = keys && keys.length ? keys : CAMPAIGNS.map((item) => item.key);
  const pattern = `^campaign:(${ids.map((id) => id.replace(/[^a-z0-9_]/gi, '')).join('|')}):`;
  const [events, deliveries, enrollments, payments, signups] = await Promise.all([
    CampaignEvent.find({ campaign_id: { $in: ids } }).select('campaign_id step_id variant email kind message_id occurred_at detail createdAt').lean(),
    EmailDelivery.find({ source: 'campaign', idempotency_key: { $regex: pattern } }).select('idempotency_key status last_error provider_message_id createdAt updatedAt').lean(),
    EmailCampaignEnrollment.aggregate([
      { $match: { campaign_key: { $in: ids } } },
      { $group: { _id: { key: '$campaign_key', status: '$status' }, count: { $sum: 1 } } },
    ]),
    SubscriptionPayment.find({ campaign_id: { $in: ids } }).select('campaign_id step_id variant user_id amount_cents billing_period paid_at createdAt').lean(),
    User.aggregate([
      { $match: { 'acquisition.campaign_id': { $in: ids } } },
      { $group: { _id: '$acquisition.campaign_id', count: { $sum: 1 } } },
    ]),
  ]);
  const sends = new Map();
  const ensure = (campaignId, stepId, email, variant, at) => {
    const key = sendKey(campaignId, stepId, email, variant);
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
    if (row.kind === 'queued') ensure(row.campaign_id, row.step_id, row.email, row.variant, when(row));
  }
  for (const row of deliveries) {
    const parts = parseDeliveryKey(row.idempotency_key);
    if (!parts) continue;
    const send = ensure(parts.campaign_id, parts.step_id, parts.email, parts.variant, row.createdAt);
    send.delivery = row.status;
    send.error = row.last_error || '';
    send.sent_at = row.status === 'sent' ? new Date(row.updatedAt || row.createdAt) : send.sent_at;
  }
  for (const row of events) {
    if (!row.step_id || !['sent', 'failed', 'delivered', 'opened', 'clicked', 'bounced', 'complained'].includes(row.kind)) continue;
    const send = sends.get(sendKey(row.campaign_id, row.step_id, row.email, row.variant));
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
  const totals = summarize(all, events, payments, signups, enrollments, ids);
  const roles = ids.map((id) => ({ key: id, ...summarize(all, events, payments, signups, enrollments, [id]) }));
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
    const day = byDay.get(dayOf(row.paid_at || row.createdAt));
    if (day) day.conversions += 1;
  }
  const steps = ids.length === 1
    ? stepsFor(CAMPAIGNS.find((item) => item.key === ids[0])).map((step) => {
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
  const dayByStep = new Map(CAMPAIGNS.flatMap((item) => stepsFor(item).map((step) => [`${item.key}|${step.id}`, step.day + 1])));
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
  return { totals, roles, daily, steps, history, total_sends: all.length };
}
