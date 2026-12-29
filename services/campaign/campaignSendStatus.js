import EmailCampaignEnrollment from '../../models/EmailCampaignEnrollment.js';
import EmailDelivery from '../../models/EmailDelivery.js';
import { MARKETING_SOURCES } from './campaignCore.js';
import { OPEN_ENROLLMENT, inOnboardingOrTrialOverlap, loadFrequencyConfig, marketingCounts, openRoleEnrollment } from './campaignEligibility.js';
import { roleCampaignName } from './contactIdentity.js';
import { prefixRange } from './deliveryKeyRange.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const STOP_REASON_TEXT = {
  paid: 'This contact is on a paid plan, so campaign emails stay stopped.',
  signed_up: 'This contact has signed up, so campaign emails stay stopped.',
  no_consent: 'This contact has no current consent, so campaign emails stay stopped.',
  suppressed: 'This contact unsubscribed, bounced, or reported spam.',
  opted_out: 'This contact unsubscribed.',
  sales: 'This contact was moved to sales, so campaign emails stay stopped.',
  in_other_campaign: 'This contact is already in another campaign.',
};

function normal(email) {
  return String(email || '').trim().toLowerCase();
}

export function stopReasonText(reason) {
  const key = String(reason || '').trim();
  if (!key) return '';
  return STOP_REASON_TEXT[key] || key.replaceAll('_', ' ');
}

export function weeklyCapNote(weeklyCount, weeklyCap) {
  if (Number(weeklyCount) >= Number(weeklyCap)) {
    return `Waiting because this contact already has ${weeklyCount} of ${weeklyCap} marketing emails this week.`;
  }
  return '';
}

export function dailyCapNote(dailyCount, dailyCap) {
  if (Number(dailyCount) >= Number(dailyCap)) {
    return `Waiting because this contact already has ${dailyCount} of ${dailyCap} marketing emails today.`;
  }
  return '';
}

export function roleWaitNote(campaignKey) {
  const name = roleCampaignName(campaignKey);
  return name
    ? `Waiting because this contact is in the ${name} campaign.`
    : 'Waiting because this contact is in another campaign.';
}

export function pauseWaitNote(kind = 'campaign') {
  if (kind === 'contact') return 'Waiting because campaign emails are paused for this contact.';
  return 'Waiting because this campaign is paused.';
}

export function windowWaitNote() {
  return 'Waiting because it is outside the weekday sending window.';
}

export function capWaitReason(sendStatus) {
  return dailyCapNote(sendStatus?.marketing_day_count, sendStatus?.marketing_day_cap)
    || weeklyCapNote(sendStatus?.marketing_week_count, sendStatus?.marketing_week_cap);
}

function marketingFamily(source, idempotencyKey) {
  const key = String(idempotencyKey || '');
  if (source === 'campaign' || key.startsWith('campaign:') || key.startsWith('click-followup:')) return 'role';
  if (key.startsWith('weekly:')) return 'weekly';
  if (key.startsWith('renewal:')) return 'renewal';
  if (/^trial-(pro|client|ended|ending)-/.test(key)) return 'trial';
  if (key.startsWith('onboarding:')) return 'free_profile';
  if (key.startsWith('behavior:') || key.startsWith('inactive:') || key.startsWith('inactive-return:') || key.startsWith('checkout-recovery:') || key.startsWith('signup-recovery:')) return 'behavioral';
  return '';
}

export async function campaignHoldReason(email, now = new Date(), { roleOverlap = true, onboardingOverlap = false, weeklySameDay = false, crossCampaignSameDay = false, deliverySource = '', deliveryKey = '', userId = null, excludeId = null } = {}) {
  const address = String(email || '').trim().toLowerCase();
  if (!address) return '';
  if (roleOverlap) {
    const open = await openRoleEnrollment(address);
    if (open) return roleWaitNote(open.campaign_key);
  }
  if (onboardingOverlap && await inOnboardingOrTrialOverlap(address, userId, now)) {
    return 'Waiting during onboarding or the trial.';
  }
  if (weeklySameDay) {
    const exclude = excludeId ? { _id: { $ne: excludeId } } : {};
    const sentWeekly = await EmailDelivery.exists({
      recipient: address,
      source: 'campaign_journey',
      ...prefixRange('weekly:'),
      status: { $in: ['sending', 'sent'] },
      createdAt: { $gte: new Date(now.getTime() - DAY_MS) },
      ...exclude,
    });
    if (sentWeekly) return 'Waiting because this contact already received a weekly email today.';
  }
  if (crossCampaignSameDay) {
    const family = marketingFamily(deliverySource, deliveryKey);
    if (family) {
      const since = new Date(now.getTime() - DAY_MS);
      const peers = await EmailDelivery.find({
        recipient: address,
        source: { $in: ['campaign', 'campaign_journey'] },
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
        $or: [
          { status: 'sent', settled_at: { $gte: since } },
          { status: 'sent', settled_at: null, updatedAt: { $gte: since } },
          ...(excludeId ? [{ status: 'sending', _id: { $lt: excludeId } }] : []),
        ],
      }).select('source idempotency_key').lean();
      const other = peers.some((peer) => {
        const peerFamily = marketingFamily(peer.source, peer.idempotency_key);
        return peerFamily && peerFamily !== family;
      });
      if (other) return 'Waiting because this contact already received another campaign email today.';
    }
  }
  const cfg = await loadFrequencyConfig();
  const { dailyCount, weeklyCount } = await marketingCounts(address, now, excludeId);
  return dailyCapNote(dailyCount, cfg.daily_cap) || weeklyCapNote(weeklyCount, cfg.weekly_cap);
}

export async function campaignHoldReasons(emails, now = new Date(), options = {}) {
  const addresses = [...new Set((emails || []).map(normal).filter(Boolean))];
  const reasons = new Map(addresses.map((email) => [email, '']));
  if (!addresses.length) return reasons;
  const weeklySameDay = Boolean(options.weeklySameDay);
  const [cfg, weeklyRows, deliveries] = await Promise.all([
    loadFrequencyConfig(),
    weeklySameDay
      ? EmailDelivery.find({
        recipient: { $in: addresses },
        source: 'campaign_journey',
        ...prefixRange('weekly:'),
        status: { $in: ['sending', 'sent'] },
        createdAt: { $gte: new Date(now.getTime() - DAY_MS) },
      }).select('recipient').lean()
      : [],
    EmailDelivery.find({
      recipient: { $in: addresses },
      source: { $in: MARKETING_SOURCES },
      status: { $in: ['sending', 'sent'] },
      createdAt: { $gte: new Date(now.getTime() - 7 * DAY_MS) },
    }).select('recipient createdAt').lean(),
  ]);
  const weeklySet = new Set(weeklyRows.map((row) => normal(row.recipient)));
  const daySince = now.getTime() - DAY_MS;
  const daily = new Map();
  const weekly = new Map();
  for (const row of deliveries) {
    const email = normal(row.recipient);
    weekly.set(email, (weekly.get(email) || 0) + 1);
    if (row.createdAt && new Date(row.createdAt).getTime() >= daySince) daily.set(email, (daily.get(email) || 0) + 1);
  }
  for (const email of addresses) {
    if (weeklySameDay && weeklySet.has(email)) {
      reasons.set(email, 'Waiting because this contact already received a weekly email today.');
      continue;
    }
    reasons.set(email, dailyCapNote(daily.get(email) || 0, cfg.daily_cap) || weeklyCapNote(weekly.get(email) || 0, cfg.weekly_cap));
  }
  return reasons;
}

export async function loadSendStatus(emails, now = new Date()) {
  const addresses = [...new Set((emails || []).map(normal).filter(Boolean))];
  const status = new Map();
  if (!addresses.length) return status;
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const daySince = new Date(now.getTime() - DAY_MS);
  const [cfg, enrollments, deliveries] = await Promise.all([
    loadFrequencyConfig(),
    EmailCampaignEnrollment.find({ email: { $in: addresses }, status: { $in: OPEN_ENROLLMENT } }).select('email campaign_key').lean(),
    EmailDelivery.find({
      recipient: { $in: addresses },
      source: { $in: MARKETING_SOURCES },
      status: { $in: ['queued', 'sending', 'sent'] },
      createdAt: { $gte: since },
    }).select('recipient createdAt last_error status').lean(),
  ]);
  const enrolledBy = new Map();
  for (const row of enrollments) {
    const email = normal(row.email);
    if (email && !enrolledBy.has(email)) enrolledBy.set(email, row.campaign_key);
  }
  const counts = new Map();
  const dayCounts = new Map();
  const queuedReason = new Map();
  for (const row of deliveries) {
    const email = normal(row.recipient);
    if (row.status === 'sent' || row.status === 'sending') {
      counts.set(email, (counts.get(email) || 0) + 1);
      if (row.createdAt && new Date(row.createdAt).getTime() >= daySince.getTime()) {
        dayCounts.set(email, (dayCounts.get(email) || 0) + 1);
      }
    }
    if ((row.status === 'queued' || row.status === 'sending') && row.last_error && !queuedReason.has(email)) {
      queuedReason.set(email, String(row.last_error));
    }
  }
  for (const email of addresses) {
    const weeklyCount = counts.get(email) || 0;
    const dailyCount = dayCounts.get(email) || 0;
    const campaignKey = enrolledBy.get(email) || '';
    status.set(email, {
      email,
      open_campaign_key: campaignKey,
      open_campaign_name: roleCampaignName(campaignKey),
      marketing_week_count: weeklyCount,
      marketing_week_cap: cfg.weekly_cap,
      marketing_day_count: dailyCount,
      marketing_day_cap: cfg.daily_cap,
      queued_reason: queuedReason.get(email) || '',
      campaigns: campaignKey ? [roleCampaignName(campaignKey)] : [],
    });
  }
  return status;
}

export function lifecycleSendNote(key, contact, sendStatus) {
  if (!sendStatus) return '';
  if (sendStatus.queued_reason) return sendStatus.queued_reason;
  if (key === 'weekly_marketing' && sendStatus.open_campaign_key) return roleWaitNote(sendStatus.open_campaign_key);
  const capNote = capWaitReason(sendStatus);
  if (capNote && (contact?.status === 'active' || contact?.status === 'not_emailed')) return capNote;
  return '';
}

export function roleSendNote(row, sendStatus) {
  if (row?.status === 'active' && row?.held && row?.stop_reason) return row.stop_reason;
  if (row?.stop_reason) return stopReasonText(row.stop_reason);
  if (row?.status === 'paused') return pauseWaitNote('contact');
  if (row?.status === 'stopped') return 'Campaign emails are stopped for this contact.';
  if (sendStatus?.queued_reason) return sendStatus.queued_reason;
  return capWaitReason(sendStatus);
}

export function renewalSendNote(row, sendStatus) {
  if (row?.hold === 'paused') return 'Renewal emails are paused for this contact.';
  if (row?.hold === 'stopped') return 'Renewal emails are stopped for this contact.';
  if (sendStatus?.queued_reason) return sendStatus.queued_reason;
  return capWaitReason(sendStatus);
}
