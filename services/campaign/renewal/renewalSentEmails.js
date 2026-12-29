import User from '../../../models/User.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignEvent from '../../../models/CampaignEvent.js';
import {
  DAY,
  LEGACY_STEPS,
  RENEWAL_CAMPAIGN_KEY,
  ROLE_LABELS,
  STEP_KEY,
  STEP_PHASE,
  phaseMetaFor,
  stepLabelFor,
} from './renewalConstants.js';
import { parseRenewalDeliveryKey } from './renewalMembership.js';
import { prefixRange, renewalDeliveryKeyFilter } from '../deliveryKeyRange.js';
import { isUserSuspendedOrBlocked } from './renewalAccountGuard.js';

function displayName(user) {
  const full = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
  return full || '';
}

function normalizeStatus(deliveryStatus, engagement) {
  if (deliveryStatus === 'failed' || deliveryStatus === 'uncertain') return deliveryStatus;
  if (deliveryStatus === 'queued' || deliveryStatus === 'sending') return deliveryStatus;
  if (engagement?.clicked) return 'clicked';
  if (engagement?.opened) return 'opened';
  if (engagement?.delivered) return 'delivered';
  return deliveryStatus || 'sent';
}

export async function legacyUpgradeSteps(deliveries = []) {
  const keys = deliveries.map((d) => String(d.idempotency_key || '')).filter((key) => key.startsWith('renewal:upgrade:'));
  if (!keys.length) return new Map();
  const rows = await CampaignEvent.find({ campaign_id: RENEWAL_CAMPAIGN_KEY, kind: 'queued', detail: { $in: keys } }).select('step_id detail').lean();
  return new Map(rows.map((row) => [String(row.detail), LEGACY_STEPS[row.step_id] || row.step_id]));
}

export async function renewalSentEmails({
  page = 1,
  limit = 25,
  search = '',
  status = 'all',
  step = 'all',
  phase = 'all',
  days = 0,
  startDate = null,
  endDate = null,
} = {}, now = new Date()) {
  const dateFilter = {};
  if (!startDate && !endDate && !(Number(days) > 0)) days = 90;
  if (startDate || endDate || Number(days) > 0) {
    const rangeEnd = endDate ? new Date(endDate) : now;
    const rangeStart = startDate
      ? new Date(startDate)
      : new Date(rangeEnd.getTime() - (Math.max(1, Number(days)) - 1) * DAY);
    dateFilter.$gte = rangeStart;
    dateFilter.$lte = rangeEnd;
  }
  const pageSize = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
  const requestedPage = Math.max(1, parseInt(page, 10) || 1);
  const term = String(search || '').trim().toLowerCase();
  const statusFilter = String(status || 'all').trim().toLowerCase();
  const stepFilter = String(step || 'all').trim();
  const phaseFilter = String(phase || 'all').trim().toLowerCase();
  const escape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const deliveryQuery = {
    source: 'campaign_journey',
    ...prefixRange('renewal:'),
    ...(Object.keys(dateFilter).length ? { createdAt: dateFilter } : {}),
  };
  if (stepFilter && stepFilter !== 'all') {
    const stepKey = STEP_KEY[stepFilter] || stepFilter;
    Object.assign(deliveryQuery, renewalDeliveryKeyFilter([stepKey, stepFilter]));
  } else if (phaseFilter && phaseFilter !== 'all') {
    const phaseNumber = phaseFilter === 'phase1' || phaseFilter === '1' ? 1 : phaseFilter === 'phase2' || phaseFilter === '2' ? 2 : phaseFilter === 'phase3' || phaseFilter === '3' ? 3 : 0;
    const stepKeys = Object.entries(STEP_PHASE).filter(([, phase]) => phase === phaseNumber).flatMap(([stepId]) => [STEP_KEY[stepId] || stepId, stepId]);
    if (stepKeys.length) Object.assign(deliveryQuery, renewalDeliveryKeyFilter(stepKeys));
  }
  if (statusFilter === 'sent') deliveryQuery.status = 'sent';
  else if (statusFilter === 'queued') deliveryQuery.status = { $in: ['queued', 'sending'] };
  else if (statusFilter === 'not_sent' || statusFilter === 'failed') deliveryQuery.status = { $in: ['failed', 'uncertain'] };
  if (term) {
    const emailSearch = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(term);
    const named = await User.find(emailSearch
      ? { email: term }
      : {
        $or: [
          { email: { $regex: escape(term), $options: 'i' } },
          { first_name: { $regex: escape(term), $options: 'i' } },
          { last_name: { $regex: escape(term), $options: 'i' } },
        ],
      }).select('email').limit(200).lean();
    const namedEmails = named.map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean);
    deliveryQuery.$or = emailSearch
      ? [
        { recipient: term },
        ...(namedEmails.length ? [{ recipient: { $in: namedEmails } }] : []),
        { subject: { $regex: escape(term), $options: 'i' } },
      ]
      : [
        { recipient: { $regex: escape(term), $options: 'i' } },
        { subject: { $regex: escape(term), $options: 'i' } },
        ...(namedEmails.length ? [{ recipient: { $in: namedEmails } }] : []),
      ];
  }
  if (['delivered', 'opened', 'clicked'].includes(statusFilter)) {
    const engaged = await CampaignEvent.find({
      campaign_id: RENEWAL_CAMPAIGN_KEY,
      kind: statusFilter,
      ...(Object.keys(dateFilter).length ? { createdAt: dateFilter } : {}),
    }).select('detail email').lean();
    const keys = [...new Set(engaged.map((row) => String(row.detail || '')).filter((key) => key.startsWith('renewal:')))];
    const emails = [...new Set(engaged.map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean))];
    deliveryQuery.$and = [{ $or: [
      ...(keys.length ? [{ idempotency_key: { $in: keys } }] : []),
      ...(emails.length ? [{ recipient: { $in: emails } }] : []),
      { _id: { $exists: false } },
    ] }];
  }

  const countQuery = { ...deliveryQuery };
  delete countQuery.status;
  const [deliveryTotal, statusGroups] = await Promise.all([
    EmailDelivery.countDocuments(deliveryQuery),
    EmailDelivery.aggregate([
      { $match: countQuery },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
  ]);
  const totalPagesForSkip = Math.max(1, Math.ceil(deliveryTotal / pageSize));
  const pageForSkip = Math.min(totalPagesForSkip, requestedPage);
  const deliveries = await EmailDelivery.find(deliveryQuery)
    .select('recipient subject status idempotency_key createdAt updatedAt settled_at last_error')
    .sort({ createdAt: -1 })
    .skip((pageForSkip - 1) * pageSize)
    .limit(pageSize)
    .lean();
  const pageKeys = deliveries.map((row) => String(row.idempotency_key || '')).filter(Boolean);
  const pageEmailsForEvents = [...new Set(deliveries.map((row) => String(row.recipient || '').trim().toLowerCase()).filter(Boolean))];
  const events = pageKeys.length || pageEmailsForEvents.length
    ? await CampaignEvent.find({
      campaign_id: RENEWAL_CAMPAIGN_KEY,
      kind: { $in: ['queued', 'sent', 'delivered', 'opened', 'clicked', 'bounced', 'failed', 'unsubscribed'] },
      $or: [
        ...(pageKeys.length ? [{ detail: { $in: pageKeys } }] : []),
        ...(pageEmailsForEvents.length ? [{ email: { $in: pageEmailsForEvents } }] : []),
      ],
    }).select('step_id email kind occurred_at createdAt detail').lean()
    : [];

  const legacySteps = await legacyUpgradeSteps(deliveries);
  const engagementByKey = new Map();
  const engagementByEmailStep = new Map();
  for (const ev of events) {
    if (!['delivered', 'opened', 'clicked', 'bounced', 'unsubscribed'].includes(ev.kind)) continue;
    const email = String(ev.email || '').trim().toLowerCase();
    const esKey = `${email}|${ev.step_id || ''}`;
    const bucket = engagementByEmailStep.get(esKey) || {};
    const ts = ev.occurred_at || ev.createdAt || null;
    if (!bucket[ev.kind]) bucket[ev.kind] = ts;
    engagementByEmailStep.set(esKey, bucket);
    if (ev.detail) {
      const kBucket = engagementByKey.get(String(ev.detail)) || {};
      if (!kBucket[ev.kind]) kBucket[ev.kind] = ts;
      engagementByKey.set(String(ev.detail), kBucket);
    }
  }

  const seenKeys = new Set();
  const rawRows = [];

  for (const d of deliveries) {
    const key = String(d.idempotency_key || '');
    const parsed = parseRenewalDeliveryKey(key);
    const stepId = legacySteps.get(key) || parsed?.step_id || key.split(':')[1] || '';
    const email = String(d.recipient || '').trim().toLowerCase();
    seenKeys.add(key);
    const eng = engagementByKey.get(key) || engagementByEmailStep.get(`${email}|${stepId}`) || {};
    const phaseMeta = phaseMetaFor(stepId);
    rawRows.push({
      id: String(d._id || key),
      idempotency_key: key,
      user_id: parsed?.user_id || '',
      email,
      subject: String(d.subject || ''),
      step_id: stepId,
      step: stepLabelFor(stepId),
      phase: phaseMeta.phase,
      phase_key: phaseMeta.key,
      phase_label: phaseMeta.label,
      delivery_status: d.status,
      status: normalizeStatus(d.status, eng),
      sent_at: d.status === 'sent' ? (d.settled_at || d.updatedAt || d.createdAt) : null,
      delivered_at: eng.delivered || null,
      opened_at: eng.opened || null,
      clicked_at: eng.clicked || null,
      created_at: d.createdAt,
      error: ['failed', 'uncertain', 'queued', 'sending'].includes(d.status) ? String(d.last_error || '').slice(0, 220) : '',
    });
  }

  for (const ev of events) {
    if (!['sent', 'queued', 'failed'].includes(ev.kind)) continue;
    if (!seenKeys.has(String(ev.detail || ''))) continue;
    const key = String(ev.detail || '');
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);
    const parsed = key ? parseRenewalDeliveryKey(key) : null;
    const stepId = LEGACY_STEPS[ev.step_id] || ev.step_id || parsed?.step_id || '';
    const email = String(ev.email || '').trim().toLowerCase();
    const eng = engagementByEmailStep.get(`${email}|${stepId}`) || {};
    const phaseMeta = phaseMetaFor(stepId);
    rawRows.push({
      id: String(ev._id || key || `${email}-${stepId}-${ev.createdAt}`),
      idempotency_key: key,
      user_id: parsed?.user_id || '',
      email,
      subject: '',
      step_id: stepId,
      step: stepLabelFor(stepId),
      phase: phaseMeta.phase,
      phase_key: phaseMeta.key,
      phase_label: phaseMeta.label,
      delivery_status: ev.kind,
      status: normalizeStatus(ev.kind, eng),
      sent_at: ev.kind === 'sent' ? (ev.occurred_at || ev.createdAt) : null,
      delivered_at: eng.delivered || null,
      opened_at: eng.opened || null,
      clicked_at: eng.clicked || null,
      created_at: ev.occurred_at || ev.createdAt,
      error: ev.kind === 'failed' ? String(ev.detail || '').slice(0, 220) : '',
    });
  }

  const emails = [...new Set(rawRows.map((r) => r.email).filter(Boolean))];
  const users = emails.length
    ? await User.find({ email: { $in: emails } })
      .select('_id email first_name last_name role is_active suspended_at suspended_reason')
      .lean()
    : [];
  const userByEmail = new Map(users.map((u) => [String(u.email || '').trim().toLowerCase(), u]));

  const enriched = rawRows.map((row) => {
    const u = userByEmail.get(row.email);
    const role = String(u?.role || '');
    return {
      ...row,
      user_id: row.user_id || (u?._id ? String(u._id) : ''),
      contact_name: u ? displayName(u) : '',
      role,
      role_label: ROLE_LABELS[role] || (role ? role.replaceAll('_', ' ') : 'Member'),
      account_suspended: u ? isUserSuspendedOrBlocked(u) : false,
    };
  }).sort((a, b) => new Date(b.sent_at || b.created_at || 0).getTime() - new Date(a.sent_at || a.created_at || 0).getTime());

  const statusCounts = { all: 0, sent: 0, queued: 0, not_sent: 0 };
  for (const row of statusGroups) {
    const count = row.count || 0;
    statusCounts.all += count;
    if (row._id === 'sent') statusCounts.sent += count;
    else if (row._id === 'queued' || row._id === 'sending') statusCounts.queued += count;
    else if (row._id === 'failed' || row._id === 'uncertain') statusCounts.not_sent += count;
  }

  const filtered = enriched.filter((row) => {
    if (phaseFilter && phaseFilter !== 'all' && row.phase_key !== phaseFilter && String(row.phase) !== phaseFilter) return false;
    if (statusFilter === 'delivered') return Boolean(row.delivered_at);
    if (statusFilter === 'opened') return Boolean(row.opened_at);
    if (statusFilter === 'clicked') return Boolean(row.clicked_at);
    return true;
  });

  const total = deliveryTotal;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(totalPages, requestedPage);
  const items = filtered;

  return {
    campaign_key: RENEWAL_CAMPAIGN_KEY,
    items,
    history: items,
    total,
    page: currentPage,
    pageSize,
    limit: pageSize,
    totalPages,
    pages: totalPages,
    status_counts: statusCounts,
  };
}
