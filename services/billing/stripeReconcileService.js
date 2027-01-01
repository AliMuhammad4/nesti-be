import Subscription from '../../models/Subscription.js';
import ClientSubscription from '../../models/ClientSubscription.js';
import SubscriptionPayment from '../../models/SubscriptionPayment.js';
import StripeWebhookEvent from '../../models/StripeWebhookEvent.js';
import logger from '../../utils/logger.js';
import { getStripeClient } from './stripeClient.js';
import { syncStripeSubscription } from './subscriptionService.js';
import { syncClientStripeSubscription } from '../client/clientSubscriptionService.js';
import { recordPaidInvoice } from '../campaign/campaignJourney.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_STATUSES = ['trialing', 'active', 'past_due', 'unpaid', 'incomplete'];
const PAID_STATUSES = ['trialing', 'active', 'past_due'];

function stripeReady() {
  return Boolean(String(process.env.STRIPE_SECRET_KEY || '').trim());
}

async function fillMissedInvoices(stripe, stripeSubscriptionId, since) {
  let filled = 0;
  const invoices = await stripe.invoices.list({ subscription: stripeSubscriptionId, status: 'paid', created: { gte: Math.floor(since.getTime() / 1000) }, limit: 100 });
  for (const invoice of invoices.data || []) {
    if (!(Number(invoice.amount_paid || 0) > 0)) continue;
    const known = await SubscriptionPayment.exists({ stripe_invoice_id: String(invoice.id) });
    if (known) continue;
    await recordPaidInvoice(invoice);
    filled += 1;
  }
  return filled;
}

/**
 * Daily check against Stripe. Fills in payments whose webhook never arrived,
 * corrects subscription status, and expires free trials past their end date.
 * It sends no emails.
 */
export async function reconcileStripeBilling({ now = new Date(), lookbackDays = 45 } = {}) {
  const summary = { checked: 0, status_fixed: 0, payments_filled: 0, trials_expired: 0, errors: 0, skipped: '' };
  const expired = await Subscription.updateMany(
    { status: 'free_trial', trial_end: { $ne: null, $lte: now }, $or: [{ stripe_subscription_id: '' }, { stripe_subscription_id: null }, { stripe_subscription_id: { $exists: false } }] },
    { $set: { status: 'expired' } },
  );
  summary.trials_expired = expired.modifiedCount || 0;
  if (!stripeReady()) {
    summary.skipped = 'stripe_not_configured';
    return summary;
  }
  const stripe = getStripeClient();
  const since = new Date(now.getTime() - lookbackDays * DAY_MS);
  const [proRows, clientRows] = await Promise.all([
    Subscription.find({ stripe_subscription_id: { $nin: ['', null] }, status: { $in: [...LIVE_STATUSES, 'free_trial'] } }).select('stripe_subscription_id status').lean(),
    ClientSubscription.find({ stripe_subscription_id: { $nin: ['', null] }, status: { $in: LIVE_STATUSES } }).select('stripe_subscription_id status').lean(),
  ]);
  const jobs = [
    ...proRows.map((row) => ({ ...row, client: false })),
    ...clientRows.map((row) => ({ ...row, client: true })),
  ];
  for (const row of jobs) {
    summary.checked += 1;
    try {
      const live = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
      if (String(live.status || '') !== String(row.status || '')) {
        if (row.client) await syncClientStripeSubscription(live, {});
        else await syncStripeSubscription(live, {});
        summary.status_fixed += 1;
      }
      summary.payments_filled += await fillMissedInvoices(stripe, row.stripe_subscription_id, since);
    } catch (error) {
      summary.errors += 1;
      logger.warn('Stripe daily check skipped a subscription', { error: error?.message });
    }
  }
  return summary;
}

/** Warning data for Campaign Studio: paid plans with no recorded payment, and silence from Stripe. */
export async function billingHealth({ now = new Date() } = {}) {
  const [pro, client] = await Promise.all([
    Subscription.find({ status: { $in: PAID_STATUSES }, stripe_subscription_id: { $nin: ['', null] } }).select('user_id').lean(),
    ClientSubscription.find({ status: { $in: PAID_STATUSES }, stripe_subscription_id: { $nin: ['', null] } }).select('user_id').lean(),
  ]);
  const userIds = [...new Set([...pro, ...client].map((row) => String(row.user_id || '')).filter(Boolean))];
  const paidUsers = userIds.length
    ? new Set((await SubscriptionPayment.distinct('user_id', { user_id: { $in: userIds }, amount_cents: { $gt: 0 } })).map(String))
    : new Set();
  const withoutPayment = userIds.filter((id) => !paidUsers.has(id)).length;
  const last = await StripeWebhookEvent.findOne({ status: 'completed' }).sort({ updatedAt: -1 }).select('updatedAt event_type').lean();
  const lastAt = last?.updatedAt ? new Date(last.updatedAt) : null;
  const silentDays = lastAt ? Math.floor((now.getTime() - lastAt.getTime()) / DAY_MS) : null;
  return {
    paid_without_payment: withoutPayment,
    last_stripe_event_at: lastAt,
    stripe_silent_days: silentDays,
    stripe_events_stale: userIds.length > 0 && (silentDays === null || silentDays >= 3),
  };
}
