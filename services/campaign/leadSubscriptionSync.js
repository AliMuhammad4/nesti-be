import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import User from '../../models/User.js';
import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';

export const PLAN_PAID_STATUSES = ['active', 'trialing', 'past_due'];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function userHasPaidPlan(userId) {
  if (!userId) return false;
  const [pro, client] = await Promise.all([
    Subscription.exists({ user_id: userId, status: { $in: PLAN_PAID_STATUSES } }),
    ClientSubscription.exists({ user_id: userId, status: { $in: PLAN_PAID_STATUSES } }),
  ]);
  return Boolean(pro || client);
}

/**
 * Keep a lead's Joined mark in step with the subscription. A paid plan marks the
 * lead Joined; when the plan ends the mark clears and the lead moves to Need more nurture.
 */
export async function syncLeadJoinedForUser(userId) {
  if (!userId || EnterpriseInquiry.db?.readyState !== 1) return { joined: 0, reopened: 0 };
  const user = await User.findById(userId).select('email').lean();
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) return { joined: 0, reopened: 0 };
  const match = { email: new RegExp('^\\s*' + escapeRegex(email) + '\\s*$', 'i') };
  if (await userHasPaidPlan(userId)) {
    const result = await EnterpriseInquiry.updateMany(
      { ...match, close_outcome: { $ne: 'won' } },
      { $set: { close_outcome: 'won', closed_at: new Date(), status: 'resolved', user_id: userId, 'call_queue.status': 'cancelled' } },
    );
    return { joined: result.modifiedCount || 0, reopened: 0 };
  }
  const result = await EnterpriseInquiry.updateMany(
    { ...match, close_outcome: 'won' },
    { $set: { close_outcome: '', closed_at: null, status: 'pending', pipeline_stage: 'closed', reopened_at: new Date() }, $inc: { reopen_count: 1 } },
  );
  if (result.modifiedCount) {
    await import('../admin/salesPipelineVersion.js').then((mod) => mod.bumpSalesPipelineVersion()).catch(() => {});
    await import('../admin/adminSalesPipelineService.js').then((mod) => mod.clearSalesPipelineCache()).catch(() => {});
  }
  return { joined: 0, reopened: result.modifiedCount || 0 };
}
