import User from '../../../models/User.js';
import Subscription from '../../../models/Subscription.js';
import ClientSubscription from '../../../models/ClientSubscription.js';
import SubscriptionPayment from '../../../models/SubscriptionPayment.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import CampaignEvent from '../../../models/CampaignEvent.js';
import { monthlyMrrCentsForProfessionalSub } from '../../billing/plans.js';
import { monthlyMrrCentsForClientSub } from '../../client/plans.js';
import { DAY, LEGACY_STEPS, PHASE_META, RENEWAL_CAMPAIGN_KEY, STEP_LABELS, phaseMetaFor } from './renewalConstants.js';
import { parseRenewalDeliveryKey } from './renewalMembership.js';
import { activeRenewalSteps } from './renewalTemplates.js';
import { legacyUpgradeSteps, renewalSentEmails } from './renewalSentEmails.js';
import { prefixRange } from '../deliveryKeyRange.js';

function rate(part, whole) {
  return whole ? part / whole : 0;
}

function parseRenewalStep(key) {
  return parseRenewalDeliveryKey(key)?.step_id || '';
}

export async function renewalAnalytics({
  days = 30,
  startDate = null,
  endDate = null,
  historyPage = 1,
  historyLimit = 25,
  historySearch = '',
  historyStatus = 'all',
  profession = '',
  allTime = false,
  includeHistory = true,
} = {}, now = new Date()) {
  const rangeEnd = endDate ? new Date(endDate) : now;
  const rangeStart = allTime && !startDate ? new Date(0) : (startDate ? new Date(startDate) : new Date(rangeEnd.getTime() - (days - 1) * DAY));
  const eventFilter = { campaign_id: RENEWAL_CAMPAIGN_KEY, createdAt: { $gte: rangeStart, $lte: rangeEnd } };
  const [rawEvents, deliveries, payments, sentPage] = await Promise.all([
    CampaignEvent.find(eventFilter).select('step_id email kind occurred_at createdAt detail link').batchSize(5000).lean(),
    EmailDelivery.find({
      source: 'campaign_journey',
      ...prefixRange('renewal:'),
      createdAt: { $gte: rangeStart, $lte: rangeEnd },
    }).select('recipient status idempotency_key createdAt updatedAt last_error').lean(),
    SubscriptionPayment.find({
      paid_at: { $gte: rangeStart, $lte: rangeEnd },
      amount_cents: { $gt: 0 },
      campaign_id: RENEWAL_CAMPAIGN_KEY,
    }).select('user_id amount_cents billing_reason revenue_kind plan_key audience paid_at createdAt campaign_id step_id').lean(),
    includeHistory
      ? renewalSentEmails({
        page: historyPage,
        limit: historyLimit,
        search: historySearch,
        status: historyStatus,
      }, now)
      : Promise.resolve({ items: [], total: 0, page: 1, pageSize: historyLimit, totalPages: 1 }),
  ]);

  const activeSteps = activeRenewalSteps();
  const activeStepIds = new Set([...activeSteps.map((step) => step.id), 'retired_upgrade']);
  let events = rawEvents.map((e) => (LEGACY_STEPS[e.step_id] ? { ...e, step_id: LEGACY_STEPS[e.step_id] } : e));
  const legacySteps = await legacyUpgradeSteps(deliveries);
  const stepOf = (d) => legacySteps.get(String(d.idempotency_key)) || parseRenewalStep(d.idempotency_key);
  const sentDeliveries = deliveries.filter((d) => d.status === 'sent' && activeStepIds.has(stepOf(d)));
  const failedDeliveries = deliveries.filter((d) => ['failed', 'uncertain'].includes(d.status) && activeStepIds.has(stepOf(d)));
  const skippedDeliveries = failedDeliveries.filter((d) => /no longer|waited more than 14 days|not sent|skipped|window/i.test(String(d.last_error || '')));
  const realFailed = failedDeliveries.filter((d) => !skippedDeliveries.includes(d));
  const queuedDeliveries = deliveries.filter((d) => ['queued', 'sending'].includes(d.status) && activeStepIds.has(stepOf(d)));
  const deliveryKeys = new Set(sentDeliveries.map((d) => String(d.idempotency_key)));
  let sentRows = [
    ...sentDeliveries.map((d) => ({
      step_id: stepOf(d),
      email: String(d.recipient || '').toLowerCase(),
      occurred_at: d.updatedAt,
      createdAt: d.createdAt,
    })),
    ...events
      .filter((e) => e.kind === 'sent' && activeStepIds.has(e.step_id) && !(e.detail && deliveryKeys.has(String(e.detail))))
      .map((e) => ({
        step_id: e.step_id,
        email: String(e.email || '').toLowerCase(),
        occurred_at: e.occurred_at,
        createdAt: e.createdAt,
      })),
  ];

  const wantedRole = String(profession || '').trim();
  if (wantedRole && wantedRole !== 'all') {
    const wanted = wantedRole === 'realtor' ? 'agent' : wantedRole;
    const emails = [...new Set([...sentRows, ...events].map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
    const people = emails.length ? await User.find({ email: { $in: emails } }).select('email role').lean() : [];
    const roleBy = new Map(people.map((person) => [String(person.email || '').toLowerCase(), person.role === 'realtor' ? 'agent' : person.role]));
    const matches = (email) => roleBy.get(String(email || '').toLowerCase()) === wanted;
    sentRows = sentRows.filter((row) => matches(row.email));
    events = events.filter((row) => matches(row.email));
  }
  const sentCount = sentRows.length;
  const deliveredEvents = events.filter((e) => e.kind === 'delivered');
  const openedEvents = events.filter((e) => e.kind === 'opened');
  const delivered = deliveredEvents.length;
  const openedEmails = new Set(openedEvents.map((e) => e.email));
  const clickEvents = events.filter((e) => e.kind === 'clicked');
  const clickers = new Set(clickEvents.map((e) => e.email));
  const unsubscribed = new Set(events.filter((e) => e.kind === 'unsubscribed').map((e) => e.email));
  const complained = new Set(events.filter((e) => e.kind === 'complained').map((e) => e.email));
  const recipients = new Set(sentRows.map((e) => e.email).filter(Boolean));

  const renewalRevenueCents = payments.reduce((sum, p) => sum + Number(p.amount_cents || 0), 0);
  const upgradePayments = payments.filter((p) => p.revenue_kind === 'upgrade');
  const cyclePayments = payments.filter((p) => p.billing_reason === 'subscription_cycle' || p.revenue_kind === 'renewal');
  const attributedUserIds = [...new Set(payments.map((p) => String(p.user_id || '')).filter(Boolean))];
  const [activeProSubs, activeClientSubs] = attributedUserIds.length
    ? await Promise.all([
      Subscription.find({ user_id: { $in: attributedUserIds }, status: 'active' }).select('user_id plan_key billing_period cancel_at_period_end').lean(),
      ClientSubscription.find({ user_id: { $in: attributedUserIds }, status: 'active' }).select('user_id tier billing_period cancel_at_period_end').lean(),
    ])
    : [[], []];
  const renewalMrrCents = [
    ...activeProSubs.map((s) => monthlyMrrCentsForProfessionalSub(s)),
    ...activeClientSubs.map((s) => monthlyMrrCentsForClientSub(s)),
  ].reduce((sum, cents) => sum + Number(cents || 0), 0);

  const winbackSentRows = sentRows.filter((e) => e.step_id === 'cancellation_winback' || e.step_id === 'trial_winback');
  const winbackSent = winbackSentRows.length;
  const winbackAt = new Map();
  for (const row of winbackSentRows) {
    const email = String(row.email || '').toLowerCase();
    const at = new Date(row.occurred_at || row.createdAt || 0).getTime();
    if (!email || !at) continue;
    if (!winbackAt.has(email) || at < winbackAt.get(email)) winbackAt.set(email, at);
  }
  const winbackUsers = winbackAt.size
    ? await User.find({ email: { $in: [...winbackAt.keys()] } }).select('_id email').lean()
    : [];
  const winbackUserAt = new Map(winbackUsers.map((u) => [String(u._id), winbackAt.get(String(u.email || '').toLowerCase())]));
  const winbackConversions = payments.filter((p) => {
    const at = winbackUserAt.get(String(p.user_id || ''));
    return at && new Date(p.paid_at || p.createdAt).getTime() >= at;
  }).length;

  const retiredSteps = sentRows.some((e) => e.step_id === 'retired_upgrade')
    ? [{ id: 'retired_upgrade', phase: 3, phase_label: phaseMetaFor(3).label, group: 'phase3', audience: 'professional', label: STEP_LABELS.retired_upgrade }]
    : [];
  const steps = [...activeSteps, ...retiredSteps].map((step) => {
    const stepEvents = events.filter((e) => e.step_id === step.id);
    const stepSent = sentRows.filter((e) => e.step_id === step.id).length;
    const stepFailed = failedDeliveries.filter((d) => stepOf(d) === step.id).length;
    const stepQueued = queuedDeliveries.filter((d) => stepOf(d) === step.id).length;
    const stepDelivered = stepEvents.filter((e) => e.kind === 'delivered').length;
    const stepOpened = new Set(stepEvents.filter((e) => e.kind === 'opened').map((e) => e.email)).size;
    const stepClickers = new Set(stepEvents.filter((e) => e.kind === 'clicked').map((e) => e.email)).size;
    const stepUnsub = new Set(stepEvents.filter((e) => e.kind === 'unsubscribed').map((e) => e.email)).size;
    return {
      id: step.id,
      phase: step.phase,
      phase_label: step.phase_label,
      group: step.group,
      audience: step.audience,
      label: step.label,
      sent: stepSent,
      failed: stepFailed,
      queued: stepQueued,
      delivered: stepDelivered,
      opened: stepOpened,
      open_rate: rate(stepOpened, stepSent),
      clickers: stepClickers,
      click_rate: rate(stepClickers, stepSent),
      unsubscribed: stepUnsub,
    };
  });

  const phaseOfStep = (stepId) => phaseMetaFor(stepId).phase;
  const phases = [1, 2, 3].map((num) => {
    const list = steps.filter((s) => s.phase === num && s.id !== 'retired_upgrade');
    const sent = list.reduce((sum, s) => sum + s.sent, 0);
    const failed = list.reduce((sum, s) => sum + (s.failed || 0), 0);
    const queued = list.reduce((sum, s) => sum + (s.queued || 0), 0);
    const opened = list.reduce((sum, s) => sum + s.opened, 0);
    const clickersSum = list.reduce((sum, s) => sum + s.clickers, 0);
    const deliveredPhase = list.reduce((sum, s) => sum + (s.delivered || 0), 0);
    const unsubscribedPhase = list.reduce((sum, s) => sum + (s.unsubscribed || 0), 0);
    const recipientsPhase = new Set(sentRows.filter((e) => e.step_id !== 'retired_upgrade' && phaseOfStep(e.step_id) === num).map((e) => e.email).filter(Boolean)).size;
    const retiredSent = steps.filter((s) => s.phase === num && s.id === 'retired_upgrade').reduce((sum, s) => sum + s.sent, 0);
    return {
      ...PHASE_META[num],
      steps: list.length,
      sent,
      failed,
      queued,
      retired_sent: retiredSent,
      current_sent: sent,
      opened,
      clickers: clickersSum,
      open_rate: rate(opened, sent),
      click_rate: rate(clickersSum, sent),
      delivered: deliveredPhase,
      unsubscribed: unsubscribedPhase,
      recipients: recipientsPhase,
    };
  });

  const phaseDaily = { phase1: new Map(), phase2: new Map(), phase3: new Map() };
  const dayMap = new Map();
  const totalDays = Math.min(90, Math.max(1, Math.ceil((rangeEnd.getTime() - rangeStart.getTime()) / DAY) + 1));
  const daily = [];
  for (let i = 0; i < totalDays; i += 1) {
    const date = new Date(rangeStart.getTime() + i * DAY).toISOString().slice(0, 10);
    const row = { date, sent: 0, failed: 0, queued: 0, delivered: 0, opened: 0, clicks: 0, renewals: 0, upgrades: 0 };
    daily.push(row);
    dayMap.set(date, row);
    for (const key of Object.keys(phaseDaily)) phaseDaily[key].set(date, { date, sent: 0, failed: 0, queued: 0, delivered: 0, opened: 0, clicks: 0 });
  }
  const phaseDay = (stepId, at) => phaseDaily[phaseMetaFor(stepId).key]?.get(new Date(at).toISOString().slice(0, 10));
  for (const e of sentRows) {
    if (e.step_id === 'retired_upgrade') continue;
    const d = phaseDay(e.step_id, e.occurred_at || e.createdAt);
    if (d) d.sent += 1;
  }
  for (const delivery of failedDeliveries) {
    if (stepOf(delivery) === 'retired_upgrade') continue;
    const d = phaseDay(stepOf(delivery), delivery.updatedAt || delivery.createdAt);
    if (d) d.failed += 1;
  }
  for (const delivery of queuedDeliveries) {
    if (stepOf(delivery) === 'retired_upgrade') continue;
    const d = phaseDay(stepOf(delivery), delivery.createdAt);
    if (d) d.queued += 1;
  }
  for (const e of deliveredEvents) {
    if (e.step_id === 'retired_upgrade') continue;
    const d = phaseDay(e.step_id, e.occurred_at || e.createdAt);
    if (d) d.delivered += 1;
  }
  for (const e of openedEvents) {
    if (e.step_id === 'retired_upgrade') continue;
    const d = phaseDay(e.step_id, e.occurred_at || e.createdAt);
    if (d) d.opened += 1;
  }
  for (const e of clickEvents) {
    if (e.step_id === 'retired_upgrade') continue;
    const d = phaseDay(e.step_id, e.occurred_at || e.createdAt);
    if (d) d.clicks += 1;
  }
  for (const e of sentRows) {
    const d = dayMap.get(new Date(e.occurred_at || e.createdAt).toISOString().slice(0, 10));
    if (d) d.sent += 1;
  }
  for (const delivery of failedDeliveries) {
    const d = dayMap.get(new Date(delivery.updatedAt || delivery.createdAt).toISOString().slice(0, 10));
    if (d) d.failed += 1;
  }
  for (const delivery of queuedDeliveries) {
    const d = dayMap.get(new Date(delivery.createdAt).toISOString().slice(0, 10));
    if (d) d.queued += 1;
  }
  for (const e of deliveredEvents) {
    const d = dayMap.get(new Date(e.occurred_at || e.createdAt).toISOString().slice(0, 10));
    if (d) d.delivered += 1;
  }
  for (const e of openedEvents) {
    const d = dayMap.get(new Date(e.occurred_at || e.createdAt).toISOString().slice(0, 10));
    if (d) d.opened += 1;
  }
  for (const e of clickEvents) {
    const d = dayMap.get(new Date(e.occurred_at || e.createdAt).toISOString().slice(0, 10));
    if (d) d.clicks += 1;
  }
  for (const p of cyclePayments) {
    const d = dayMap.get(new Date(p.paid_at || p.createdAt).toISOString().slice(0, 10));
    if (d) d.renewals += 1;
  }
  for (const p of upgradePayments) {
    const d = dayMap.get(new Date(p.paid_at || p.createdAt).toISOString().slice(0, 10));
    if (d) d.upgrades += 1;
  }

  return {
    campaign_key: RENEWAL_CAMPAIGN_KEY,
    totals: {
      sent: sentCount,
      failed: realFailed.length,
      skipped: skippedDeliveries.length,
      queued: queuedDeliveries.length,
      recipients: recipients.size,
      delivered,
      delivery_rate: rate(delivered, sentCount),
      opened: openedEmails.size,
      open_rate: rate(openedEmails.size, sentCount),
      clicks: clickEvents.length,
      clickers: clickers.size,
      click_rate: rate(clickers.size, sentCount),
      unsubscribed: unsubscribed.size,
      unsubscribe_rate: rate(unsubscribed.size, recipients.size),
      complained: complained.size,
      complaint_rate: rate(complained.size, sentCount),
      renewals_attributed: cyclePayments.length,
      upgrades_attributed: upgradePayments.length,
      winback_sent: winbackSent,
      winback_conversions: winbackConversions,
      renewal_revenue_cents: renewalRevenueCents,
      renewal_mrr_cents: renewalMrrCents,
      active_pro_subscriptions: activeProSubs.length,
      active_client_subscriptions: activeClientSubs.length,
    },
    tracking: {
      delivery: sentCount === 0 || delivered > 0,
      opens: sentCount === 0 || openedEmails.size > 0,
      clicks: sentCount === 0 || clickEvents.length > 0,
    },
    phases,
    steps,
    daily,
    phase_daily: Object.fromEntries(Object.entries(phaseDaily).map(([key, map]) => [key, [...map.values()]])),
    emails: [...recipients],
    history: sentPage.items,
    history_total: sentPage.total,
    history_page: sentPage.page,
    history_page_size: sentPage.pageSize,
    history_pages: sentPage.totalPages,
  };
}
