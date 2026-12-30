import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientProfile from '../../models/ClientProfile.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import LeadMatch from '../../models/LeadMatch.js';
import NurtureLog from '../../models/NurtureLog.js';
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
  const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const raviSince = new Date(now.getTime() - windows.raviDays * DAY);
  const peerPromise = ConnectionRequest.aggregate([
    { $match: { kind: 'peer', createdAt: { $gte: yearStart }, ...(onlyId ? { from_user_id: onlyId } : {}) } },
    { $group: { _id: '$from_user_id', total: { $sum: 1 } } },
    { $match: { total: { $gte: MATCHING_ALLOWANCES.free_peer_requests } } },
    { $limit: 100 },
  ]).then(async (rows) => ({ rows, users: await usersById(rows.map((row) => row._id)) }));
  const viewsPromise = ProfileViewEvent.find({
    event_type: 'profile_view',
    visitor_user_id: onlyId || { $ne: null },
    timestamp: { $gte: new Date(now.getTime() - windows.storefrontDays * DAY) },
  }).sort({ timestamp: -1 }).limit(500).select('user_id visitor_user_id').lean().then(async (views) => {
    const ids = [];
    const seenIds = new Set();
    for (const view of views) {
      const visitorId = String(view.visitor_user_id || '');
      if (!visitorId || visitorId === String(view.user_id || '') || seenIds.has(visitorId)) continue;
      seenIds.add(visitorId);
      ids.push(view.visitor_user_id);
    }
    const [users, subs] = await Promise.all([
      usersById(ids),
      ids.length ? Subscription.find({ user_id: { $in: ids } }).select('user_id plan_key status').lean() : [],
    ]);
    return { ids, users, subs };
  });
  const raviPromise = ChatConversation.aggregate([
    { $match: { last_interaction_at: { $gte: raviSince }, ...(onlyId ? { user_id: onlyId } : {}) } },
    { $group: { _id: '$user_id', conversations: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $limit: 100 },
  ]).then(async (rows) => {
    const ids = rows.flatMap((row) => row.ids || []);
    const [messageTotals, callTotals, users] = await Promise.all([
      ids.length ? ChatMessage.aggregate([
        { $match: { conversation_id: { $in: ids }, createdAt: { $gte: raviSince } } },
        { $group: { _id: '$conversation_id', total: { $sum: 1 } } },
      ]) : [],
      rows.length ? ProfessionalCall.aggregate([
        { $match: { user_id: { $in: rows.map((row) => String(row._id)) }, createdAt: { $gte: raviSince } } },
        { $group: { _id: '$user_id', total: { $sum: 1 } } },
      ]) : [],
      usersById(rows.map((row) => row._id)),
    ]);
    return { rows, messageTotals, callTotals, users };
  });
  const idlePromise = User.find({
    last_login_at: { $gte: new Date(now.getTime() - windows.inactiveWithinDays * DAY), $lte: new Date(now.getTime() - windows.inactiveAfterDays * DAY) },
    is_active: { $ne: false },
    role: { $ne: 'admin' },
    ...(onlyId ? { _id: onlyId } : {}),
  }).select(USER_SELECT).lean().exec();
  const checkoutPromise = CheckoutIntent.find({
    status: 'open',
    recovery_sent: { $ne: '72h' },
    createdAt: { $gte: new Date(now.getTime() - windows.checkoutDays * DAY) },
    ...(onlyId ? { user_id: onlyId } : {}),
  }).select('user_id').lean().then(async (rows) => ({ rows, users: await usersById(rows.map((row) => row.user_id)) }));
  const incompletePromise = User.find({
    is_active: { $ne: false },
    role: { $in: ['agent', 'mortgage_broker', 'lawyer', 'client'] },
    createdAt: { $gte: new Date(now.getTime() - windows.incompleteWithinDays * DAY), $lte: new Date(now.getTime() - windows.incompleteAfterDays * DAY) },
    ...(onlyId ? { _id: onlyId } : {}),
  }).select(USER_SELECT).lean().exec().then(async (incompleteUsers) => {
    const clientIds = incompleteUsers.filter((user) => user.role === 'client').map((user) => user._id);
    const professionalIds = incompleteUsers.filter((user) => user.role !== 'client').map((user) => user._id);
    const [clientProfiles, professionalProfiles] = await Promise.all([
      clientIds.length ? ClientProfile.find({ user_id: { $in: clientIds } }).lean() : [],
      professionalIds.length ? ProfessionalProfile.find({ user_id: { $in: professionalIds } }).lean() : [],
    ]);
    return { incompleteUsers, clientProfiles, professionalProfiles };
  });
  const matchesPromise = LeadMatch.find({ createdAt: { $gte: new Date(now.getTime() - windows.matchLookbackMs) }, ...(onlyId ? { user_id: onlyId } : {}) }).sort({ createdAt: -1 }).limit(100).select('_id user_id').lean().exec().then(async (matches) => ({ matches, matchUsers: await usersById(matches.map((row) => row.user_id)) }));
  const subsPromise = Subscription.find({ status: { $in: PAID_STATUSES }, ...(onlyId ? { user_id: onlyId } : {}) }).lean().exec().then(async (subs) => {
    const year = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const allowanceIds = subs.map((row) => row.user_id).filter(Boolean);
    const [subUsers, matchTotals, quotaCounts] = await Promise.all([
      usersById(subs.map((row) => row.user_id)),
      allowanceIds.length
        ? LeadMatch.aggregate([
          { $match: { user_id: { $in: allowanceIds }, createdAt: { $gte: year } } },
          { $group: { _id: '$user_id', total: { $sum: 1 } } },
        ])
        : [],
      (async () => {
        const needs = subs.map((sub) => {
          const limits = getPlanLimitsForSubscription(sub) || {};
          return {
            captured: Boolean(limits.captured_leads && Number.isFinite(limits.captured_leads)),
            sends: Boolean(limits.followup_actions && Number.isFinite(limits.followup_actions)),
            chats: Boolean(limits.chatbot_conversations && Number.isFinite(limits.chatbot_conversations)),
          };
        });
        const idsFor = (field) => subs.filter((sub, index) => needs[index][field] && sub.user_id).map((sub) => sub.user_id);
        const capturedIds = idsFor('captured');
        const sendIds = idsFor('sends');
        const chatIds = idsFor('chats');
        const groupCount = (model, match) => model.aggregate([{ $match: match }, { $group: { _id: '$user_id', total: { $sum: 1 } } }]);
        const [capturedRows, sendRows, chatRows] = await Promise.all([
          capturedIds.length ? groupCount(LeadMatch, { user_id: { $in: capturedIds } }) : [],
          sendIds.length ? groupCount(NurtureLog, { user_id: { $in: sendIds }, $or: [{ status: 'sent' }, { status: 'queued', createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } }] }) : [],
          chatIds.length ? groupCount(ChatConversation, { user_id: { $in: chatIds } }) : [],
        ]);
        const toMap = (rows) => new Map(rows.map((row) => [String(row._id), row.total]));
        const capturedBy = toMap(capturedRows);
        const sendsBy = toMap(sendRows);
        const chatsBy = toMap(chatRows);
        return subs.map((sub, index) => ({
          captured: needs[index].captured ? capturedBy.get(String(sub.user_id)) || 0 : 0,
          sends: needs[index].sends ? sendsBy.get(String(sub.user_id)) || 0 : 0,
          chats: needs[index].chats ? chatsBy.get(String(sub.user_id)) || 0 : 0,
        }));
      })(),
    ]);
    return { subs, subUsers, matchTotals, quotaCounts };
  });
  for (const pending of [peerPromise, viewsPromise, raviPromise, idlePromise, checkoutPromise, incompletePromise, matchesPromise, subsPromise]) pending.catch(() => {});
  const { incompleteUsers, clientProfiles, professionalProfiles } = await incompletePromise;
  const clientBy = new Map(clientProfiles.map((row) => [String(row.user_id), row]));
  const professionalBy = new Map(professionalProfiles.map((row) => [String(row.user_id), row]));
  for (const user of incompleteUsers) {
    if (!profileIsIncomplete(user, clientBy.get(String(user._id)), professionalBy.get(String(user._id)))) continue;
    remember(found, user, 'incomplete_profile', only);
  }

  const { matches, matchUsers } = await matchesPromise;
  for (const match of matches) remember(found, matchUsers.get(String(match.user_id)), 'new_potential_match', only);

  const { subs, subUsers, matchTotals, quotaCounts } = await subsPromise;
  const usedBy = new Map(matchTotals.map((row) => [String(row._id), row.total]));
  for (const [index, sub] of subs.entries()) {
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
      const captured = quotaCounts[index].captured;
      const ratio = captured / limits.captured_leads;
      if (ratio >= 0.8 && ratio < 1) remember(found, user, 'allowance_approaching', only);
    }
    if (limits.followup_actions && Number.isFinite(limits.followup_actions)) {
      const sends = quotaCounts[index].sends;
      const ratio = sends / limits.followup_actions;
      if (ratio >= 0.8 && ratio < 1) remember(found, user, 'allowance_approaching', only);
    }
    if (limits.chatbot_conversations && Number.isFinite(limits.chatbot_conversations)) {
      const chats = quotaCounts[index].chats;
      const ratio = chats / limits.chatbot_conversations;
      if (ratio >= 0.8 && ratio < 1) remember(found, user, 'allowance_approaching', only);
    }
  }

  const { rows: peerRows, users: peerUsers } = await peerPromise;
  for (const row of peerRows) remember(found, peerUsers.get(String(row._id)), 'matching_allowance_reached', only);

  const { ids: visitorIds, users: visitorUsers, subs: visitorSubs } = await viewsPromise;
  const subByVisitor = new Map(visitorSubs.map((row) => [String(row.user_id), row]));
  for (const visitorId of visitorIds) {
    const user = visitorUsers.get(String(visitorId));
    if (!user || user.role === 'client') continue;
    const sub = subByVisitor.get(String(visitorId));
    if (sub && PAID_STATUSES.includes(String(sub.status || '')) && sub.plan_key === 'enterprise') continue;
    remember(found, user, 'storefront_viewed', only);
  }

  const { rows: convRows, messageTotals, callTotals, users: raviUsers } = await raviPromise;
  const messagesByConversation = new Map(messageTotals.map((row) => [String(row._id), row.total]));
  const callsByUser = new Map(callTotals.map((row) => [String(row._id), row.total]));
  for (const row of convRows) {
    const msgCount = (row.ids || []).reduce((sum, id) => sum + (messagesByConversation.get(String(id)) || 0), 0);
    const callCount = callsByUser.get(String(row._id)) || 0;
    const totalActivity = Number(row.conversations || 0) + callCount;
    if (msgCount < 5 && totalActivity < 3) continue;
    remember(found, raviUsers.get(String(row._id)), 'frequent_ravi', only);
  }

  const idleUsers = await idlePromise;
  for (const user of idleUsers) {
    const reason = idleReason(user, now);
    if (reason) remember(found, user, reason, only);
  }

  const { rows: open, users: checkoutUsers } = await checkoutPromise;
  for (const intent of open) remember(found, checkoutUsers.get(String(intent.user_id)), 'abandoned_checkout', only);
  return found;
}
