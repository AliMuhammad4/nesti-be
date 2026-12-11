import mongoose from 'mongoose';
import LeadKpiEvent from '../../models/LeadKpiEvent.js';
import LeadMatch from '../../models/LeadMatch.js';
import Referral from '../../models/Referral.js';
import ChatConversation from '../../models/ChatConversation.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import { PROFESSIONAL_TYPE } from '../../constants/roles.js';

/**
 * Keep analytics lead counts aligned with GET /leads:
 * recipient-side referral LeadMatch rows are tracked under Referrals, not Leads.
 */
const VISIBLE_LEAD_MATCH_FILTER = {
  $or: [
    { 'compatibility_factors.referral_id': { $exists: false } },
    { 'compatibility_factors.referral_id': null },
  ],
};

export async function countClosedSellerLeads(userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return 0;
  return LeadMatch.countDocuments({
    user_id: new mongoose.Types.ObjectId(String(userId)),
    match_status: 'converted',
    lead_type: /seller$/i,
    ...VISIBLE_LEAD_MATCH_FILTER,
  });
}

export async function countAvailableSellerLeads(userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return 0;
  return LeadMatch.countDocuments({
    user_id: new mongoose.Types.ObjectId(String(userId)),
    match_status: { $nin: ['converted', 'closed_lost'] },
    lead_type: /seller$/i,
    ...VISIBLE_LEAD_MATCH_FILTER,
  });
}

function positiveNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parsePropertyValue(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return 0;
  const matches = [...text.replace(/,/g, '').matchAll(/(\d+(?:\.\d+)?)\s*([km])?/g)];
  if (!matches.length) return 0;
  const amounts = matches
    .map((match) => {
      const amount = positiveNumber(match[1]);
      if (!amount) return 0;
      if (match[2] === 'm') return amount * 1_000_000;
      if (match[2] === 'k') return amount * 1_000;
      return amount;
    })
    .filter(Boolean);
  if (!amounts.length) return 0;
  return amounts.length > 1
    ? amounts.reduce((sum, amount) => sum + amount, 0) / amounts.length
    : amounts[0];
}

function estimatedPropertyValue(profile = {}) {
  const min = positiveNumber(profile?.budget_profile?.min_budget);
  const max = positiveNumber(profile?.budget_profile?.max_budget);
  if (min && max) return (min + max) / 2;
  if (max) return max;
  if (min) return min;
  return parsePropertyValue(
    profile?.property?.expected_price
      || profile?.property?.budget
      || profile?.budget_profile?.latest_budget_text,
  );
}

export function summarizeSellerCredentialMetrics(rows = []) {
  const clientKeys = new Set();
  const activeProfiles = new Map();
  let totalSoldHomeValue = 0;
  let soldHomesWithValue = 0;
  let soldHomesWithClosedValue = 0;
  // Budgets are USD on every market (Canada included), so the totals never mix currencies.
  const currency = 'USD';

  rows.forEach((row, index) => {
    const profile = row?.lead_profile_id && typeof row.lead_profile_id === 'object'
      ? row.lead_profile_id
      : {};
    const profileId = String(profile?._id || row?.lead_profile_id || '').trim();
    const clientKey = profileId || String(row?._id || `seller-row-${index}`);
    clientKeys.add(clientKey);

    const estimatedValue = estimatedPropertyValue(profile);
    if (!['converted', 'closed_lost'].includes(row?.match_status)) {
      const existing = activeProfiles.get(clientKey) || 0;
      activeProfiles.set(clientKey, Math.max(existing, estimatedValue));
    }

    if (row?.match_status === 'converted') {
      const closedValue = positiveNumber(row?.compatibility_factors?.close_summary?.value);
      const soldValue = closedValue || estimatedValue;
      if (soldValue > 0) {
        totalSoldHomeValue += soldValue;
        soldHomesWithValue += 1;
      }
      if (closedValue > 0) soldHomesWithClosedValue += 1;
    }
  });

  const activePipelineValue = [...activeProfiles.values()]
    .reduce((sum, amount) => sum + amount, 0);

  return {
    total_clients: clientKeys.size,
    active_pipeline_value: Math.round(activePipelineValue),
    total_sold_home_value: Math.round(totalSoldHomeValue),
    sold_homes_with_value: soldHomesWithValue,
    sold_homes_with_closed_value: soldHomesWithClosedValue,
    currency: String(currency || 'USD').toUpperCase(),
  };
}

export function summarizeProfessionalCredentialMetrics(rows = []) {
  return {
    ...summarizeSellerCredentialMetrics(rows),
    closed_cases: rows.filter((row) => row?.match_status === 'converted').length,
  };
}

export async function getSellerCredentialMetrics(userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return summarizeSellerCredentialMetrics([]);
  }
  const rows = await LeadMatch.find({
    user_id: new mongoose.Types.ObjectId(String(userId)),
    lead_type: /seller$/i,
    ...VISIBLE_LEAD_MATCH_FILTER,
  })
    .select('lead_profile_id match_status compatibility_factors.close_summary.value')
    .populate({
      path: 'lead_profile_id',
      select: [
        'budget_profile.min_budget',
        'budget_profile.max_budget',
        'budget_profile.currency',
        'budget_profile.latest_budget_text',
        'property.expected_price',
        'property.budget',
      ].join(' '),
    })
    .lean();

  return summarizeSellerCredentialMetrics(rows);
}

export async function getProfessionalCredentialMetrics(userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return summarizeProfessionalCredentialMetrics([]);
  }
  const rows = await LeadMatch.find({
    user_id: new mongoose.Types.ObjectId(String(userId)),
    ...VISIBLE_LEAD_MATCH_FILTER,
  })
    .select('lead_profile_id match_status compatibility_factors.close_summary.value')
    .populate({
      path: 'lead_profile_id',
      select: [
        'budget_profile.min_budget',
        'budget_profile.max_budget',
        'budget_profile.currency',
        'budget_profile.latest_budget_text',
        'property.expected_price',
        'property.budget',
      ].join(' '),
    })
    .lean();

  return summarizeProfessionalCredentialMetrics(rows);
}

export async function getRecentClosedSellerLeadOutcomes(userId, limit = 6) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return [];
  const safeLimit = Math.max(1, Math.min(Number(limit) || 6, 12));
  const matches = await LeadMatch.find({
    user_id: new mongoose.Types.ObjectId(String(userId)),
    match_status: 'converted',
    lead_type: /seller$/i,
    ...VISIBLE_LEAD_MATCH_FILTER,
  })
    .select('lead_profile_id updatedAt')
    .sort({ updatedAt: -1 })
    .limit(safeLimit)
    .populate({
      path: 'lead_profile_id',
      select: [
        'property.address',
        'property.location',
        'property.expected_price',
        'property.bedrooms',
        'property.bathrooms',
        'property.square_footage',
        'property.property_type',
        'property.images',
      ].join(' '),
    })
    .lean();

  return matches.map((match) => {
    const property = match.lead_profile_id?.property || {};
    const photos = (Array.isArray(property.images) ? property.images : [])
      .map((image) => image?.secure_url || image?.url || '')
      .filter(Boolean);
    return {
      title: property.property_type || 'Seller property',
      property_type: property.property_type || 'Seller property',
      address: property.address || '',
      location: property.location || '',
      price: property.expected_price || '',
      bedrooms: property.bedrooms || '',
      bathrooms: property.bathrooms || '',
      square_feet: property.square_footage || '',
      photos,
      image_url: photos[0] || '',
      status: 'sold',
      closed_at: match.updatedAt || null,
    };
  });
}

function parseDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.min(Math.round(n), 365);
}

function sinceDate(days) {
  const d = new Date();
  d.setDate(d.getDate() - parseDays(days));
  return d;
}

export async function recordLeadKpiEvent({
  user_id,
  lead_match_id = null,
  conversation_id = null,
  event_type,
  grade = null,
  appointment_status = null,
  urgency = null,
  metadata = null,
  dedupe_key = '',
}) {
  if (!user_id || !event_type) return null;
  const key = String(dedupe_key || '').trim();
  if (key && await LeadKpiEvent.exists({ user_id, event_type, 'metadata.dedupe_key': key })) return null;
  return LeadKpiEvent.create({
    user_id,
    lead_match_id,
    conversation_id,
    event_type,
    grade,
    appointment_status,
    urgency,
    metadata: key ? { ...(metadata || {}), dedupe_key: key } : metadata,
    occurred_at: new Date(),
  }).catch((error) => {
    if (key && error?.code === 11000) return null;
    throw error;
  });
}

export async function getLeadKpiSummary(userId, { days = 30 } = {}) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = sinceDate(days);

  // Run all three queries in parallel — each uses its own indexed $match at the top
  // so MongoDB can use the existing indexes efficiently (no full collection scan).
  const [kpiRows, cohortAgg, closedWonAgg, aiConversations] = await Promise.all([
    LeadKpiEvent.aggregate([
      { $match: { user_id: uid, occurred_at: { $gte: since } } },
      { $group: { _id: '$event_type', count: { $sum: 1 } } },
    ]),
    LeadMatch.aggregate([
      { $match: { user_id: uid, createdAt: { $gte: since }, ...VISIBLE_LEAD_MATCH_FILTER } },
      {
        $group: {
          _id: null,
          leads_in_window: { $sum: 1 },
          closed_won_in_window: {
            $sum: { $cond: [{ $eq: ['$match_status', 'converted'] }, 1, 0] },
          },
        },
      },
    ]),
    LeadMatch.aggregate([
      {
        $match: {
          user_id: uid,
          updatedAt: { $gte: since },
          match_status: 'converted',
          ...VISIBLE_LEAD_MATCH_FILTER,
        },
      },
      { $count: 'n' },
    ]),
    ChatConversation.countDocuments({ user_id: uid, createdAt: { $gte: since } }),
  ]);

  const byType = Object.fromEntries(kpiRows.map((r) => [r._id, r.count]));
  const totalEvents = kpiRows.reduce((s, r) => s + r.count, 0);
  const leadsInWindow = cohortAgg?.[0]?.leads_in_window ?? 0;
  const created = leadsInWindow;
  const booked = byType.appointment_booked || 0;
  const canceled = byType.appointment_canceled || 0;
  const updated = byType.lead_updated || 0;
  const views = byType.lead_viewed || 0;
  const nurtureEmails = byType.nurture_email_sent || 0;

  const closedWonCohort = cohortAgg?.[0]?.closed_won_in_window ?? 0;
  const dealsClosedWonInWindow = closedWonAgg?.[0]?.n ?? 0;

  return {
    window_days: parseDays(days),
    totals: {
      events: totalEvents,
      ai_conversations: Number(aiConversations || 0),
      leads_created: created,
      leads_updated: updated,
      lead_views: views,
      nurture_emails_sent: nurtureEmails,
      appointments_booked: booked,
      appointments_canceled: canceled,
      // Count deals by when they were moved/kept in won during the selected window.
      leads_closed_won: dealsClosedWonInWindow,
      leads_closed_won_from_created_cohort: closedWonCohort,
      leads_in_window_for_conversion: leadsInWindow,
    },
    conversion_rates: {
      /** Leads with `match_status === 'converted'` ÷ LeadMatches created in the window (CRM win rate). */
      closed_won_from_created:
        leadsInWindow > 0 ? Number((closedWonCohort / leadsInWindow).toFixed(3)) : 0,
      booked_from_created: created > 0 ? Number((booked / created).toFixed(3)) : 0,
      canceled_from_booked: booked > 0 ? Number((canceled / booked).toFixed(3)) : 0,
    },
  };
}

function startOfUtcDay() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** At most one lead_viewed per lead per UTC calendar day (Mongo-only dedupe). */
export async function recordLeadViewIfNeeded({
  user_id,
  lead_match_id,
  conversation_id = null,
  grade = null,
  metadata = null,
}) {
  const uid = new mongoose.Types.ObjectId(String(user_id));
  const lid = new mongoose.Types.ObjectId(String(lead_match_id));
  const since = startOfUtcDay();
  const n = await LeadKpiEvent.countDocuments({
    user_id: uid,
    lead_match_id: lid,
    event_type: 'lead_viewed',
    occurred_at: { $gte: since },
  });
  if (n > 0) return { recorded: false, deduped: true };
  await recordLeadKpiEvent({
    user_id,
    lead_match_id: lid,
    conversation_id,
    event_type: 'lead_viewed',
    grade,
    metadata,
  });
  return { recorded: true, deduped: false };
}

function serializeKpiEvent(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    event_type: row.event_type,
    lead_match_id: row.lead_match_id ? String(row.lead_match_id) : null,
    conversation_id: row.conversation_id ? String(row.conversation_id) : null,
    grade: row.grade ?? null,
    appointment_status: row.appointment_status ?? null,
    urgency: row.urgency ?? null,
    metadata: row.metadata ?? null,
    occurred_at: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
  };
}

export async function getLeadKpiEventsForLead(userId, leadMatchId, { days = 30, limit = 100 } = {}) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const lid = new mongoose.Types.ObjectId(String(leadMatchId));
  const since = sinceDate(days);
  const lim = Math.min(Math.max(parseInt(String(limit), 10) || 100, 1), 200);
  const items = await LeadKpiEvent.find({
    user_id: uid,
    lead_match_id: lid,
    occurred_at: { $gte: since },
  })
    .sort({ occurred_at: 1 })
    .limit(lim)
    .lean();
  return {
    window_days: parseDays(days),
    events: items.map(serializeKpiEvent),
  };
}

/** Daily buckets (UTC) for dashboard charts. */
export async function getLeadKpiTimeseries(userId, { days = 30 } = {}) {
  const d = parseDays(days);
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = sinceDate(days);

  // Fix #5 — run both aggregations in parallel instead of sequentially
  const [rows, referralRows] = await Promise.all([
    LeadKpiEvent.aggregate([
    { $match: { user_id: uid, occurred_at: { $gte: since } } },
    {
      $group: {
        _id: {
          day: { $dateToString: { format: '%Y-%m-%d', date: '$occurred_at', timezone: 'UTC' } },
        },
        lead_created: {
          $sum: { $cond: [{ $eq: ['$event_type', 'lead_created'] }, 1, 0] },
        },
        lead_viewed: {
          $sum: { $cond: [{ $eq: ['$event_type', 'lead_viewed'] }, 1, 0] },
        },
        lead_updated: {
          $sum: { $cond: [{ $eq: ['$event_type', 'lead_updated'] }, 1, 0] },
        },
        appointment_booked: {
          $sum: { $cond: [{ $eq: ['$event_type', 'appointment_booked'] }, 1, 0] },
        },
        appointment_canceled: {
          $sum: { $cond: [{ $eq: ['$event_type', 'appointment_canceled'] }, 1, 0] },
        },
        nurture_email_sent: {
          $sum: { $cond: [{ $eq: ['$event_type', 'nurture_email_sent'] }, 1, 0] },
        },
      },
    },
    { $sort: { '_id.day': 1 } },
    {
      $project: {
        _id: 0,
        date: '$_id.day',
        lead_created: 1,
        lead_viewed: 1,
        lead_updated: 1,
        appointment_booked: 1,
        appointment_canceled: 1,
        nurture_email_sent: 1,
      },
    },
  ]),
    Referral.aggregate([
      {
        $match: {
          $or: [{ user_id: uid }, { target_user_id: uid }],
          createdAt: { $gte: since },
        },
      },
      {
        $group: {
          _id: {
            day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
          },
          inbound_referred: {
            $sum: { $cond: [{ $eq: ['$target_user_id', uid] }, 1, 0] },
          },
          outbound_referred: {
            $sum: { $cond: [{ $eq: ['$user_id', uid] }, 1, 0] },
          },
        },
      },
      { $sort: { '_id.day': 1 } },
      {
        $project: {
          _id: 0,
          date: '$_id.day',
          inbound_referred: 1,
          outbound_referred: 1,
        },
      },
    ]),
  ]);

  const byDay = new Map(rows.map((r) => [r.date, r]));
  const referralsByDay = new Map(referralRows.map((r) => [r.date, r]));
  const series = [];
  for (let i = d - 1; i >= 0; i -= 1) {
    const dt = new Date();
    dt.setUTCHours(0, 0, 0, 0);
    dt.setUTCDate(dt.getUTCDate() - i);
    const key = dt.toISOString().slice(0, 10);
    const row = byDay.get(key);
    const ref = referralsByDay.get(key);
    series.push({
      date: key,
      label: `${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${String(dt.getUTCDate()).padStart(2, '0')}`,
      lead_created: row?.lead_created || 0,
      lead_viewed: row?.lead_viewed || 0,
      lead_updated: row?.lead_updated || 0,
      appointment_booked: row?.appointment_booked || 0,
      appointment_canceled: row?.appointment_canceled || 0,
      nurture_email_sent: row?.nurture_email_sent || 0,
      inbound_referred: ref?.inbound_referred || 0,
      outbound_referred: ref?.outbound_referred || 0,
    });
  }

  return { window_days: d, series };
}

/**
 * Lawyer workspace: daily counts by transaction_type on qualification.lawyer
 * (purchase/refi/title vs home sale). Budget series unchanged (structured budget on profile).
 */
async function getLawyerIntentAndBudgetTrends(uid, d, since) {
  const rows = await LeadMatch.aggregate([
    { $match: { user_id: uid, createdAt: { $gte: since } } },
    {
      $lookup: {
        from: 'leadprofiles',
        localField: 'lead_profile_id',
        foreignField: '_id',
        as: 'profile',
      },
    },
    { $unwind: { path: '$profile', preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
        tx: { $ifNull: ['$profile.qualification.lawyer.transaction_type', ''] },
        budget_min: { $ifNull: ['$profile.budget_profile.min_budget', null] },
        budget_max: { $ifNull: ['$profile.budget_profile.max_budget', null] },
      },
    },
    {
      $addFields: {
        budget_point: {
          $cond: [
            { $and: [{ $ne: ['$budget_min', null] }, { $ne: ['$budget_max', null] }] },
            { $divide: [{ $add: ['$budget_min', '$budget_max'] }, 2] },
            { $cond: [{ $ne: ['$budget_max', null] }, '$budget_max', '$budget_min'] },
          ],
        },
      },
    },
    {
      $group: {
        _id: '$day',
        purchase_side: {
          $sum: {
            $cond: [{ $in: ['$tx', ['home_purchase', 'refinance', 'title_transfer']] }, 1, 0],
          },
        },
        sale_side: {
          $sum: { $cond: [{ $eq: ['$tx', 'home_sale'] }, 1, 0] },
        },
        budget_sum: {
          $sum: { $cond: [{ $ne: ['$budget_point', null] }, '$budget_point', 0] },
        },
        budget_count: {
          $sum: { $cond: [{ $ne: ['$budget_point', null] }, 1, 0] },
        },
      },
    },
  ]);

  const byDay = new Map(rows.map((r) => [r._id, r]));
  const intent = [];
  const budget = [];
  for (let i = d - 1; i >= 0; i -= 1) {
    const dt = new Date();
    dt.setUTCHours(0, 0, 0, 0);
    dt.setUTCDate(dt.getUTCDate() - i);
    const key = dt.toISOString().slice(0, 10);
    const label = `${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${String(dt.getUTCDate()).padStart(2, '0')}`;
    const row = byDay.get(key);
    intent.push({
      date: key,
      label,
      purchase_side: row?.purchase_side || 0,
      sale_side: row?.sale_side || 0,
    });
    budget.push({
      date: key,
      label,
      budget_avg: row && row.budget_count > 0 ? Math.round(row.budget_sum / row.budget_count) : 0,
      sample_size: row?.budget_count || 0,
    });
  }

  return {
    window_days: d,
    intent_metric: 'lawyer_transaction',
    intent,
    budget,
  };
}

/**
 * Daily buckets of lead intent (buyers vs sellers for agents) and budget averages, grouped by the
 * day the LeadMatch was created. Joins the matching LeadProfile for intent + structured
 * budget. Produces one row per UTC day in the window, with zero-fill for empty days.
 *
 * For lawyer accounts, uses transaction_type on qualification.lawyer instead (purchase_side vs sale_side).
 */
export async function getLeadIntentAndBudgetTrends(userId, { days = 30, viewerRole = null } = {}) {
  const d = parseDays(days);
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = sinceDate(days);
  const roleNorm = String(viewerRole || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (roleNorm === PROFESSIONAL_TYPE.LAWYER || roleNorm === 'lawyer') {
    return getLawyerIntentAndBudgetTrends(uid, d, since);
  }

  const rows = await LeadMatch.aggregate([
    { $match: { user_id: uid, createdAt: { $gte: since } } },
    {
      $lookup: {
        from: 'leadprofiles',
        localField: 'lead_profile_id',
        foreignField: '_id',
        as: 'profile',
      },
    },
    { $unwind: { path: '$profile', preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } },
        intent_resolved: {
          $let: {
            vars: {
              // Prefer profile intent, fall back to lead_type derivation ("buyer_lead" etc.)
              profIntent: { $ifNull: ['$profile.intent', null] },
              typeIntent: {
                $switch: {
                  branches: [
                    {
                      case: { $regexMatch: { input: { $ifNull: ['$lead_type', ''] }, regex: /buyer|client/i } },
                      then: 'buy',
                    },
                    {
                      case: { $regexMatch: { input: { $ifNull: ['$lead_type', ''] }, regex: /seller/i } },
                      then: 'sell',
                    },
                  ],
                  default: 'unknown',
                },
              },
            },
            in: { $ifNull: ['$$profIntent', '$$typeIntent'] },
          },
        },
        budget_min: { $ifNull: ['$profile.budget_profile.min_budget', null] },
        budget_max: { $ifNull: ['$profile.budget_profile.max_budget', null] },
      },
    },
    {
      $addFields: {
        budget_point: {
          $cond: [
            { $and: [{ $ne: ['$budget_min', null] }, { $ne: ['$budget_max', null] }] },
            { $divide: [{ $add: ['$budget_min', '$budget_max'] }, 2] },
            { $cond: [{ $ne: ['$budget_max', null] }, '$budget_max', '$budget_min'] },
          ],
        },
      },
    },
    {
      $group: {
        _id: '$day',
        buyers: {
          $sum: { $cond: [{ $regexMatch: { input: { $ifNull: ['$intent_resolved', ''] }, regex: /buy|client/i } }, 1, 0] },
        },
        sellers: {
          $sum: { $cond: [{ $regexMatch: { input: { $ifNull: ['$intent_resolved', ''] }, regex: /sell/i } }, 1, 0] },
        },
        budget_sum: {
          $sum: { $cond: [{ $ne: ['$budget_point', null] }, '$budget_point', 0] },
        },
        budget_count: {
          $sum: { $cond: [{ $ne: ['$budget_point', null] }, 1, 0] },
        },
      },
    },
  ]);

  const byDay = new Map(rows.map((r) => [r._id, r]));
  const intent = [];
  const budget = [];
  for (let i = d - 1; i >= 0; i -= 1) {
    const dt = new Date();
    dt.setUTCHours(0, 0, 0, 0);
    dt.setUTCDate(dt.getUTCDate() - i);
    const key = dt.toISOString().slice(0, 10);
    const label = `${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${String(dt.getUTCDate()).padStart(2, '0')}`;
    const row = byDay.get(key);
    intent.push({
      date: key,
      label,
      buyers: row?.buyers || 0,
      sellers: row?.sellers || 0,
    });
    budget.push({
      date: key,
      label,
      budget_avg: row && row.budget_count > 0 ? Math.round(row.budget_sum / row.budget_count) : 0,
      sample_size: row?.budget_count || 0,
    });
  }

  return { window_days: d, intent_metric: 'buyer_seller', intent, budget };
}

/** Section H — professional performance snapshot for dashboard. */
export async function getProfessionalPerformanceInsights(userId, { days = 30 } = {}) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = sinceDate(days);
  const d = parseDays(days);

  // All 4 DB operations run in parallel — each starts with its own indexed $match
  // so MongoDB can use existing indexes (no full collection scan from $facet).
  const [cohortAgg, closedDealsCount, referralAgg, kpiAggRows] = await Promise.all([
    LeadMatch.aggregate([
      { $match: { user_id: uid, createdAt: { $gte: since } } },
      {
        $group: {
          _id: null,
          leads_in_window: { $sum: 1 },
          closed_won: { $sum: { $cond: [{ $eq: ['$match_status', 'converted'] }, 1, 0] } },
        },
      },
    ]),
    LeadMatch.countDocuments({ user_id: uid, match_status: 'converted' }),
    Referral.aggregate([
      {
        $match: {
          $or: [{ user_id: uid }, { target_user_id: uid }],
          createdAt: { $gte: since },
        },
      },
      {
        $group: {
          _id: null,
          outbound: { $sum: { $cond: [{ $eq: ['$user_id', uid] }, 1, 0] } },
          inbound: { $sum: { $cond: [{ $eq: ['$target_user_id', uid] }, 1, 0] } },
          successful: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $in: ['$status', ['accepted', 'completed']] },
                    { $or: [{ $eq: ['$user_id', uid] }, { $eq: ['$target_user_id', uid] }] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
    LeadKpiEvent.aggregate([
      { $match: { user_id: uid, occurred_at: { $gte: since } } },
      {
        $group: {
          _id: null,
          lead_views: { $sum: { $cond: [{ $eq: ['$event_type', 'lead_viewed'] }, 1, 0] } },
          appointments: { $sum: { $cond: [{ $eq: ['$event_type', 'appointment_booked'] }, 1, 0] } },
          nurture_sent: { $sum: { $cond: [{ $eq: ['$event_type', 'nurture_email_sent'] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const cohort = cohortAgg?.[0] || { leads_in_window: 0, closed_won: 0 };
  const closedDeals = closedDealsCount ?? 0;
  const ref = referralAgg?.[0] || { outbound: 0, inbound: 0, successful: 0 };
  const kpi = kpiAggRows?.[0] || { lead_views: 0, appointments: 0, nurture_sent: 0 };
  const leadsInWindow = Number(cohort.leads_in_window || 0);
  const closedWon = Number(cohort.closed_won || 0);
  const refTotal = Number(ref.outbound || 0) + Number(ref.inbound || 0);
  const refSuccess = Number(ref.successful || 0);

  const engagementDenominator = Math.max(leadsInWindow, 1);
  const engagement_quality = Number(
    (
      (Number(kpi.lead_views || 0) + Number(kpi.appointments || 0) * 2 + Number(kpi.nurture_sent || 0)) /
      engagementDenominator
    ).toFixed(2),
  );

  return {
    window_days: d,
    conversion_rate: leadsInWindow > 0 ? Number((closedWon / leadsInWindow).toFixed(3)) : 0,
    avg_response_time_minutes: null,
    engagement_quality,
    referral_success_rate: refTotal > 0 ? Number((refSuccess / refTotal).toFixed(3)) : 0,
    closed_deals: Number(closedDeals || 0),
    closed_deals_in_window: closedWon,
    collaboration_score: refTotal > 0 ? Math.min(100, Math.round((refSuccess / refTotal) * 100)) : 0,
    referrals_outbound: Number(ref.outbound || 0),
    referrals_inbound: Number(ref.inbound || 0),
  };
}

export async function getLeadKpiFunnel(userId, { days = 30 } = {}) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = sinceDate(days);
  const rows = await LeadKpiEvent.aggregate([
    { $match: { user_id: uid, occurred_at: { $gte: since } } },
    {
      $group: {
        _id: '$event_type',
        count: { $sum: 1 },
      },
    },
  ]);
  const byType = Object.fromEntries(rows.map((r) => [r._id, r.count]));
  const stages = [
    { id: 'lead_created', label: 'Lead Created', count: byType.lead_created || 0 },
    { id: 'lead_updated', label: 'Lead Updated', count: byType.lead_updated || 0 },
    { id: 'appointment_booked', label: 'Appointment Booked', count: byType.appointment_booked || 0 },
    { id: 'appointment_canceled', label: 'Appointment Canceled', count: byType.appointment_canceled || 0 },
  ];

  const created = stages[0].count || 0;
  const withRates = stages.map((s) => ({
    ...s,
    rate_vs_created: created > 0 ? Number((s.count / created).toFixed(3)) : 0,
  }));

  return {
    window_days: parseDays(days),
    stages: withRates,
  };
}

function resolveCommissionRate(profile) {
  const explicit = Number(profile?.commission_rate_percent);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return 2.5;
}

/**
 * Pipeline value from actual lead budgets.
 * For each hot lead: take their LeadProfile budget midpoint × commission rate.
 * Sum across all hot leads to get total estimated pipeline value.
 */
export async function getPipelineValueEstimate(userId, { days = 30 } = {}) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = sinceDate(days);

  const [profile, hotLeadsWithBudget] = await Promise.all([
    ProfessionalProfile.findOne({ user_id: uid })
      .select('commission_rate_percent')
      .lean(),
    LeadMatch.aggregate([
      {
        $match: {
          user_id: uid,
          createdAt: { $gte: since },
          ...VISIBLE_LEAD_MATCH_FILTER,
        },
      },
      {
        $lookup: {
          from: 'chatconversations',
          localField: 'conversation_id',
          foreignField: '_id',
          as: 'conversation',
        },
      },
      { $unwind: { path: '$conversation', preserveNullAndEmptyArrays: true } },
      {
        $match: {
          $or: [
            { 'conversation.lead_grade': 'hot' },
            { match_score: { $gte: 75 } },
          ],
        },
      },
      {
        $lookup: {
          from: 'leadprofiles',
          localField: 'lead_profile_id',
          foreignField: '_id',
          as: 'lead_profile',
        },
      },
      { $unwind: { path: '$lead_profile', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          budget_min: { $ifNull: ['$lead_profile.budget_profile.min_budget', null] },
          budget_max: { $ifNull: ['$lead_profile.budget_profile.max_budget', null] },
        },
      },
    ]),
  ]);

  const commissionRatePercent = resolveCommissionRate(profile);
  const hotLeads = hotLeadsWithBudget.length;
  let totalPipelineValue = 0;
  let leadsWithBudget = 0;

  for (const lead of hotLeadsWithBudget) {
    const min = Number(lead.budget_min);
    const max = Number(lead.budget_max);
    let dealValue = 0;

    if (Number.isFinite(min) && min > 0 && Number.isFinite(max) && max > 0) {
      dealValue = (min + max) / 2;
    } else if (Number.isFinite(max) && max > 0) {
      dealValue = max;
    } else if (Number.isFinite(min) && min > 0) {
      dealValue = min;
    }

    if (dealValue > 0) {
      leadsWithBudget += 1;
      totalPipelineValue += Math.round((dealValue * commissionRatePercent) / 100);
    }
  }

  const avgDealValue = leadsWithBudget > 0
    ? Math.round(totalPipelineValue / leadsWithBudget)
    : 0;

  return {
    hot_leads: hotLeads,
    hot_leads_with_budget: leadsWithBudget,
    commission_rate_percent: commissionRatePercent,
    avg_commission_per_deal: avgDealValue,
    estimated_pipeline_value: totalPipelineValue,
    currency: 'USD',
  };
}
