import CampaignEvent from '../../models/CampaignEvent.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import User from '../../models/User.js';
import { allCampaigns, stepsFor } from './campaignCatalog.js';
import { parseDeliveryKey } from './campaignStats.js';
import { campaignDeliveryKeyFilter, prefixRange } from './deliveryKeyRange.js';
import { LIFECYCLE_GROUP_KEYS, LIFECYCLE_GROUP_NAMES } from './lifecycleTemplates.js';
import { lifecycleDeliveryFilter, lifecycleEventCampaignIds, lifecycleGroupForDelivery, lifecycleStepFromKey, lifecycleStepLabel } from './lifecycleAdmin/lifecycleControl.js';
import { parseRenewalDeliveryKey } from './renewal/renewalMembership.js';
import { stepLabelFor } from './renewal/renewalConstants.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SETTLED_MS = 2 * DAY_MS;
const RENEWAL_KEY = 'subscription_renewal';
const RENEWAL_LABEL = 'Subscription renewal';
const LIFECYCLE_LABELS = {
  trial_sequence: 'Free trial conversion',
  free_profile: 'Free profile conversion',
  weekly_marketing: 'Weekly & founder emails',
  behavioral_automation: 'Behavioral automation',
};

function sendKey(campaignId, stepId, email, variant, cycle = 0) {
  return `${campaignId}|${stepId}|${String(email || '').toLowerCase()}|${variant || 'a'}|${Number(cycle) || 0}`;
}

function when(row) {
  return new Date(row.occurred_at || row.createdAt || 0);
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

function deliveryStatus(status) {
  if (status === 'sent') return 'sent';
  if (status === 'queued' || status === 'sending') return 'queued';
  return 'failed';
}

function timeOf(value) {
  const t = value ? new Date(value).getTime() : 0;
  return Number.isNaN(t) ? 0 : t;
}

async function roleCampaignRows(ids, known, now, preloadedEvents = null) {
  if (!ids.length) return [];
  const [events, deliveries] = await Promise.all([
    preloadedEvents ? preloadedEvents.filter((row) => ids.includes(row.campaign_id)) : CampaignEvent.find({ campaign_id: { $in: ids } }).select('campaign_id step_id variant cycle email kind occurred_at detail createdAt').batchSize(5000).lean(),
    EmailDelivery.find(campaignDeliveryKeyFilter(ids)).select('idempotency_key status last_error createdAt updatedAt').batchSize(5000).lean(),
  ]);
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
  }
  const byKey = new Map(known.map((item) => [item.key, item]));
  const dayMaps = new Map();
  const nowMs = now.getTime();
  return [...sends.values()].map((send) => {
    const campaign = byKey.get(send.campaign_id);
    if (campaign && !dayMaps.has(campaign.key)) {
      dayMaps.set(campaign.key, new Map(stepsFor(campaign).map((step) => [step.id, step.day + 1])));
    }
    const status = resolveStatus(send, nowMs);
    return {
      campaign_id: send.campaign_id,
      campaign_name: campaign?.name || send.campaign_id,
      email: send.email,
      step_id: send.step_id,
      step_label: '',
      day: dayMaps.get(send.campaign_id)?.get(send.step_id) || null,
      variant: send.variant,
      cycle: send.cycle || 0,
      status,
      queued_at: send.queued_at,
      sent_at: send.sent_at || null,
      delivered_at: send.delivered_at || null,
      opened_at: send.opened_at || null,
      clicked_at: send.clicked_at || null,
      clicks: send.clicks || 0,
      error: ['failed', 'queued', 'sending'].includes(status) ? String(send.error || '').slice(0, 200) : '',
      sort_at: timeOf(send.queued_at),
    };
  });
}

async function lifecycleRows(groups, preloadedEvents = null) {
  if (!groups.length) return [];
  const filters = groups.map((key) => lifecycleDeliveryFilter(key));
  const eventIds = [...new Set(groups.flatMap((key) => lifecycleEventCampaignIds(key)))];
  const stored = await EmailDelivery.find(filters.length === 1 ? filters[0] : { $or: filters }).select('recipient status idempotency_key provider_message_id createdAt updatedAt settled_at last_error').limit(20000).batchSize(5000).lean();
  const keys = stored.map((d) => String(d.idempotency_key || '')).filter(Boolean);
  const messageIds = stored.map((d) => String(d.provider_message_id || '')).filter(Boolean);
  let allEvents;
  if (preloadedEvents) {
    const keySet = new Set(keys);
    const messageSet = new Set(messageIds);
    const idSet = new Set(eventIds);
    allEvents = preloadedEvents.filter((ev) => idSet.has(ev.campaign_id) || keySet.has(String(ev.detail || '')) || messageSet.has(String(ev.message_id || '')));
  } else {
    const [events, detailEvents, messageEvents] = await Promise.all([
      eventIds.length ? CampaignEvent.find({ campaign_id: { $in: eventIds } }).select('campaign_id step_id email kind occurred_at createdAt detail message_id').batchSize(5000).lean() : [],
      keys.length ? CampaignEvent.find({ detail: { $in: keys } }).select('campaign_id step_id email kind occurred_at createdAt detail message_id').batchSize(5000).lean() : [],
      messageIds.length ? CampaignEvent.find({ message_id: { $in: messageIds } }).select('campaign_id step_id email kind occurred_at createdAt detail message_id').batchSize(5000).lean() : [],
    ]);
    const eventById = new Map();
    for (const ev of [...events, ...detailEvents, ...messageEvents]) eventById.set(String(ev._id), ev);
    allEvents = [...eventById.values()];
  }
  const known = new Set(keys);
  const deliveries = [...stored];
  for (const ev of allEvents) {
    const detail = String(ev.detail || '');
    const group = detail ? lifecycleGroupForDelivery(detail) : '';
    if (ev.kind !== 'sent' || !detail || known.has(detail) || !groups.includes(group)) continue;
    known.add(detail);
    deliveries.push({ _id: ev._id, idempotency_key: detail, recipient: ev.email, status: 'sent', provider_message_id: ev.message_id, createdAt: ev.createdAt, settled_at: ev.occurred_at || ev.createdAt });
  }
  const eventStepByKey = new Map();
  for (const ev of allEvents) {
    const detail = String(ev.detail || '');
    if (ev.kind !== 'queued' || !detail || !ev.step_id || eventStepByKey.has(detail)) continue;
    const group = lifecycleGroupForDelivery(detail);
    if (group !== 'weekly_marketing') eventStepByKey.set(detail, ev.step_id);
    else if (ev.campaign_id === 'weekly_founder') eventStepByKey.set(detail, 'monthly_founder');
    else if (/^w\d_/.test(ev.step_id)) eventStepByKey.set(detail, ev.step_id);
  }
  const keyByMessage = new Map(deliveries.filter((d) => d.provider_message_id).map((d) => [String(d.provider_message_id), String(d.idempotency_key || '')]));
  const deliveriesByEmail = new Map();
  for (const d of deliveries) {
    const email = String(d.recipient || '').toLowerCase();
    const list = deliveriesByEmail.get(email) || [];
    list.push(d);
    deliveriesByEmail.set(email, list);
  }
  const engagement = new Map();
  for (const ev of allEvents) {
    if (!['delivered', 'opened', 'clicked'].includes(ev.kind)) continue;
    const at = ev.occurred_at || ev.createdAt;
    const detail = String(ev.detail || '');
    let idem = known.has(detail) ? detail : keyByMessage.get(String(ev.message_id || '')) || '';
    if (!idem) {
      const group = groups.find((key) => lifecycleEventCampaignIds(key).includes(ev.campaign_id));
      if (ev.kind === 'clicked' && group) {
        const earlier = (deliveriesByEmail.get(String(ev.email || '').toLowerCase()) || []).filter((d) => timeOf(d.createdAt) <= timeOf(at));
        const match = earlier.find((d) => lifecycleStepFromKey(group, String(d.idempotency_key || ''), eventStepByKey.get(String(d.idempotency_key || '')) || '') === ev.step_id) || earlier[0];
        idem = String(match?.idempotency_key || '');
      }
    }
    if (!idem) continue;
    const bucket = engagement.get(idem) || {};
    if (!bucket[ev.kind] || timeOf(at) < timeOf(bucket[ev.kind])) bucket[ev.kind] = at;
    if (ev.kind === 'clicked') bucket.clicks = (bucket.clicks || 0) + 1;
    engagement.set(idem, bucket);
  }
  return deliveries.map((d) => {
    const idem = String(d.idempotency_key || '');
    const group = lifecycleGroupForDelivery(idem);
    const stepId = lifecycleStepFromKey(group, idem, eventStepByKey.get(idem) || '');
    const eng = engagement.get(idem) || {};
    const status = deliveryStatus(d.status);
    return {
      campaign_id: group,
      campaign_name: LIFECYCLE_LABELS[group] || LIFECYCLE_GROUP_NAMES[group] || group,
      email: String(d.recipient || '').toLowerCase(),
      step_id: stepId,
      step_label: lifecycleStepLabel(group, stepId),
      day: null,
      variant: 'a',
      cycle: 0,
      status,
      queued_at: d.createdAt,
      sent_at: d.status === 'sent' ? (d.settled_at || d.updatedAt || d.createdAt) : null,
      delivered_at: eng.delivered || null,
      opened_at: eng.opened || null,
      clicked_at: eng.clicked || null,
      clicks: eng.clicks || 0,
      error: status !== 'sent' ? String(d.last_error || '').slice(0, 200) : '',
      sort_at: timeOf(d.createdAt),
    };
  });
}

async function renewalRows(preloadedEvents = null) {
  const deliveries = await EmailDelivery.find({ source: 'campaign_journey', ...prefixRange('renewal:') }).select('recipient status idempotency_key createdAt updatedAt settled_at last_error').batchSize(5000).lean();
  const keys = deliveries.map((d) => String(d.idempotency_key || '')).filter(Boolean);
  const emails = [...new Set(deliveries.map((d) => String(d.recipient || '').toLowerCase()).filter(Boolean))];
  const engagementKinds = ['delivered', 'opened', 'clicked'];
  let events = [];
  if (preloadedEvents) {
    const keySet = new Set(keys);
    const emailSet = new Set(emails);
    events = preloadedEvents.filter((ev) => ev.campaign_id === RENEWAL_KEY && engagementKinds.includes(ev.kind) && (keySet.has(String(ev.detail || '')) || emailSet.has(String(ev.email || '').trim().toLowerCase())));
  } else if (keys.length || emails.length) {
    events = await CampaignEvent.find({
      campaign_id: RENEWAL_KEY,
      kind: { $in: engagementKinds },
      $or: [...(keys.length ? [{ detail: { $in: keys } }] : []), ...(emails.length ? [{ email: { $in: emails } }] : [])],
    }).select('step_id email kind occurred_at createdAt detail').lean();
  }
  const byKey = new Map();
  const byEmailStep = new Map();
  for (const ev of events) {
    const at = ev.occurred_at || ev.createdAt || null;
    const esKey = `${String(ev.email || '').toLowerCase()}|${ev.step_id || ''}`;
    for (const [map, k] of [[byEmailStep, esKey], ...(ev.detail ? [[byKey, String(ev.detail)]] : [])]) {
      const bucket = map.get(k) || {};
      if (!bucket[ev.kind]) bucket[ev.kind] = at;
      if (ev.kind === 'clicked') bucket.clicks = (bucket.clicks || 0) + 1;
      map.set(k, bucket);
    }
  }
  return deliveries.map((d) => {
    const key = String(d.idempotency_key || '');
    const parsed = parseRenewalDeliveryKey(key);
    const stepId = parsed?.step_id || key.split(':')[1] || '';
    const email = String(d.recipient || '').toLowerCase();
    const eng = byKey.get(key) || byEmailStep.get(`${email}|${stepId}`) || {};
    const status = deliveryStatus(d.status);
    return {
      campaign_id: RENEWAL_KEY,
      campaign_name: RENEWAL_LABEL,
      email,
      step_id: stepId,
      step_label: stepLabelFor(stepId),
      day: null,
      variant: 'a',
      cycle: 0,
      status,
      queued_at: d.createdAt,
      sent_at: d.status === 'sent' ? (d.settled_at || d.updatedAt || d.createdAt) : null,
      delivered_at: eng.delivered || null,
      opened_at: eng.opened || null,
      clicked_at: eng.clicked || null,
      clicks: eng.clicks || 0,
      error: status !== 'sent' ? String(d.last_error || '').slice(0, 200) : '',
      sort_at: timeOf(d.createdAt),
    };
  });
}

const emailSyntaxOk = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
function isInvalidSend(row) {
  if (!emailSyntaxOk(row.email)) return true;
  if (row.status === 'bounced') return true;
  const err = String(row.error || '').toLowerCase();
  return row.status === 'failed' && /(invalid|syntax|recipient|no such|does not exist|not found|undeliverable|unknown user|mailbox|domain|bad email|rejected|bounce)/i.test(err);
}

async function namesFor(rows, keys) {
  const emails = [...new Set(rows.map((row) => String(row.email || '').toLowerCase()))];
  if (!emails.length) return rows;
  const [enrollments, prospects, inquiries, accounts] = await Promise.all([
    keys.length ? EmailCampaignEnrollment.find({ campaign_key: { $in: keys }, email: { $in: emails } }).select('campaign_key email first_name user_id').lean() : [],
    ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name').lean(),
    User.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
  ]);
  const enrollmentBy = new Map(enrollments.map((row) => [row.campaign_key + '|' + String(row.email || '').toLowerCase(), row]));
  const prospectBy = new Map(prospects.map((row) => [String(row.email || '').toLowerCase(), row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountByEmail = new Map(accounts.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));
  const missingIds = [...new Set(enrollments.filter((row) => row.user_id && !accountById.has(String(row.user_id))).map((row) => String(row.user_id)))];
  if (missingIds.length) {
    const extra = await User.find({ _id: { $in: missingIds } }).select('email first_name last_name').lean();
    for (const row of extra) accountById.set(String(row._id), row);
  }
  return rows.map((row) => {
    const email = String(row.email || '').toLowerCase();
    const enrollment = enrollmentBy.get(row.campaign_id + '|' + email);
    const prospect = prospectBy.get(email);
    const account = (enrollment && enrollment.user_id && accountById.get(String(enrollment.user_id))) || accountByEmail.get(email);
    const name = (prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '') || (inquiryBy.get(email) && inquiryBy.get(email).full_name) || (enrollment && enrollment.first_name) || (account ? [account.first_name, account.last_name].filter(Boolean).join(' ') : '');
    return { ...row, name };
  });
}

const ROWS_FRESH_MS = 15 * 1000;
const rowsCache = new Map();

function loadScopeRows(scope, roleIds, groups, renewal, known, now) {
  const held = rowsCache.get(scope);
  if (held && (held.pending || Date.now() - held.at < ROWS_FRESH_MS)) return held.value;
  const value = CampaignEvent.find({}).select('campaign_id step_id variant cycle email kind occurred_at detail message_id createdAt').batchSize(5000).lean().then((events) => Promise.all([
    roleCampaignRows(roleIds, known, now, events),
    lifecycleRows(groups, events),
    renewal ? renewalRows(events) : [],
  ])).then((parts) => parts.flat());
  const entry = { at: Infinity, pending: true, value };
  rowsCache.set(scope, entry);
  value.then(() => {
    entry.at = Date.now();
    entry.pending = false;
  }, () => {
    if (rowsCache.get(scope) === entry) rowsCache.delete(scope);
  });
  return value;
}

export function clearSentEmailHistoryCache() {
  rowsCache.clear();
}

export async function sentEmailHistory({ campaign = 'all', page = 1, limit = 20, search = '', status = 'all' } = {}, now = new Date()) {
  const known = await allCampaigns();
  const roleKeys = known.map((item) => item.key).filter((key) => key !== RENEWAL_KEY);
  const scope = String(campaign || 'all');
  let roleIds = [];
  let groups = [];
  let renewal = false;
  if (scope === 'all') {
    roleIds = roleKeys;
    groups = [...LIFECYCLE_GROUP_KEYS];
    renewal = true;
  } else if (roleKeys.includes(scope)) {
    roleIds = [scope];
  } else if (LIFECYCLE_GROUP_KEYS.includes(scope)) {
    groups = [scope];
  } else if (scope === RENEWAL_KEY) {
    renewal = true;
  } else {
    return null;
  }
  const all = await loadScopeRows(scope, roleIds, groups, renewal, known, now);
  const term = String(search || '').trim().toLowerCase().slice(0, 80);
  let named = all;
  if (term) {
    const nameMatch = { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const found = await Promise.all([
      User.find({ $or: [{ first_name: nameMatch }, { last_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      ProspectContact.find({ $or: [{ first_name: nameMatch }, { last_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      EnterpriseInquiry.find({ $or: [{ full_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      roleIds.length ? EmailCampaignEnrollment.find({ campaign_key: { $in: roleIds }, $or: [{ first_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean() : [],
    ]);
    const namedEmails = new Set(found.flat().map((row) => String(row.email || '').toLowerCase()).filter(Boolean));
    named = await namesFor(all.filter((row) => String(row.email || '').includes(term) || namedEmails.has(String(row.email || '').toLowerCase())), roleIds);
    named = named.filter((row) => String(row.email || '').toLowerCase().includes(term) || String(row.name || '').toLowerCase().includes(term));
  }
  const annotated = named.map((row) => ({ ...row, invalid_email: isInvalidSend(row) }));
  const statusFilter = ['sent', 'queued', 'not_sent', 'invalid'].includes(status) ? status : 'all';
  const filtered = annotated.filter((row) => {
    if (statusFilter === 'sent') return row.status === 'sent';
    if (statusFilter === 'queued') return row.status === 'queued';
    if (statusFilter === 'not_sent') return row.status === 'failed' || row.status === 'bounced';
    if (statusFilter === 'invalid') return row.invalid_email;
    return true;
  }).sort((a, b) => b.sort_at - a.sort_at);
  const size = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(pages, Math.max(1, parseInt(page, 10) || 1));
  let pageRows = filtered.slice((current - 1) * size, current * size);
  if (!term) pageRows = await namesFor(pageRows, roleIds);
  const counts = { all: annotated.length, sent: 0, queued: 0, not_sent: 0 };
  for (const row of annotated) {
    if (row.status === 'sent') counts.sent += 1;
    else if (row.status === 'queued') counts.queued += 1;
    else if (row.status === 'failed' || row.status === 'bounced') counts.not_sent += 1;
  }
  const history = pageRows.map(({ sort_at, ...row }) => row);
  return {
    campaign: scope,
    history,
    history_total: total,
    history_page: current,
    history_pages: pages,
    history_limit: size,
    total_sends: all.length,
    sent_total: counts.sent,
    status_counts: counts,
    not_sent_emails: [...new Set(annotated.filter((row) => row.status === 'failed' || row.status === 'bounced' || row.invalid_email).map((row) => String(row.email || '').toLowerCase()).filter(Boolean))],
    invalid_emails: [...new Set(annotated.filter((row) => row.invalid_email).map((row) => String(row.email || '').toLowerCase()).filter(Boolean))],
  };
}
