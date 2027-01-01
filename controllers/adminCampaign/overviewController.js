import { allCampaigns, campaignLabel, importedBatches, resolveCampaign, stepsFor } from '../../services/campaign/campaignCatalog.js';
import CampaignRelease from '../../models/CampaignRelease.js';
import CampaignEvent from '../../models/CampaignEvent.js';
import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import ProspectContact from '../../models/ProspectContact.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import NewsletterSubscriber from '../../models/NewsletterSubscriber.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import EmailSuppression from '../../models/EmailSuppression.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import CampaignTemplate from '../../models/CampaignTemplate.js';
import { campaignStats, emailedNoClickPeople } from '../../services/campaign/campaignStats.js';
import { lifecycleChartStats, lifecycleCurrentEmails, prefetchLifecycleSent } from '../../services/campaign/lifecycleAdmin/lifecycleData.js';
import { LIFECYCLE_GROUP_KEYS } from '../../services/campaign/lifecycleTemplates.js';
import { renewalAnalytics } from '../../services/campaign/renewal/renewalAnalytics.js';
import { renewalCurrentEmails } from '../../services/campaign/subscriptionRenewal.js';
const LIFECYCLE_LABELS = {
  trial_sequence: 'Free trial conversion',
  free_profile: 'Free profile conversion',
  weekly_marketing: 'Weekly & founder emails',
  behavioral_automation: 'Behavioral automation',
};
import { nextWeekdayWindow } from '../../services/campaign/campaignSchedule.js';
import { automatedCampaignResults, rangeFromQuery } from '../../services/campaign/automatedCampaignResults.js';
import { billingHealth } from '../../services/billing/stripeReconcileService.js';

export function uniqueStudioContactCount(groups) {
  const emails = new Set();
  for (const list of groups || []) {
    for (const email of list || []) {
      const value = String(email || '').trim().toLowerCase();
      if (value) emails.add(value);
    }
  }
  return emails.size;
}

export function uniqueAudienceCount(emails, suppressed = new Set()) {
  const seen = new Set();
  for (const email of emails || []) {
    const value = String(email || '').trim().toLowerCase();
    if (!value || suppressed.has(value)) continue;
    seen.add(value);
  }
  return seen.size;
}

export function mergeAutomatedDelivered(baseDelivered, lifecycleCharts, renewalDelivered) {
  return (baseDelivered || 0)
    + (lifecycleCharts || []).reduce((total, chart) => total + (chart?.totals?.delivered || 0), 0)
    + (renewalDelivered || 0);
}
import { campaignDeliveryKey } from '../../services/campaign/campaignCore.js';
import { TORONTO, campaignNotFound, releaseRows, releaseMap, sendMoment } from './helpers.js';

async function overviewActions(now, releaseByKey, campaigns, allEnrollments) {
  const keys = campaigns.map((c) => c.key);
  const keySet = new Set(keys);
  const enrollments = allEnrollments.filter((row) => row.status === 'active' && keySet.has(row.campaign_key));
  const campaignByKey = new Map(campaigns.map((item) => [item.key, item]));
  const currentKey = (row) => {
    const step = stepsFor(campaignByKey.get(row.campaign_key))[row.step_index];
    return step ? campaignDeliveryKey(row.campaign_key, step.id, row.email, row.variant, row.enrollment_cycle) : '';
  };
  const deliveryKeys = enrollments.map(currentKey).filter(Boolean);
  const [clickerEmails, templates, inFlightRows] = await Promise.all([
    CampaignEvent.distinct('email', { kind: 'clicked', campaign_id: { $in: keys } }),
    CampaignTemplate.find({ campaign_key: { $in: keys }, status: { $in: ['draft', 'published'] } }).select('campaign_key step_id variant status revision').lean(),
    deliveryKeys.length
      ? EmailDelivery.find({ source: 'campaign', status: { $in: ['queued', 'sending', 'sent'] }, idempotency_key: { $in: deliveryKeys } }).select('idempotency_key').lean()
      : [],
  ]);
  const inFlight = new Set(inFlightRows.map((row) => row.idempotency_key));
  const schedule = new Map(keys.map((key) => [key, { active: 0, confirming: 0, due: 0, next_at: null }]));
  for (const row of enrollments) {
    const entry = schedule.get(row.campaign_key);
    entry.active += 1;
    if (inFlight.has(currentKey(row))) {
      entry.confirming += 1;
      continue;
    }
    const at = row.next_send_at ? new Date(row.next_send_at) : null;
    if (!at) continue;
    if (at.getTime() <= now.getTime()) entry.due += 1;
    if (!entry.next_at || at < entry.next_at) entry.next_at = at;
  }
  const emails = clickerEmails.map((email) => String(email || '').toLowerCase()).filter(Boolean);
  const users = emails.length ? await User.find({ email: { $in: emails } }).select('email').lean() : [];
  const known = new Set(users.map((user) => String(user.email || '').toLowerCase()));
  const drafts = templates.filter((row) => row.status === 'draft');
  const published = templates.filter((row) => row.status === 'published');
  const publishedRevision = new Map(published.map((row) => [`${row.campaign_key}|${row.step_id}|${row.variant || ''}`, row.revision || 0]));
  const unpublished = new Map();
  for (const row of drafts) {
    const revision = publishedRevision.get(`${row.campaign_key}|${row.step_id}|${row.variant || ''}`);
    if (revision === undefined || revision < (row.revision || 0)) unpublished.set(row.campaign_key, (unpublished.get(row.campaign_key) || 0) + 1);
  }
  const open = nextWeekdayWindow(now, TORONTO);
  return {
    window: { open: open.getTime() === now.getTime(), opens_at: sendMoment(now), zone: TORONTO },
    next_sends: keys.filter((key) => schedule.get(key).active).map((key) => {
      const row = schedule.get(key);
      const release = releaseByKey.get(key);
      return {
        key,
        live: release?.status === 'live' && !release?.paused,
        active: row.active,
        confirming: row.confirming,
        due: row.due,
        next_at: row.next_at,
        send_at: row.next_at ? sendMoment(row.next_at.getTime() > now.getTime() ? row.next_at : now) : null,
      };
    }),
    clicked_unsigned: emails.filter((email) => !known.has(email)).length,
    unpublished: keys.map((key) => ({ key, count: unpublished.get(key) || 0 })).filter((row) => row.count),
    webhook_configured: Boolean(String(process.env.RESEND_WEBHOOK_SECRET || '').trim()),
    billing: await billingHealth().catch(() => null),
  };
}

const MONEY_FIELDS = ['signups', 'trials', 'conversions', 'new_customers', 'renewals', 'subscription_upgrades', 'revenue_cents', 'first_revenue_cents', 'renewal_revenue_cents', 'upgrade_revenue_cents', 'refunded_cents', 'mrr_cents', 'expected_earnings_cents', 'possible_earnings_cents'];

/** Put real signup and revenue results on the automated campaign rows, and add them to the totals. */
async function withAutomatedResults(rows, totals, range) {
  const keys = rows.map((row) => row.key).filter(Boolean);
  const results = await automatedCampaignResults(keys, range).catch(() => new Map());
  for (const row of rows) {
    const real = results.get(row.key);
    if (real) Object.assign(row, real);
  }
  if (totals) {
    for (const field of MONEY_FIELDS) {
      totals[field] = (totals[field] || 0) + rows.reduce((sum, row) => sum + (results.get(row.key)?.[field] || 0), 0);
    }
  }
  return rows;
}

export async function adminCampaignOverview(req, res) {
  const requested = String(req.query?.campaign || '');
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
  const profession = String(req.query.profession || req.query.role || '').trim();
  const part = String(req.query.part || '');
  const earlyNow = new Date();
  const earlyStats = requested || part === 'charts' ? null : campaignStats([], { days, profession });
  if (earlyStats) earlyStats.catch(() => {});
  const earlyAutomated = requested || part === 'summary' ? null : Promise.all([
    Promise.all([
      Promise.all(LIFECYCLE_GROUP_KEYS.map((key) => lifecycleChartStats(key, { days, profession }).catch(() => null))),
      renewalAnalytics({ days, profession, includeHistory: false }).catch(() => null),
    ]),
    Promise.all([
      Promise.all(LIFECYCLE_GROUP_KEYS.map((key) => lifecycleChartStats(key, { days, profession, allTime: true }).catch(() => null))),
      renewalAnalytics({ days, profession, allTime: true, includeHistory: false }).catch(() => null),
    ]),
  ]).then(([charts, totalsPart]) => {
    const emails = [
      ...(totalsPart[0] || []).map((c) => c?.emails || []),
      totalsPart[1]?.emails || [],
    ];
    return [charts, totalsPart, emails];
  });
  if (earlyAutomated) earlyAutomated.catch(() => {});
  const [campaigns, releases, allEnrollments] = await Promise.all([
    allCampaigns(),
    releaseRows(),
    EmailCampaignEnrollment.find({}).select('campaign_key email status journey variant step_index next_send_at enrollment_cycle').batchSize(5000).lean(),
  ]);
  const scope = campaigns.some((c) => c.key === requested) ? [requested] : [];
  const now = earlyNow;
  const releaseByKey = releaseMap(releases);
  const enrolledByKey = new Map();
  const statusCounts = new Map();
  const stepCountsMap = new Map();
  const enrolledSet = new Set();
  const activeEmailSet = new Set();
  const activeEnrollments = [];
  for (const row of allEnrollments) {
    const key = row.campaign_key;
    const status = row.status;
    const email = String(row.email || '').toLowerCase();
    if (email) enrolledSet.add(email);
    statusCounts.set(`${key}|${status}`, (statusCounts.get(`${key}|${status}`) || 0) + 1);
    if (status === 'active' || status === 'paused') {
      enrolledByKey.set(key, (enrolledByKey.get(key) || 0) + 1);
      if (email) activeEmailSet.add(email);
      if (row.journey === 'acquisition') {
        stepCountsMap.set(`${key}|${row.step_index}`, (stepCountsMap.get(`${key}|${row.step_index}`) || 0) + 1);
      }
    }
    if (status === 'active') activeEnrollments.push(row);
  }
  const allBatchIds = campaigns.map((c) => c.import_batch).filter(Boolean);
  const waitingBatches = campaigns.filter((c) => c.import_batch && !enrolledByKey.get(c.key)).map((c) => c.import_batch);
  const includeAutomated = !scope.length && part !== 'summary';
  const [[stats, actions, waitingEmails, batchCounts], automatedParts] = await Promise.all([
    Promise.all([
      !scope.length && earlyStats ? earlyStats : campaignStats(scope, { known: campaigns, days, profession }),
      overviewActions(now, releaseByKey, campaigns, activeEnrollments),
      waitingBatches.length ? ProspectContact.distinct('email', { import_batch: { $in: waitingBatches } }) : [],
      allBatchIds.length ? ProspectContact.aggregate([{ $match: { import_batch: { $in: allBatchIds } } }, { $group: { _id: '$import_batch', count: { $sum: 1 } } }]) : [],
    ]),
    !includeAutomated
      ? [[[], null], [[], null], []]
      : earlyAutomated || Promise.all([
        Promise.all([
          Promise.all(LIFECYCLE_GROUP_KEYS.map((key) => lifecycleChartStats(key, { days, profession }).catch(() => null))),
          renewalAnalytics({ days, profession, includeHistory: false }).catch(() => null),
        ]),
        Promise.all([
          Promise.all(LIFECYCLE_GROUP_KEYS.map((key) => lifecycleChartStats(key, { days, profession, allTime: true }).catch(() => null))),
          renewalAnalytics({ days, profession, allTime: true, includeHistory: false }).catch(() => null),
        ]),
        Promise.all([
          ...LIFECYCLE_GROUP_KEYS.map((key) => lifecycleCurrentEmails(key, now).catch(() => [])),
          renewalCurrentEmails(now).catch(() => []),
        ]),
      ]),
  ]);
  const [[lifecycleCharts, renewalChart], [lifecycleTotals, renewalTotals], automatedEmails] = automatedParts;
  const { totals, roles } = stats;
  const graphDaily = new Map((stats.daily || []).map((row) => [row.date, { ...row }]));
  const graphRoles = [...roles];
  const addDaily = (rows, pick) => {
    for (const row of rows || []) {
      const day = graphDaily.get(row.date);
      if (!day) continue;
      const values = pick(row);
      day.sent += values.sent || 0;
      day.queued += values.queued || 0;
      day.failed += values.failed || 0;
      day.clicks += values.clicks || 0;
      day.conversions += values.conversions || 0;
    }
  };
  LIFECYCLE_GROUP_KEYS.forEach((key, index) => {
    const chart = lifecycleTotals[index] || lifecycleCharts[index];
    if (chart) graphRoles.push(chart.totals.key ? chart.totals : { ...chart.totals, key });
    if (lifecycleCharts[index]) addDaily(lifecycleCharts[index].daily, (row) => row);
  });
  const renewalGraph = renewalTotals || renewalChart;
  if (renewalGraph) {
    const rt = renewalGraph.totals || {};
    graphRoles.push({
      key: 'subscription_renewal',
      sent: rt.sent || 0,
      queued: rt.queued || 0,
      failed: rt.failed || 0,
      bounced: 0,
      clickers: rt.clickers || 0,
      signups: 0,
      conversions: (rt.renewals_attributed || 0) + (rt.upgrades_attributed || 0),
      recipients: rt.recipients || 0,
    });
  }
  if (renewalChart) {
    addDaily(renewalChart.daily, (row) => ({ ...row, conversions: (row.renewals || 0) + (row.upgrades || 0) }));
  }
  const batchCountBy = new Map(batchCounts.map((row) => [row._id, row.count]));
  const lower = (list) => list.map((email) => String(email || '').toLowerCase()).filter(Boolean);
  const peopleTotal = uniqueStudioContactCount([[...activeEmailSet], lower(waitingEmails), ...automatedEmails]);
  const peopleActive = activeEmailSet.size;
  const people = { total: peopleTotal, enrolled: peopleActive, active: peopleActive, finished: Math.max(0, enrolledSet.size - peopleActive), waiting: Math.max(0, peopleTotal - peopleActive) };
  let analyticsTotals = null;
  if (includeAutomated) {
    const extraRows = lifecycleTotals.filter(Boolean).map((chart) => chart.totals);
    const rt = renewalTotals?.totals || null;
    if (renewalChart) extraRows.push({ sent: rt.sent || 0, queued: rt.queued || 0, failed: rt.failed || 0, delivered: rt.delivered || 0, opened: rt.opened || 0, clickers: rt.clickers || 0 });
    const base = totals || {};
    const sum = (field) => extraRows.reduce((total, row) => total + (row[field] || 0), 0);
    analyticsTotals = { ...base };
    analyticsTotals.sent = (base.sent || 0) + sum('sent');
    analyticsTotals.queued = (base.queued || 0) + sum('queued');
    analyticsTotals.failed = (base.failed || 0) + sum('failed');
    const unique = new Set(stats.recipient_emails || []);
    for (const chart of lifecycleTotals) for (const email of chart?.emails || []) unique.add(String(email).toLowerCase());
    for (const email of renewalTotals?.emails || []) unique.add(String(email).toLowerCase());
    analyticsTotals.recipients = unique.size;
    analyticsTotals.clickers = (base.clickers || 0) + sum('clickers');
    analyticsTotals.clicks = (base.clicks || 0) + (rt?.clicks || 0) + lifecycleTotals.reduce((total, chart) => total + (chart?.totals?.clicks || chart?.totals?.clickers || 0), 0);
    analyticsTotals.unsubscribed = (base.unsubscribed || 0) + (rt?.unsubscribed || 0);
    analyticsTotals.complained = (base.complained || 0) + (rt?.complained || 0);
    await withAutomatedResults(graphRoles.filter((row) => LIFECYCLE_GROUP_KEYS.includes(row.key) || row.key === 'subscription_renewal'), analyticsTotals, { start: null, end: null });
    analyticsTotals.emailed_no_click = (await emailedNoClickPeople([...campaigns.map((item) => item.key), ...LIFECYCLE_GROUP_KEYS, 'subscription_renewal'])).length;
    const reached = analyticsTotals.recipients || 0;
    const opened = (base.opened || 0) + lifecycleTotals.reduce((total, chart) => total + (chart?.totals?.opened || 0), 0) + (rt?.opened || 0);
    analyticsTotals.opened = opened;
    analyticsTotals.delivered = mergeAutomatedDelivered(base.delivered, lifecycleTotals, rt?.delivered);
    analyticsTotals.skipped = (base.skipped || 0) + (rt?.skipped || 0);
    analyticsTotals.click_rate = reached ? analyticsTotals.clickers / reached : 0;
    analyticsTotals.unsubscribe_rate = reached ? analyticsTotals.unsubscribed / reached : 0;
    analyticsTotals.complaint_rate = analyticsTotals.sent ? analyticsTotals.complained / analyticsTotals.sent : 0;
    analyticsTotals.open_rate = reached ? opened / reached : 0;
  }
  if (part === 'summary') {
    return res.json({
      success: true,
      data: {
        scope: scope[0] || 'all',
        part: 'summary',
        charts_pending: includeAutomated || !scope.length,
        roles,
        people: { enrolled: peopleActive, active: peopleActive, finished: Math.max(0, enrolledSet.size - peopleActive) },
        actions,
        campaigns: campaigns.filter((c) => !c.import_batch || (batchCountBy.get(c.import_batch) || 0) > 0 || (enrolledByKey.get(c.key) || 0) > 0).map((c) => ({
          key: c.key,
          name: campaignLabel(c),
          type: c.type || 'role',
          import_batch: c.import_batch || '',
          role: c.role,
          audience: c.audience,
          status: releaseByKey.get(c.key)?.status || 'draft',
          paused: Boolean(releaseByKey.get(c.key)?.paused),
          ended: Boolean(releaseByKey.get(c.key)?.ended),
          last_launch_error: releaseByKey.get(c.key)?.last_launch_error || '',
          active_contacts: statusCounts.get(`${c.key}|active`) || 0,
          paused_contacts: statusCounts.get(`${c.key}|paused`) || 0,
          contacts: c.import_batch ? (batchCountBy.get(c.import_batch) || 0) : null,
          steps: stepsFor(c).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject, theme: step.theme, cta: step.cta })),
          journey: {
            enrolled: enrolledByKey.get(c.key) || 0,
            step_counts: stepsFor(c).map((_, index) => stepCountsMap.get(`${c.key}|${index}`) || 0),
          },
        })),
      },
    });
  }
  if (part === 'charts') {
    return res.json({
      success: true,
      data: {
        scope: scope[0] || 'all',
        part: 'charts',
        sent: totals.sent,
        clicked: totals.clicks,
        paid: totals.conversions,
        revenue_cents: totals.revenue_cents,
        click_rate: totals.click_rate,
        failed: totals.failed + totals.bounced,
        bounced: totals.bounced,
        paused: totals.paused,
        totals,
        people,
        daily: stats.daily,
        analytics_totals: analyticsTotals,
        graph_roles: graphRoles,
        graph_daily: [...graphDaily.values()],
      },
    });
  }
  return res.json({
    success: true,
    data: {
      scope: scope[0] || 'all',
      sent: totals.sent,
      clicked: totals.clicks,
      paid: totals.conversions,
      revenue_cents: totals.revenue_cents,
      click_rate: totals.click_rate,
      failed: totals.failed + totals.bounced,
      bounced: totals.bounced,
      paused: totals.paused,
      totals,
      roles,
      people,
      daily: stats.daily,
      analytics_totals: analyticsTotals,
      graph_roles: graphRoles,
      graph_daily: [...graphDaily.values()],
      actions,
      campaigns: campaigns.filter((c) => !c.import_batch || (batchCountBy.get(c.import_batch) || 0) > 0 || (enrolledByKey.get(c.key) || 0) > 0).map((c) => ({
        key: c.key,
        name: campaignLabel(c),
        type: c.type || 'role',
        import_batch: c.import_batch || '',
        role: c.role,
        audience: c.audience,
        status: releaseByKey.get(c.key)?.status || 'draft',
        paused: Boolean(releaseByKey.get(c.key)?.paused),
        ended: Boolean(releaseByKey.get(c.key)?.ended),
        last_launch_error: releaseByKey.get(c.key)?.last_launch_error || '',
        active_contacts: statusCounts.get(`${c.key}|active`) || 0,
        paused_contacts: statusCounts.get(`${c.key}|paused`) || 0,
        contacts: c.import_batch ? (batchCountBy.get(c.import_batch) || 0) : null,
        steps: stepsFor(c).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject, theme: step.theme, cta: step.cta })),
        journey: {
          enrolled: enrolledByKey.get(c.key) || 0,
          step_counts: stepsFor(c).map((_, index) => stepCountsMap.get(`${c.key}|${index}`) || 0),
        },
      })),
    },
  });
}

export async function adminCampaignAnalytics(req, res) {
  const all = req.params.key === 'all';
  const earlyPaged = ['page', 'limit', 'search', 'status'].some((name) => req.query[name] !== undefined);
  const earlyDays = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
  const earlyRange = !earlyPaged && (Boolean(req.query.days) || Boolean(req.query.start_date) || Boolean(req.query.end_date) || req.query.range === '1');
  const earlyGraph = all && !earlyPaged ? Promise.all([
    Promise.all(LIFECYCLE_GROUP_KEYS.map((key) => lifecycleChartStats(key, { days: earlyDays, startDate: req.query.start_date || null, endDate: req.query.end_date || null, profession: String(req.query.profession || '').trim(), allTime: !earlyRange }).catch(() => null))),
    renewalAnalytics({ days: earlyDays, startDate: req.query.start_date || null, endDate: req.query.end_date || null, profession: String(req.query.profession || '').trim(), includeHistory: false, allTime: !earlyRange }).catch(() => null),
  ]) : null;
  if (earlyGraph) earlyGraph.catch(() => {});
  const known = await allCampaigns();
  const campaign = all ? { key: 'all' } : known.find((item) => item.key === req.params.key) || null;
  if (!campaign) return campaignNotFound(res);
  const keys = all ? known.map((item) => item.key) : [campaign.key];
  const paged = ['page', 'limit', 'search', 'status'].some((name) => req.query[name] !== undefined);
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
  const filters = {
    days,
    startDate: req.query.start_date || null,
    endDate: req.query.end_date || null,
    profession: String(req.query.profession || '').trim(),
    subscriptionTier: String(req.query.subscription_tier || '').trim(),
    accountType: String(req.query.account_type || '').trim(),
  };
  const pageLimit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const pageNumber = Math.max(1, parseInt(req.query.page, 10) || 1);
  const search = String(req.query.search || '').trim().slice(0, 80).toLowerCase();
  const statusFilter = ['sent', 'queued', 'not_sent', 'invalid'].includes(req.query.status) ? req.query.status : 'all';
  const nameMatch = search ? { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } : null;
  const namedEmails = nameMatch
    ? [...new Set((await Promise.all([
      User.find({ $or: [{ first_name: nameMatch }, { last_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      ProspectContact.find({ $or: [{ first_name: nameMatch }, { last_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      EnterpriseInquiry.find({ $or: [{ full_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
      EmailCampaignEnrollment.find({ campaign_key: { $in: keys }, $or: [{ first_name: nameMatch }, { email: nameMatch }] }).select('email').limit(200).lean(),
    ])).flat().map((row) => String(row.email || '').toLowerCase()).filter(Boolean))]
    : [];
  const rangeTotals = !paged && (Boolean(req.query.days) || Boolean(filters.startDate) || Boolean(filters.endDate) || req.query.range === '1');
  const graphSources = earlyGraph || (all && !paged ? Promise.all([
    Promise.all(LIFECYCLE_GROUP_KEYS.map((key) => lifecycleChartStats(key, { days, startDate: filters.startDate, endDate: filters.endDate, profession: filters.profession, allTime: !rangeTotals }).catch(() => null))),
    renewalAnalytics({ days, startDate: filters.startDate, endDate: filters.endDate, profession: filters.profession, includeHistory: false, allTime: !rangeTotals }).catch(() => null),
  ]) : null);
  const eventMatch = { campaign_id: { $in: keys } };
  if (rangeTotals) {
    const rangeEnd = filters.endDate ? new Date(filters.endDate) : new Date();
    const rangeStart = filters.startDate
      ? new Date(filters.startDate)
      : new Date(rangeEnd.getTime() - (Math.max(1, Number(days) || 30) - 1) * 24 * 60 * 60 * 1000);
    if (!filters.startDate) rangeStart.setUTCHours(0, 0, 0, 0);
    eventMatch.createdAt = { $gte: rangeStart, $lte: rangeEnd };
  }
  const [stats, events] = await Promise.all([
    campaignStats(keys, {
      historyLimit: paged ? pageLimit : 100,
      historyPage: paged ? pageNumber : 1,
      historySearch: paged ? search : '',
      historyEmails: paged ? namedEmails : [],
      historyStatus: paged && statusFilter !== 'invalid' ? statusFilter : 'all',
      known,
      ...filters,
      rangeTotals,
    }),
    CampaignEvent.aggregate([
      { $match: eventMatch },
      { $group: { _id: { step: '$step_id', variant: '$variant', kind: '$kind' }, count: { $sum: 1 } } },
    ]),
  ]);
  let graph = null;
  if (all && !paged) {
    const graphDaily = new Map((stats.daily || []).map((row) => [row.date, { ...row }]));
    const [lifecycleCharts, renewalChart] = await graphSources;
    const graphRoles = [...stats.roles];
    const addDaily = (rows, pick) => {
      for (const row of rows || []) {
        const day = graphDaily.get(row.date);
        if (!day) continue;
        const values = pick(row);
        day.sent += values.sent || 0;
        day.queued += values.queued || 0;
        day.failed += values.failed || 0;
        day.clicks += values.clicks || 0;
        day.conversions += values.conversions || 0;
      }
    };
    const extraRows = [];
    lifecycleCharts.forEach((chart, index) => {
      if (!chart) return;
      const lt = chart.totals.key ? chart.totals : { ...chart.totals, key: LIFECYCLE_GROUP_KEYS[index] };
      graphRoles.push(lt);
      addDaily(chart.daily, (row) => row);
      extraRows.push({
        role: lt.key,
        label: LIFECYCLE_LABELS[lt.key] || lt.key,
        campaigns: 1,
        recipients: lt.recipients || 0,
        clickers: lt.clickers || 0,
        signups: lt.signups || 0,
        trials: 0,
        conversions: lt.conversions || 0,
        conversion_rate: lt.recipients ? (lt.conversions || 0) / lt.recipients : 0,
        revenue_cents: 0,
        first_revenue_cents: 0,
        renewal_revenue_cents: 0,
        sent: lt.sent || 0,
        queued: lt.queued || 0,
        failed: lt.failed || 0,
        delivered: lt.delivered || 0,
        opened: lt.opened || 0,
      });
    });
    const rt = renewalChart?.totals || null;
    if (renewalChart) {
      const renewalRow = {
        key: 'subscription_renewal',
        sent: rt.sent || 0,
        queued: rt.queued || 0,
        failed: rt.failed || 0,
        delivered: rt.delivered || 0,
        opened: rt.opened || 0,
        bounced: 0,
        clickers: rt.clickers || 0,
        signups: 0,
        conversions: (rt.renewals_attributed || 0) + (rt.upgrades_attributed || 0),
        recipients: rt.recipients || 0,
      };
      graphRoles.push(renewalRow);
      addDaily(renewalChart.daily, (row) => ({ ...row, conversions: (row.renewals || 0) + (row.upgrades || 0) }));
      extraRows.push({
        role: 'subscription_renewal',
        label: 'Subscription renewal',
        campaigns: 1,
        recipients: renewalRow.recipients,
        clickers: renewalRow.clickers,
        signups: 0,
        trials: 0,
        conversions: renewalRow.conversions,
        conversion_rate: renewalRow.recipients ? renewalRow.conversions / renewalRow.recipients : 0,
        revenue_cents: rt.renewal_revenue_cents || 0,
        first_revenue_cents: 0,
        renewal_revenue_cents: rt.renewal_revenue_cents || 0,
        sent: renewalRow.sent,
        queued: renewalRow.queued,
        failed: renewalRow.failed,
        delivered: renewalRow.delivered,
        opened: renewalRow.opened,
      });
    }
    const base = stats.totals || {};
    const sum = (field) => extraRows.reduce((total, row) => total + (row[field] || 0), 0);
    const analyticsTotals = { ...base };
    analyticsTotals.sent = (base.sent || 0) + sum('sent');
    analyticsTotals.queued = (base.queued || 0) + sum('queued');
    analyticsTotals.failed = (base.failed || 0) + sum('failed');
    analyticsTotals.skipped = (base.skipped || 0) + (rt?.skipped || 0);
    const unique = new Set(stats.recipient_emails || []);
    for (const chart of lifecycleCharts) for (const email of chart?.emails || []) unique.add(String(email).toLowerCase());
    for (const email of renewalChart?.emails || []) unique.add(String(email).toLowerCase());
    analyticsTotals.recipients = unique.size;
    analyticsTotals.clickers = (base.clickers || 0) + sum('clickers');
    analyticsTotals.clicks = (base.clicks || 0) + (rt?.clicks || 0) + lifecycleCharts.reduce((total, chart) => total + (chart?.totals?.clicks || chart?.totals?.clickers || 0), 0);
    analyticsTotals.unsubscribed = (base.unsubscribed || 0) + (rt?.unsubscribed || 0);
    analyticsTotals.complained = (base.complained || 0) + (rt?.complained || 0);
    const analyticsRange = rangeTotals ? rangeFromQuery({ days, startDate: filters.startDate, endDate: filters.endDate }) : { start: null, end: null };
    await withAutomatedResults(extraRows.map((row) => Object.assign(row, { key: row.role })), analyticsTotals, analyticsRange);
    analyticsTotals.emailed_no_click = (await emailedNoClickPeople([...known.map((item) => item.key), ...LIFECYCLE_GROUP_KEYS, 'subscription_renewal'], analyticsRange)).length;
    const people = analyticsTotals.recipients || 0;
    const opened = (base.opened || 0) + lifecycleCharts.reduce((total, chart) => total + (chart?.totals?.opened || 0), 0) + (rt?.opened || 0);
    analyticsTotals.opened = opened;
    analyticsTotals.delivered = mergeAutomatedDelivered(base.delivered, lifecycleCharts, rt?.delivered);
    analyticsTotals.click_rate = people ? analyticsTotals.clickers / people : 0;
    analyticsTotals.unsubscribe_rate = people ? analyticsTotals.unsubscribed / people : 0;
    analyticsTotals.complaint_rate = analyticsTotals.sent ? analyticsTotals.complained / analyticsTotals.sent : 0;
    analyticsTotals.open_rate = people ? opened / people : 0;
    graph = {
      graph_roles: graphRoles,
      graph_daily: [...graphDaily.values()],
      analytics_totals: analyticsTotals,
      analytics_by_role: [...(stats.by_role || []), ...extraRows],
      graph_sends: graphRoles.reduce((total, row) => total + (row.sent || 0) + (row.queued || 0) + (row.failed || 0) + (row.bounced || 0), 0),
    };
  }
  if (!paged) return res.json({ success: true, data: { ...(graph || {}), events, totals: stats.totals, roles: stats.roles, by_role: stats.by_role, variants: stats.variants, steps: stats.steps, daily: stats.daily, history: stats.history, total_sends: stats.total_sends } });
  const limit = pageLimit;
  const emailSyntaxOk = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
  const isInvalidSend = (row) => {
    if (!emailSyntaxOk(row.email)) return true;
    if (row.status === 'bounced') return true;
    const err = String(row.error || '').toLowerCase();
    return row.status === 'failed' && /(invalid|syntax|recipient|no such|does not exist|not found|undeliverable|unknown user|mailbox|domain|bad email|rejected|bounce)/i.test(err);
  };
  const annotated = stats.history.map((row) => ({ ...row, invalid_email: isInvalidSend(row) }));
  const statusFiltered = statusFilter === 'invalid' ? annotated.filter((row) => row.invalid_email) : annotated;
  const notSentEmails = [...new Set(annotated.filter((row) => row.status === 'failed' || row.status === 'bounced' || row.invalid_email).map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
  const invalidEmails = [...new Set(annotated.filter((row) => row.invalid_email).map((row) => String(row.email || '').toLowerCase()).filter(Boolean))];
  const sliceForLookup = statusFiltered;
  const emails = [...new Set(sliceForLookup.map((row) => String(row.email || '').toLowerCase()))];
  const [enrollments, prospects, inquiries, accountsByEmail] = emails.length ? await Promise.all([
    EmailCampaignEnrollment.find({ campaign_key: { $in: keys }, email: { $in: emails } }).select('campaign_key email first_name user_id').lean(),
    ProspectContact.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
    EnterpriseInquiry.find({ email: { $in: emails } }).select('email full_name').lean(),
    User.find({ email: { $in: emails } }).select('email first_name last_name').lean(),
  ]) : [[], [], [], []];
  const accountByEmail = new Map(accountsByEmail.map((row) => [String(row.email || '').toLowerCase(), row]));
  const accountById = new Map(accountsByEmail.map((row) => [String(row._id), row]));
  const missingIds = [...new Set(enrollments.filter((row) => row.user_id && !accountById.has(String(row.user_id))).map((row) => String(row.user_id)))];
  if (missingIds.length) {
    const extra = await User.find({ _id: { $in: missingIds } }).select('email first_name last_name').lean();
    for (const row of extra) accountById.set(String(row._id), row);
  }
  const enrollmentBy = new Map(enrollments.map((row) => [row.campaign_key + '|' + String(row.email || '').toLowerCase(), row]));
  const prospectBy = new Map(prospects.map((row) => [String(row.email || '').toLowerCase(), row]));
  const inquiryBy = new Map(inquiries.map((row) => [String(row.email || '').toLowerCase(), row]));
  const named = sliceForLookup.map((row) => {
    const email = String(row.email || '').toLowerCase();
    const enrollment = enrollmentBy.get(row.campaign_id + '|' + email);
    const prospect = prospectBy.get(email);
    const account = (enrollment && enrollment.user_id && accountById.get(String(enrollment.user_id))) || accountByEmail.get(email);
    const name = (prospect ? [prospect.first_name, prospect.last_name].filter(Boolean).join(' ') : '') || (inquiryBy.get(email) && inquiryBy.get(email).full_name) || (enrollment && enrollment.first_name) || (account ? [account.first_name, account.last_name].filter(Boolean).join(' ') : '');
    return { ...row, name };
  });
  const history = search ? named.filter((row) => String(row.email || '').toLowerCase().includes(search) || String(row.name || '').toLowerCase().includes(search)) : named;
  const totalMatched = stats.history_total ?? history.length;
  const pages = Math.max(1, Math.ceil(totalMatched / limit));
  const page = Math.min(pages, pageNumber);
  return res.json({ success: true, data: { events, totals: stats.totals, roles: stats.roles, by_role: stats.by_role, variants: stats.variants, steps: stats.steps, daily: stats.daily, history, total_sends: stats.total_sends, history_total: totalMatched, history_page: page, history_pages: pages, history_limit: limit, not_sent_emails: notSentEmails, invalid_emails: invalidEmails } });
}

async function campaignSummaries(list) {
  const keys = list.map((c) => c.key);
  const batches = list.map((c) => c.import_batch).filter(Boolean);
  const allBatches = await importedBatches();
  const [releases, counts, imported, byRole] = await Promise.all([
    CampaignRelease.find({ key: { $in: keys } }).select('key status paused ended launched_at createdAt').lean(),
    EmailCampaignEnrollment.aggregate([
      { $match: { campaign_key: { $in: keys } } },
      { $group: { _id: { key: '$campaign_key', status: '$status' }, count: { $sum: 1 } } },
    ]),
    batches.length ? ProspectContact.aggregate([
      { $match: { import_batch: { $in: batches } } },
      { $group: { _id: '$import_batch', count: { $sum: 1 } } },
    ]) : [],
    ProspectContact.aggregate([
      { $group: { _id: { batch: '$import_batch', role: '$role' }, count: { $sum: 1 } } },
    ]),
  ]);
  const batchSet = new Set(allBatches);
  const roleBy = new Map();
  for (const row of byRole) {
    const batch = row._id?.batch || '';
    if (batchSet.has(batch)) continue;
    const role = row._id?.role;
    roleBy.set(role, (roleBy.get(role) || 0) + (row.count || 0));
  }
  const releaseBy = new Map(releases.map((row) => [row.key, row]));
  const importedBy = new Map(imported.map((row) => [row._id, row.count]));
  return list.map((c) => {
    const release = releaseBy.get(c.key);
    const mine = counts.filter((row) => row._id?.key === c.key);
    const total = (status) => mine.filter((row) => !status || row._id?.status === status).reduce((sum, row) => sum + row.count, 0);
    return {
      key: c.key,
      name: campaignLabel(c),
      type: c.type || 'role',
      role: c.role,
      audience: c.audience,
      base_key: c.base_key || c.key,
      import_batch: c.import_batch || '',
      status: release?.status || 'draft',
      paused: Boolean(release?.paused),
      ended: Boolean(release?.ended),
      last_launch_error: release?.last_launch_error || '',
      launched_at: release?.launched_at || null,
      created_at: release?.createdAt || null,
      contacts_imported: c.import_batch ? importedBy.get(c.import_batch) || 0 : null,
      contacts: c.import_batch ? importedBy.get(c.import_batch) || 0 : roleBy.get(c.role) || 0,
      enrolled: total('active') + total('paused'),
      completed_contacts: total('completed'),
      stopped_contacts: total('stopped'),
      active_contacts: total('active'),
      paused_contacts: total('paused'),
    };
  });
}

export async function adminCampaignList(_req, res) {
  const data = (await campaignSummaries(await allCampaigns())).filter((row) => !row.import_batch || row.contacts > 0 || row.enrolled > 0);
  return res.json({ success: true, data });
}

export async function adminCampaignDetail(req, res) {
  const campaign = await resolveCampaign(req.params.key);
  if (!campaign) return campaignNotFound(res);
  const [summary] = await campaignSummaries([campaign]);
  return res.json({ success: true, data: { ...summary, steps: stepsFor(campaign).map((step) => ({ id: step.id, day: step.day + 1, subject: step.subject })) } });
}

export async function adminCampaignAudiences(_req, res) {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [suppressedEmails, prospectEmails, inquiryEmails, newsletterEmails, accountEmails, trialIds, clientTrialEmails, checkoutIds, inactiveEmails] = await Promise.all([
    EmailSuppression.distinct('email'),
    ProspectContact.distinct('email', { consent_basis: { $ne: '' } }),
    EnterpriseInquiry.distinct('email', { email_opted_out: { $ne: true }, email: { $ne: '' } }),
    NewsletterSubscriber.distinct('email', { unsubscribed_at: null }),
    User.distinct('email', { is_active: { $ne: false } }),
    Subscription.distinct('user_id', { status: 'free_trial', trial_end: { $gt: new Date() } }),
    User.distinct('email', { role: 'client', client_trial_ends_at: { $gt: new Date() } }),
    CheckoutIntent.distinct('user_id', { status: 'open' }),
    User.distinct('email', { last_login_at: { $ne: null, $lte: weekAgo } }),
  ]);
  const suppressed = new Set(suppressedEmails.map((email) => String(email || '').trim().toLowerCase()).filter(Boolean));
  const [trialUsers, checkoutUsers] = await Promise.all([
    trialIds.length ? User.find({ _id: { $in: trialIds } }).select('email').lean() : [],
    checkoutIds.length ? User.find({ _id: { $in: checkoutIds } }).select('email').lean() : [],
  ]);
  const prospects = uniqueAudienceCount(prospectEmails, suppressed);
  const inquiries = uniqueAudienceCount(inquiryEmails, suppressed);
  const newsletter = uniqueAudienceCount(newsletterEmails, suppressed);
  const accounts = uniqueAudienceCount(accountEmails, suppressed);
  const trials = uniqueAudienceCount([...trialUsers.map((row) => row.email), ...clientTrialEmails], suppressed);
  const checkout = uniqueAudienceCount(checkoutUsers.map((row) => row.email), suppressed);
  const inactive = uniqueAudienceCount(inactiveEmails, suppressed);
  return res.json({
    success: true,
    data: {
      prospects: Math.min(prospects, 5000),
      inquiries: Math.min(inquiries, 5000),
      newsletter: Math.min(newsletter, 5000),
      accounts: Math.min(accounts, 5000),
      trials: Math.min(trials, 5000),
      inactive: Math.min(inactive, 5000),
      abandoned_checkout: Math.min(checkout, 5000),
      capped: [prospects, inquiries, newsletter, accounts, trials, inactive, checkout].some((value) => value > 5000),
    },
  });
}
