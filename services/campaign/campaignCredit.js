import CampaignEvent from '../../models/CampaignEvent.js';
import User from '../../models/User.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import { readCampaignToken } from './campaignCore.js';

export const CREDIT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const RENEWAL_CAMPAIGN = 'subscription_renewal';
const NOT_CREDITABLE = ['', 'inactive', 'checkout_recovery'];

function text(value) {
  return String(value || '').trim();
}

function normEmail(value) {
  return text(value).toLowerCase();
}

function clickTime(row) {
  return new Date(row.occurred_at || row.createdAt || 0);
}

/** The last campaign email this address clicked in the 30 days up to `before`. */
export async function lastClickCredit({ email, before = new Date(), campaignIds = null } = {}) {
  const address = normEmail(email);
  if (!address || CampaignEvent.db?.readyState !== 1) return null;
  const end = new Date(before);
  if (Number.isNaN(end.getTime())) return null;
  const since = new Date(end.getTime() - CREDIT_WINDOW_MS);
  const filter = {
    email: address,
    kind: 'clicked',
    campaign_id: campaignIds ? { $in: campaignIds } : { $nin: NOT_CREDITABLE },
    createdAt: { $gte: since, $lte: end },
  };
  const rows = await CampaignEvent.find(filter).select('campaign_id step_id variant link occurred_at createdAt').sort({ createdAt: -1 }).limit(20).lean();
  return lastClickFromRows(rows, end);
}

/** The last click in `rows` that falls inside the 30 days up to `before`. */
export function lastClickFromRows(rows, before = new Date()) {
  const end = new Date(before);
  if (Number.isNaN(end.getTime())) return null;
  const since = new Date(end.getTime() - CREDIT_WINDOW_MS);
  const ordered = [...(rows || [])].sort((a, b) => clickTime(b) - clickTime(a));
  const hit = ordered.find((row) => clickTime(row) >= since && clickTime(row) <= end);
  if (!hit) return null;
  return {
    campaign_id: text(hit.campaign_id),
    step_id: text(hit.step_id),
    variant: text(hit.variant) || 'a',
    link: text(hit.link),
    clicked_at: clickTime(hit),
  };
}

async function emailForUser(userId) {
  if (!userId) return '';
  const user = await User.findById(userId).select('email').lean();
  return normEmail(user?.email);
}

/**
 * Signup credit: the token must be signed, and the address must have clicked a
 * campaign email in the 30 days before signing up. The last click wins.
 */
export async function signupCredit({ email, token, at = new Date() } = {}) {
  const data = token ? readCampaignToken(text(token)) : null;
  if (!data?.campaign_id) return null;
  const click = await lastClickCredit({ email, before: at });
  if (!click) return null;
  const sameCampaign = click.campaign_id === String(data.campaign_id);
  return {
    campaign_id: click.campaign_id,
    step_id: sameCampaign ? text(data.step_id) || click.step_id : click.step_id,
    variant: sameCampaign ? text(data.variant) || click.variant : click.variant,
    link: ['paid', 'free'].includes(click.link) ? click.link : (['paid', 'free'].includes(data.link) ? data.link : ''),
    clicked_at: click.clicked_at,
  };
}

/** The campaign that won this customer's first payment, if any. */
export async function winningCampaign(userId, before = new Date()) {
  if (!userId) return null;
  const first = await SubscriptionPayment.findOne({ user_id: userId, amount_cents: { $gt: 0 }, paid_at: { $lt: before }, purchase_type: { $ne: 'storefront_template' } })
    .sort({ paid_at: 1 })
    .select('campaign_id original_campaign_id step_id variant link')
    .lean();
  if (!first) return null;
  const campaignId = text(first.original_campaign_id) || (first.campaign_id !== RENEWAL_CAMPAIGN ? text(first.campaign_id) : '');
  return campaignId ? { campaign_id: campaignId, step_id: text(first.step_id), variant: text(first.variant) || 'a', link: text(first.link) } : { campaign_id: '', step_id: '', variant: '', link: '' };
}

/**
 * Payment credit.
 * - Renewal campaign: only when its email was clicked in the 30 days before payment.
 * - First payment: the last campaign clicked in the 30 days before payment, else the signup campaign
 *   when that click was within 30 days before signup and the signup itself is within 30 days.
 * - Later payments: the campaign that won the first payment.
 */
export async function paymentCredit({ userId, email = '', paidAt = new Date(), firstPayment = false } = {}) {
  const address = normEmail(email) || await emailForUser(userId);
  const renewalClick = address ? await lastClickCredit({ email: address, before: paidAt, campaignIds: [RENEWAL_CAMPAIGN] }) : null;
  if (!firstPayment) {
    return laterPaymentCredit({ renewalClick, won: await winningCampaign(userId, paidAt) });
  }
  const click = address ? await lastClickCredit({ email: address, before: paidAt }) : null;
  if (click) return firstPaymentCredit({ click, paidAt });
  if (!userId) return null;
  const user = await User.findById(userId).select('acquisition createdAt').lean();
  return firstPaymentCredit({ acquisition: user?.acquisition, paidAt });
}

/** Later payments keep the campaign that won the first payment, unless a renewal email was clicked. */
export function laterPaymentCredit({ renewalClick = null, won = null } = {}) {
  if (renewalClick) return { ...renewalClick, original_campaign_id: won?.campaign_id || '' };
  if (won?.campaign_id) return { ...won, original_campaign_id: won.campaign_id };
  return null;
}

/** First payment: last click in 30 days, else signup credit if that signup is still inside 30 days. */
export function firstPaymentCredit({ click = null, acquisition = null, paidAt = new Date() } = {}) {
  if (click) return { ...click, original_campaign_id: click.campaign_id === RENEWAL_CAMPAIGN ? '' : click.campaign_id };
  if (!acquisition?.campaign_id || !acquisition.first_touch_at) return null;
  const signedUp = new Date(acquisition.first_touch_at).getTime();
  if (new Date(paidAt).getTime() - signedUp > CREDIT_WINDOW_MS) return null;
  return {
    campaign_id: acquisition.campaign_id,
    step_id: acquisition.step_id || '',
    variant: acquisition.variant || 'a',
    link: acquisition.link || '',
    original_campaign_id: acquisition.campaign_id,
  };
}
