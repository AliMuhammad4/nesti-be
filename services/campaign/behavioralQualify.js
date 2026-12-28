import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientProfile from '../../models/ClientProfile.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import LeadMatch from '../../models/LeadMatch.js';
import ConnectionRequest from '../../models/ConnectionRequest.js';
import ProfileViewEvent from '../../models/ProfileViewEvent.js';
import ChatConversation from '../../models/ChatConversation.js';
import ChatMessage from '../../models/ChatMessage.js';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import CheckoutIntent from '../../models/CheckoutIntent.js';
import { evaluateProfessionalProfileSetup } from '../../utils/professionalProfileSetup.js';
import { getClientProfileCompleteness } from '../matching/clientProfileMapper.js';
import { MATCHING_ALLOWANCES, getPlanLimitsForSubscription } from '../billing/entitlements.js';
import { countCapturedLeads, countNurtureSends, countChatbotConversations } from '../billing/planQuota.js';
import { isUserSuspendedOrBlocked } from './renewal/renewalAccountGuard.js';

export const DAY = 24 * 60 * 60 * 1000;
export const BEHAVIORAL_WINDOWS = {
  incompleteAfterDays: 3,
  incompleteWithinDays: 30,
  matchLookbackMs: DAY,
  storefrontDays: 2,
  raviDays: 7,
  inactiveAfterDays: 14,
  inactiveWithinDays: 90,
  inactiveLongDays: 30,
  checkoutDays: 7,
};
export const PAID_STATUSES = ['active', 'past_due', 'trialing', 'unpaid', 'incomplete'];
const USER_SELECT = 'email first_name last_name phone role is_active suspended_at status profile_image createdAt last_login_at client_trial_started_at client_trial_ends_at';

export function profileIsIncomplete(user, clientProfile, professionalProfile) {
  if (!user || user.role === 'admin') return false;
  if (user.role === 'client') return getClientProfileCompleteness(clientProfile || {}).percentage < 100;
  if (!['agent', 'mortgage_broker', 'lawyer'].includes(user.role)) return false;
  const setup = evaluateProfessionalProfileSetup(user, professionalProfile || {});
  return !(setup.personal_complete && setup.business_complete);
}

export function idleReason(user, now = new Date()) {
  if (!user?.last_login_at) return '';
  const idleDays = Math.floor((now.getTime() - new Date(user.last_login_at).getTime()) / DAY);
  if (idleDays >= BEHAVIORAL_WINDOWS.inactiveLongDays && idleDays <= BEHAVIORAL_WINDOWS.inactiveWithinDays) return 'inactive_30d';
  if (idleDays >= BEHAVIORAL_WINDOWS.inactiveAfterDays) return 'inactive_14d';
  return '';
}

function remember(found, user, reason, only) {
  if (!user?.email || user.role === 'admin' || user.is_active === false || isUserSuspendedOrBlocked(user)) return;
  if (only && String(user._id) !== String(only.userId || '')) return;
  const id = String(user._id);
  if (!found.has(id)) found.set(id, { user, reasons: new Set() });
  found.get(id).reasons.add(reason);
}

async function usersById(ids) {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (!unique.length) return new Map();
  const rows = await User.find({ _id: { $in: unique } }).select(USER_SELECT).lean();
  return new Map(rows.map((row) => [String(row._id), row]));
}

export async function qualifyBehavioralUsers(now = new Date(), only = null) {
  const found = new Map();
  const windows = BEHAVIORAL_WINDOWS;
  const onlyId = only?.userId || null;
  const incompleteUsers = await User.find({
    is_active: { $ne: false },
    role: { $in: ['agent', 'mortgage_broker', 'lawyer', 'client'] },
    createdAt: { $gte: new Date(now.getTime() - windows.incompleteWithinDays * DAY), $lte: new Date(now.getTime() - windows.incompleteAfterDays * DAY) },
    ...(onlyId ? { _id: onlyId } : {}),
  }).select(USER_SELECT).lean();
  const clientIds = incompleteUsers.filter((user) => user.role === 'client').map((user) => user._id);
  const professionalIds = incompleteUsers.filter((user) => user.role !== 'client').map((user) => user._id);
  const [clientProfiles, professionalProfiles] = await Promise.all([
    clientIds.length ? ClientProfile.find({ user_id: { $in: clientIds } }).lean() : [],
    professionalIds.length ? ProfessionalProfile.find({ user_id: { $in: professionalIds } }).lean() : [],
  ]);
  const clientBy = new Map(clientProfiles.map((row) => [String(row.user_id), row]));
  const professionalBy = new Map(professionalProfiles.map((row) => [String(row.user_id), row]));
  for (const user of incompleteUsers) {
    if (!profileIsIncomplete(user, clientBy.get(String(user._id)), professionalBy.get(String(user._id)))) continue;
    remember(found, user, 'incomplete_profile', only);
  }

  const matches = await LeadMatch.find({ createdAt: { $gte: new Date(now.getTime() - windows.matchLookbackMs) }, ...(onlyId ? { user_id: onlyId } : {}) }).sort({ createdAt: -1 }).limit(100).select('_id user_id').lean();
  const matchUsers = await usersById(matches.map((row) => row.user_id));
  for (const match of matches) remember(found, matchUsers.get(String(match.user_id)), 'new_potential_match', only);

  const year = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const subs = await Subscription.find({ status: { $in: PAID_STATUSES }, ...(onlyId ? { user_id: onlyId } : {}) }).lean();
  const subUsers = await usersById(subs.map((row) => row.user_id));
  const allowanceIds = subs.map((row) => row.user_id).filter(Boolean);
  const matchTotals = allowanceIds.length
    ? await LeadMatch.aggregate([
      { $match: { user_id: { $in: allowanceIds }, createdAt: { $gte: year } } },
      { $group: { _id: '$user_id', total: { $sum: 1 } } },
    ])
    : [];
  const usedBy = new Map(matchTotals.map((row) => [String(row._id), row.total]));
  for (const sub of subs) {
    const user = subUsers.get(String(sub.user_id));
    if (!user) continue;
    const planKey = String(sub.plan_key || 'basic').toLowerCase();
    const allowance = planKey === 'basic'
      ? MATCHING_ALLOWANCES.basic_client_opportunities
      : planKey === 'standard'
        ? MATCHING_ALLOWANCES.standard_client_opportunities
        : null;
    if (allowance != null) {
      const used = usedBy.get(String(user._id)) || 0;
      if (used >= allowance) remember(found, user, 'matching_allowance_reached', only);
      else if (used >= Math.max(1, Math.floor(allowance * 0.8))) remember(found, user, 'allowance_approaching', only);
    }
    const limits = getPlanLimitsForSubscription(sub) || {};
    if (limits.captured_leads && Number.isFinite(limits.captured_leads)) {
      const captured = await countCapturedLeads(user._id);
      const ratio = captured / limits.captured_leads;
      if (ratio >= 0.8 && ratio < 1) remember(found, user, 'allowance_approaching', only);
    }
    if (limits.followup_actions && Number.isFinite(limits.followup_actions)) {
      const sends = await countNurtureSends(user._id);
      const ratio = sends / limits.followup_actions;
      if (ratio >= 0.8 && ratio < 1) remember(found, user, 'allowance_approaching', only);
    }
    if (limits.chatbot_conversations && Number.isFinite(limits.chatbot_conversations)) {
      const chats = await countChatbotConversations(user._id);
      const ratio = chats / limits.chatbot_conversations;
      if (ratio >= 0.8 && ratio < 1) remember(found, user, 'allowance_approaching', only);
    }
  }

  const peerRows = await ConnectionRequest.aggregate([
    { $match: { kind: 'peer', createdAt: { $gte: year }, ...(onlyId ? { from_user_id: onlyId } : {}) } },
    { $group: { _id: '$from_user_id', total: { $sum: 1 } } },
    { $match: { total: { $gte: MATCHING_ALLOWANCES.free_peer_requests } } },
    { $limit: 100 },
  ]);
  const peerUsers = await usersById(peerRows.map((row) => row._id));
  for (const row of peerRows) remember(found, peerUsers.get(String(row._id)), 'matching_allowance_reached', only);

  const views = await ProfileViewEvent.find({
    event_type: 'profile_view',
    visitor_user_id: onlyId || { $ne: null },
    timestamp: { $gte: new Date(now.getTime() - windows.storefrontDays * DAY) },
  }).sort({ timestamp: -1 }).limit(500).select('user_id visitor_user_id').lean();
  const visitorIds = [];
  const seen = new Set();
  for (const view of views) {
    const visitorId = String(view.visitor_user_id || '');
    if (!visitorId || visitorId === String(view.user_id || '') || seen.has(visitorId)) continue;
    seen.add(visitorId);
    visitorIds.push(view.visitor_user_id);
  }
  const [visitorUsers, visitorSubs] = await Promise.all([
    usersById(visitorIds),
    visitorIds.length ? Subscription.find({ user_id: { $in: visitorIds } }).select('user_id plan_key status').lean() : [],
  ]);
  const subByVisitor = new Map(visitorSubs.map((row) => [String(row.user_id), row]));
  for (const visitorId of visitorIds) {
    const user = visitorUsers.get(String(visitorId));
    if (!user || user.role === 'client') continue;
    const sub = subByVisitor.get(String(visitorId));
    if (sub && PAID_STATUSES.includes(String(sub.status || '')) && sub.plan_key === 'enterprise') continue;
    remember(found, user, 'storefront_viewed', only);
  }

  const since = new Date(now.getTime() - windows.raviDays * DAY);
  const convRows = await ChatConversation.aggregate([
    { $match: { last_interaction_at: { $gte: since }, ...(onlyId ? { user_id: onlyId } : {}) } },
    { $group: { _id: '$user_id', conversations: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $limit: 100 },
  ]);
  const convIds = convRows.flatMap((row) => row.ids || []);
  const [messageTotals, callTotals, raviUsers] = await Promise.all([
    convIds.length ? ChatMessage.aggregate([
      { $match: { conversation_id: { $in: convIds }, createdAt: { $gte: since } } },
      { $group: { _id: '$conversation_id', total: { $sum: 1 } } },
    ]) : [],
    convRows.length ? ProfessionalCall.aggregate([
      { $match: { user_id: { $in: convRows.map((row) => String(row._id)) }, createdAt: { $gte: since } } },
      { $group: { _id: '$user_id', total: { $sum: 1 } } },
    ]) : [],
    usersById(convRows.map((row) => row._id)),
  ]);
  const messagesByConversation = new Map(messageTotals.map((row) => [String(row._id), row.total]));
  const callsByUser = new Map(callTotals.map((row) => [String(row._id), row.total]));
  for (const row of convRows) {
    const msgCount = (row.ids || []).reduce((sum, id) => sum + (messagesByConversation.get(String(id)) || 0), 0);
    const callCount = callsByUser.get(String(row._id)) || 0;
    const totalActivity = Number(row.conversations || 0) + callCount;
    if (msgCount < 5 && totalActivity < 3) continue;
    remember(found, raviUsers.get(String(row._id)), 'frequent_ravi', only);
  }

  const idleUsers = await User.find({
    last_login_at: { $gte: new Date(now.getTime() - windows.inactiveWithinDays * DAY), $lte: new Date(now.getTime() - windows.inactiveAfterDays * DAY) },
    is_active: { $ne: false },
    role: { $ne: 'admin' },
    ...(onlyId ? { _id: onlyId } : {}),
  }).select(USER_SELECT).lean();
  for (const user of idleUsers) {
    const reason = idleReason(user, now);
    if (reason) remember(found, user, reason, only);
  }

  const open = await CheckoutIntent.find({
    status: 'open',
    recovery_sent: { $ne: '72h' },
    createdAt: { $gte: new Date(now.getTime() - windows.checkoutDays * DAY) },
    ...(onlyId ? { user_id: onlyId } : {}),
  }).select('user_id').lean();
  const checkoutUsers = await usersById(open.map((row) => row.user_id));
  for (const intent of open) remember(found, checkoutUsers.get(String(intent.user_id)), 'abandoned_checkout', only);
  return found;
}
