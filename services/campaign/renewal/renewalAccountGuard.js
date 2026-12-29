import User from '../../../models/User.js';
import EmailDelivery from '../../../models/EmailDelivery.js';
import EmailCampaignEnrollment from '../../../models/EmailCampaignEnrollment.js';
import CampaignRenewalState from '../../../models/CampaignRenewalState.js';
import { recordCampaignEvent } from '../campaignLedger.js';
import { prefixRange } from '../deliveryKeyRange.js';
import { RENEWAL_CAMPAIGN_KEY } from './renewalConstants.js';

const BLOCKED_STATUSES = new Set(['suspended', 'blocked', 'banned', 'disabled', 'inactive']);

export function isSignedUpAccount(user) {
  if (!user?._id) return false;
  return Boolean(String(user.email || '').trim());
}

export function isUserSuspendedOrBlocked(user) {
  if (!user) return true;
  if (user.is_active === false) return true;
  if (user.suspended_at) return true;
  if (user.is_suspended === true || user.isSuspended === true) return true;
  if (user.is_blocked === true || user.isBlocked === true || user.blocked_at) return true;
  const status = String(user.status || '').trim().toLowerCase();
  if (status && BLOCKED_STATUSES.has(status)) return true;
  return false;
}

export function activeUserFilter() {
  return {
    is_active: { $ne: false },
    $or: [{ suspended_at: null }, { suspended_at: { $exists: false } }],
  };
}

export async function stopRenewalForSuspendedUser(userId, { email = '', reason = 'account_suspended_or_blocked', now = new Date() } = {}) {
  const idText = String(userId || '').trim();
  if (!idText) return { stopped: false, cancelled: 0 };
  let resolvedEmail = String(email || '').trim().toLowerCase();
  if (!resolvedEmail) {
    const user = await User.findById(idText).select('email').lean().catch(() => null);
    resolvedEmail = String(user?.email || '').trim().toLowerCase();
  }
  const safeReason = String(reason || 'account_suspended_or_blocked').trim() || 'account_suspended_or_blocked';
  const deliveryOr = [];
  if (resolvedEmail) {
    deliveryOr.push({ recipient: resolvedEmail, ...prefixRange('renewal:') });
  } else {
    const queued = await EmailDelivery.find({
      source: 'campaign_journey',
      status: { $in: ['queued', 'sending'] },
      ...prefixRange('renewal:'),
    }).select('_id idempotency_key').lean();
    const ids = queued.filter((row) => String(row.idempotency_key || '').split(':')[3] === idText).map((row) => row._id);
    if (ids.length) deliveryOr.push({ _id: { $in: ids } });
  }
  if (!deliveryOr.length) deliveryOr.push({ _id: { $exists: false } });
  const [cancelledRes] = await Promise.all([
    EmailDelivery.updateMany(
      {
        source: 'campaign_journey',
        status: { $in: ['queued', 'sending'] },
        $or: deliveryOr,
      },
      {
        $set: {
          status: 'failed',
          last_error: safeReason,
          lease_until: null,
          settled_at: now,
        },
      },
    ).catch(() => ({ modifiedCount: 0 })),
    CampaignRenewalState.findOneAndUpdate(
      { user_id: idText },
      {
        $set: {
          email: resolvedEmail,
          current_stage: 'suspended',
          exited_at: now,
          transitioned_at: now,
        },
      },
      { upsert: true },
    ).catch(() => null),
    resolvedEmail
      ? EmailCampaignEnrollment.updateMany(
        { email: resolvedEmail, status: { $in: ['active', 'paused'] } },
        { $set: { status: 'stopped', stop_reason: 'suspended' } },
      ).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (resolvedEmail) {
    await recordCampaignEvent({
      campaign_id: RENEWAL_CAMPAIGN_KEY,
      step_id: 'account_suspended',
      variant: 'a',
      email: resolvedEmail,
      kind: 'stopped',
      detail: safeReason,
      occurred_at: now,
    }).catch(() => null);
  }
  const cancelled = Number(cancelledRes?.modifiedCount || cancelledRes?.nModified || 0);
  return { stopped: true, cancelled };
}
