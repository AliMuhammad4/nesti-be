import User from '../../models/User.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import ClientProfile from '../../models/ClientProfile.js';
import LeadMatch from '../../models/LeadMatch.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import Referral from '../../models/Referral.js';
import InviteLink from '../../models/InviteLink.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import { USER_ROLE } from '../../constants/roles.js';
import { CREDENTIAL_STATUS } from '../../constants/credentialDocuments.js';
import { monthlyMrrCentsForProfessionalSub } from '../billing/plans.js';
import { isProfessionalSubscriptionActive } from '../billing/subscriptionShared.js';
import {
  canonicalClientTier,
  monthlyMrrCentsForClientSub,
} from '../client/plans.js';
import { isClientSubscriptionActive } from '../client/clientSubscriptionService.js';

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function dayKey(date) {
  return startOfDay(date).toISOString().slice(0, 10);
}

function normalizeRange(range) {
  const aliases = {
    '1m': '30d',
    '3m': '90d',
    '6m': '180d',
    '1y': '365d',
  };
  return aliases[range] || range || '30d';
}

function rangeToDays(range) {
  const normalized = normalizeRange(range);
  if (normalized === '7d') return 7;
  if (normalized === '90d') return 90;
  if (normalized === '180d') return 180;
  if (normalized === '365d') return 365;
  return 30;
}

function buildDayBuckets(days) {
  const buckets = [];
  const today = startOfDay(new Date());
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    buckets.push(dayKey(d));
  }
  return buckets;
}

function startOfWeek(date) {
  const d = startOfDay(date);
  const day = d.getDay();
  const diff = day === 0 ? 6 : day - 1; // Monday start
  d.setDate(d.getDate() - diff);
  return d;
}

function weekKey(date) {
  return dayKey(startOfWeek(date));
}

function buildWeekBuckets(days) {
  const today = startOfDay(new Date());
  const start = new Date(today);
  start.setDate(today.getDate() - (days - 1));
  const firstWeek = startOfWeek(start);
  const buckets = [];
  const cursor = new Date(firstWeek);
  while (cursor <= today) {
    buckets.push(dayKey(cursor));
    cursor.setDate(cursor.getDate() + 7);
  }
  return buckets;
}

function buildSeriesBuckets(days) {
  if (days > 90) {
    return { keys: buildWeekBuckets(days), grain: 'week' };
  }
  return { keys: buildDayBuckets(days), grain: 'day' };
}

function emptyDayMap(days, extra = {}) {
  const map = {};
  for (const key of days) {
    map[key] = { date: key, total: 0, ...structuredClone(extra) };
  }
  return map;
}

function seriesBucketKey(date, grain) {
  return grain === 'week' ? weekKey(date) : dayKey(date);
}

async function countCreatedSince(Model, since, filter = {}) {
  return Model.countDocuments({ ...filter, createdAt: { $gte: since } });
}

async function createdSinceCounts(Model, since7, since30) {
  const [row] = await Model.aggregate([{
    $group: {
      _id: null,
      d7: { $sum: { $cond: [{ $gte: ['$createdAt', since7] }, 1, 0] } },
      d30: { $sum: { $cond: [{ $gte: ['$createdAt', since30] }, 1, 0] } },
    },
  }]);
  return { d7: row?.d7 || 0, d30: row?.d30 || 0 };
}

let overviewCache = null;
let overviewCacheAt = 0;
const OVERVIEW_CACHE_MS = 15 * 1000;

export async function getAdminOverviewService() {
  if (overviewCache && Date.now() - overviewCacheAt < OVERVIEW_CACHE_MS) return overviewCache;
  const payload = await buildAdminOverviewService();
  overviewCache = payload;
  overviewCacheAt = Date.now();
  return payload;
}

async function buildAdminOverviewService() {
  const now = new Date();
  const since7 = new Date(now);
  since7.setDate(since7.getDate() - 7);
  const since30 = new Date(now);
  since30.setDate(since30.getDate() - 30);

  const landingChatFilter = { 'compatibility_factors.source': 'landing_chat' };
  const [
    userCountRows,
    usersByRole,
    totalProfessionals,
    professionalsByType,
    totalClients,
    leadCountRows,
    propertyInquiries,
    proSubsByStatus,
    clientSubsByStatus,
    totalReferrals,
    invites7d,
    calls7d,
    userGrowth,
    clientGrowth,
    professionalGrowth,
    leadGrowth,
    recentUsers,
    recentLeads,
    deskCountRows,
    credentialRows,
    activePaidProByPlan,
    activePaidClientByTier,
    paidClientRows,
    landingChatLeads7d,
    recentLandingRows,
  ] = await Promise.all([
    User.aggregate([{ $group: { _id: null, total: { $sum: 1 }, active: { $sum: { $cond: [{ $ne: ['$is_active', false] }, 1, 0] } }, suspended: { $sum: { $cond: [{ $eq: ['$is_active', false] }, 1, 0] } } } }]),
    User.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
    ProfessionalProfile.countDocuments({}),
    ProfessionalProfile.aggregate([{ $group: { _id: '$professional_type', count: { $sum: 1 } } }]),
    ClientProfile.countDocuments({}),
    LeadMatch.aggregate([{ $group: { _id: null, total: { $sum: 1 }, closed: { $sum: { $cond: [{ $in: ['$match_status', ['converted', 'closed_lost']] }, 1, 0] } } } }]),
    LeadMatch.countDocuments({
      $or: [
        { 'compatibility_factors.inquired_property_id': { $exists: true, $nin: [null, ''] } },
        { 'compatibility_factors.inquired_property': { $exists: true, $ne: null } },
      ],
    }),
    Subscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ClientSubscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Referral.countDocuments({}),
    countCreatedSince(InviteLink, since7),
    countCreatedSince(ProfessionalCall, since7),
    createdSinceCounts(User, since7, since30),
    createdSinceCounts(ClientProfile, since7, since30),
    createdSinceCounts(ProfessionalProfile, since7, since30),
    createdSinceCounts(LeadMatch, since7, since30),
    User.find({})
      .sort({ createdAt: -1 })
      .limit(8)
      .select('first_name last_name email role is_active is_verified createdAt')
      .lean(),
    LeadMatch.find({})
      .sort({ createdAt: -1 })
      .limit(8)
      .select('match_status lead_type user_id createdAt compatibility_factors')
      .populate('user_id', 'first_name last_name email role')
      .lean(),
    EnterpriseInquiry.aggregate([
      { $match: { source: { $in: ['landing_chat', 'direct_inquiry'] } } },
      { $group: { _id: null, total: { $sum: 1 }, open: { $sum: { $cond: [{ $not: [{ $in: ['$close_outcome', ['won', 'lost']] }] }, 1, 0] } }, recent: { $sum: { $cond: [{ $gte: ['$createdAt', since7] }, 1, 0] } } } },
    ]),
    ProfessionalProfile.aggregate([{ $group: { _id: '$credential_status', count: { $sum: 1 } } }]),
    Subscription.find({ status: { $in: ['active', 'trialing'] } })
      .select('plan_key billing_period status cancel_at_period_end current_period_end last_synced_at metadata trial_end')
      .lean(),
    ClientSubscription.aggregate([
      { $match: { status: { $in: ['active', 'trialing'] } } },
      { $group: { _id: '$tier', count: { $sum: 1 } } },
    ]),
    ClientSubscription.find({ status: { $in: ['active', 'trialing'] } })
      .select('tier billing_period pending_tier cancel_at_period_end metadata status current_period_end last_synced_at')
      .lean(),
    LeadMatch.countDocuments({ ...landingChatFilter, createdAt: { $gte: since7 } }),
    LeadMatch.find(landingChatFilter)
      .sort({ createdAt: -1 })
      .limit(8)
      .select('match_score lead_type createdAt compatibility_factors')
      .lean(),
  ]);

  const newUsers7d = userGrowth.d7;
  const newUsers30d = userGrowth.d30;
  const newClients7d = clientGrowth.d7;
  const newClients30d = clientGrowth.d30;
  const newPros7d = professionalGrowth.d7;
  const newPros30d = professionalGrowth.d30;
  const newLeads7d = leadGrowth.d7;
  const newLeads30d = leadGrowth.d30;

  const userTotals = userCountRows?.[0] || { total: 0, active: 0, suspended: 0 };
  const totalUsers = userTotals.total || 0;
  const activeUsers = userTotals.active || 0;
  const suspendedUsers = userTotals.suspended || 0;
  const leadTotals = leadCountRows?.[0] || { total: 0, closed: 0 };
  const totalLeads = leadTotals.total || 0;
  const closedLeads = leadTotals.closed || 0;
  const openLeads = Math.max(0, totalLeads - closedLeads);
  const deskTotals = deskCountRows?.[0] || { total: 0, open: 0, recent: 0 };
  const deskLeadTotal = deskTotals.total || 0;
  const deskLeadOpen = deskTotals.open || 0;
  const deskLeads7d = deskTotals.recent || 0;
  const credentialMap = Object.fromEntries((credentialRows || []).map((row) => [row._id, row.count]));
  const pendingVerifications = credentialMap[CREDENTIAL_STATUS.PENDING_REVIEW] || 0;
  const approvedVerifications = credentialMap[CREDENTIAL_STATUS.APPROVED] || 0;
  const rejectedVerifications = credentialMap[CREDENTIAL_STATUS.REJECTED] || 0;

  const roleMap = Object.fromEntries(usersByRole.map((r) => [r._id || 'unknown', r.count]));
  const proTypeMap = Object.fromEntries(professionalsByType.map((r) => [r._id || 'unknown', r.count]));
  const proSubMap = Object.fromEntries(proSubsByStatus.map((r) => [r._id || 'unknown', r.count]));
  const clientSubMap = Object.fromEntries(clientSubsByStatus.map((r) => [r._id || 'unknown', r.count]));

  const activeProSubs = (proSubMap.active || 0) + (proSubMap.trialing || 0);
  const trialProSubs = proSubMap.free_trial || 0;
  const expiredProSubs = (proSubMap.expired || 0) + (proSubMap.canceled || 0);

  let estimatedMrrCents = 0;
  let countedPaidPro = 0;
  for (const row of activePaidProByPlan || []) {
    const status = String(row.status || '').trim().toLowerCase();
    if (status === 'trialing' || status === 'free_trial') continue;
    if (!isProfessionalSubscriptionActive(row)) continue;
    countedPaidPro += 1;
    estimatedMrrCents += monthlyMrrCentsForProfessionalSub(row);
  }
  const clientByTier = { essential: 0, plus: 0, premium: 0 };
  let clientMrrCents = 0;
  let essentialToPlusUpgrades = 0;
  let plusToPremiumUpgrades = 0;
  let scheduledClientUpgrades = 0;
  let pendingCancellations = 0;
  let countedActiveClientSubs = 0;
  for (const row of paidClientRows || []) {
    const countsTowardMrr = isClientSubscriptionActive(row);
    if (!countsTowardMrr) continue;
    countedActiveClientSubs += 1;
    const tier = canonicalClientTier(row.tier);
    if (tier && Object.prototype.hasOwnProperty.call(clientByTier, tier)) {
      clientByTier[tier] += 1;
    }
    clientMrrCents += monthlyMrrCentsForClientSub(row);
    const pending = canonicalClientTier(row.pending_tier);
    if (pending && tier && pending !== tier) scheduledClientUpgrades += 1;
    if (row.cancel_at_period_end) pendingCancellations += 1;
    for (const change of Array.isArray(row.metadata?.plan_changes) ? row.metadata.plan_changes : []) {
      const from = canonicalClientTier(change.from);
      const to = canonicalClientTier(change.to);
      if (from === 'essential' && to === 'plus') essentialToPlusUpgrades += 1;
      if (from === 'plus' && to === 'premium') plusToPremiumUpgrades += 1;
    }
  }
  const activeClientSubs = countedActiveClientSubs;
  estimatedMrrCents += clientMrrCents;

  const paidProCount = countedPaidPro;
  const conversionDenom = paidProCount + trialProSubs;
  const trialToPaidConversion =
    conversionDenom > 0 ? Math.round((paidProCount / conversionDenom) * 1000) / 10 : 0;

  const recentLandingChatLeads = recentLandingRows.map((lead) => ({
    id: String(lead._id),
    score: Number(lead.match_score || 0),
    grade: lead.compatibility_factors?.lead_grade || '',
    audience_role: lead.compatibility_factors?.audience_role || '',
    name: lead.compatibility_factors?.contact?.name || '',
    email: lead.compatibility_factors?.contact?.email || '',
    createdAt: lead.createdAt,
  }));

  return {
    status: 200,
    body: {
      success: true,
      kpis: {
        users: { total: totalUsers, active: activeUsers, suspended: suspendedUsers, by_role: roleMap },
        professionals: { total: totalProfessionals, by_type: proTypeMap },
        clients: { total: totalClients },
        leads: {
          total: totalLeads,
          open: openLeads,
          closed: closedLeads,
          landing_chat_7d: landingChatLeads7d,
          desk_total: deskLeadTotal,
          desk_open: deskLeadOpen,
          desk_7d: deskLeads7d,
        },
        properties: { inquired: propertyInquiries },
        subscriptions: {
          professional: {
            by_status: proSubMap,
            active: activeProSubs,
            free_trial: trialProSubs,
            expired_or_canceled: expiredProSubs,
            paid: paidProCount,
          },
          client: {
            by_status: clientSubMap,
            by_tier: clientByTier,
            active: activeClientSubs,
            paid: clientSubMap.active || 0,
            estimated_mrr_cents: clientMrrCents,
            estimated_mrr: clientMrrCents / 100,
            upgrades: {
              essential_to_plus: essentialToPlusUpgrades,
              plus_to_premium: plusToPremiumUpgrades,
              scheduled: scheduledClientUpgrades,
            },
            cancellations: {
              canceled: clientSubMap.canceled || 0,
              pending_period_end: pendingCancellations,
            },
          },
          estimated_mrr_cents: estimatedMrrCents,
          estimated_mrr: estimatedMrrCents / 100,
          trial_to_paid_conversion_pct: trialToPaidConversion,
        },
        referrals: { total: totalReferrals },
        invites_7d: invites7d,
        calls_7d: calls7d,
        growth: {
          users_7d: newUsers7d,
          users_30d: newUsers30d,
          clients_7d: newClients7d,
          clients_30d: newClients30d,
          professionals_7d: newPros7d,
          professionals_30d: newPros30d,
          leads_7d: newLeads7d,
          leads_30d: newLeads30d,
        },
        verifications: {
          pending_review: pendingVerifications,
          approved: approvedVerifications,
          rejected: rejectedVerifications,
        },
      },
      recent: {
        landing_chat_leads: recentLandingChatLeads,
        users: recentUsers,
        leads: recentLeads.map((lead) => ({
          id: String(lead._id),
          match_status: lead.match_status,
          lead_type: lead.lead_type,
          createdAt: lead.createdAt,
          professional: lead.user_id
            ? {
                id: String(lead.user_id._id || lead.user_id),
                name: [lead.user_id.first_name, lead.user_id.last_name].filter(Boolean).join(' '),
                email: lead.user_id.email,
                role: lead.user_id.role,
              }
            : null,
          property_title:
            lead.compatibility_factors?.inquired_property_title
            || lead.compatibility_factors?.inquired_property?.title
            || null,
        })),
      },
    },
  };
}

export async function getAdminAnalyticsService({ range = '30d' } = {}) {
  const normalizedRange = normalizeRange(range);
  const days = rangeToDays(normalizedRange);
  const { keys: bucketKeys, grain } = buildSeriesBuckets(days);
  const since = startOfDay(new Date());
  since.setDate(since.getDate() - (days - 1));

  const roleExtras = {
    [USER_ROLE.AGENT]: 0,
    [USER_ROLE.MORTGAGE_BROKER]: 0,
    [USER_ROLE.LAWYER]: 0,
    [USER_ROLE.CLIENT]: 0,
    [USER_ROLE.ADMIN]: 0,
  };

  const createdInRange = { createdAt: { $gte: since } };

  const [
    users,
    leads,
    proSubs,
    clientSubs,
    propertyLeads,
    roleMix,
    proSubMix,
    clientSubMix,
    leadStatusMix,
    topPros,
  ] = await Promise.all([
    User.find(createdInRange).select('role createdAt').lean(),
    LeadMatch.find(createdInRange).select('match_status createdAt').lean(),
    Subscription.find(createdInRange).select('status createdAt').lean(),
    ClientSubscription.find(createdInRange).select('status createdAt').lean(),
    LeadMatch.find({
      ...createdInRange,
      $or: [
        { 'compatibility_factors.inquired_property_id': { $exists: true, $nin: [null, ''] } },
        { 'compatibility_factors.inquired_property': { $exists: true, $ne: null } },
      ],
    })
      .select('createdAt')
      .lean(),
    User.aggregate([
      { $match: createdInRange },
      { $group: { _id: '$role', count: { $sum: 1 } } },
    ]),
    Subscription.aggregate([
      { $match: createdInRange },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    ClientSubscription.aggregate([
      { $match: createdInRange },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    LeadMatch.aggregate([
      { $match: createdInRange },
      { $group: { _id: '$match_status', count: { $sum: 1 } } },
    ]),
    LeadMatch.aggregate([
      { $match: createdInRange },
      { $group: { _id: '$user_id', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'user',
        },
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          count: 1,
          first_name: '$user.first_name',
          last_name: '$user.last_name',
          email: '$user.email',
          role: '$user.role',
        },
      },
    ]),
  ]);

  const signupsByDay = emptyDayMap(bucketKeys, roleExtras);
  for (const user of users) {
    const key = seriesBucketKey(user.createdAt, grain);
    if (!signupsByDay[key]) continue;
    signupsByDay[key].total += 1;
    if (user.role && signupsByDay[key][user.role] !== undefined) {
      signupsByDay[key][user.role] += 1;
    }
  }

  const leadsByDay = emptyDayMap(bucketKeys, { open: 0, closed: 0 });
  for (const lead of leads) {
    const key = seriesBucketKey(lead.createdAt, grain);
    if (!leadsByDay[key]) continue;
    leadsByDay[key].total += 1;
    if (['converted', 'closed_lost'].includes(lead.match_status)) {
      leadsByDay[key].closed += 1;
    } else {
      leadsByDay[key].open += 1;
    }
  }

  const subscriptionsByDay = emptyDayMap(bucketKeys, { active: 0, canceled: 0, trial: 0 });
  const allSubs = [
    ...proSubs.map((s) => ({ ...s, kind: 'professional' })),
    ...clientSubs.map((s) => ({ ...s, kind: 'client' })),
  ];
  for (const sub of allSubs) {
    const key = seriesBucketKey(sub.createdAt, grain);
    if (!subscriptionsByDay[key]) continue;
    subscriptionsByDay[key].total += 1;
    if (sub.status === 'free_trial' || sub.status === 'trialing') subscriptionsByDay[key].trial += 1;
    else if (['canceled', 'expired', 'unpaid'].includes(sub.status)) subscriptionsByDay[key].canceled += 1;
    else if (['active'].includes(sub.status)) subscriptionsByDay[key].active += 1;
  }

  const propertiesByDay = emptyDayMap(bucketKeys);
  for (const row of propertyLeads) {
    const key = seriesBucketKey(row.createdAt, grain);
    if (!propertiesByDay[key]) continue;
    propertiesByDay[key].total += 1;
  }

  return {
    status: 200,
    body: {
      success: true,
      range: normalizedRange,
      grain,
      series: {
        signupsByDay: bucketKeys.map((k) => signupsByDay[k]),
        leadsByDay: bucketKeys.map((k) => leadsByDay[k]),
        subscriptionsByDay: bucketKeys.map((k) => subscriptionsByDay[k]),
        propertiesByDay: bucketKeys.map((k) => propertiesByDay[k]),
      },
      mixes: {
        roleMix: roleMix.map((r) => ({ name: r._id || 'unknown', value: r.count })),
        subscriptionMix: [
          ...proSubMix.map((r) => ({ name: `pro:${r._id || 'unknown'}`, value: r.count })),
          ...clientSubMix.map((r) => ({ name: `client:${r._id || 'unknown'}`, value: r.count })),
        ],
        leadStatusMix: leadStatusMix.map((r) => ({ name: r._id || 'unknown', value: r.count })),
      },
      topProfessionalsByLeads: topPros.map((row) => ({
        id: String(row._id),
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email || 'Professional',
        email: row.email || '',
        role: row.role || '',
        leads: row.count,
      })),
    },
  };
}
