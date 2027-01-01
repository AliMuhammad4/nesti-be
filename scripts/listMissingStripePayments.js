/**
 * Dry-run: list paid plans with no recorded payment, and paid Stripe invoices
 * that never reached SubscriptionPayment. Prints counts only. Changes nothing.
 *
 *   node scripts/listMissingStripePayments.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import Subscription from '../models/Subscription.js';
import ClientSubscription from '../models/ClientSubscription.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import { getStripeClient } from '../services/billing/stripeClient.js';

const PAID = ['trialing', 'active', 'past_due'];

async function missingFor(rows) {
  const userIds = [...new Set(rows.map((row) => String(row.user_id || '')).filter(Boolean))];
  const paidUsers = userIds.length
    ? new Set((await SubscriptionPayment.distinct('user_id', { user_id: { $in: userIds }, amount_cents: { $gt: 0 }, purchase_type: { $ne: 'storefront_template' } })).map(String))
    : new Set();
  return rows.filter((row) => !paidUsers.has(String(row.user_id || '')));
}

async function stripeInvoiceGaps(stripe, rows) {
  let invoices = 0;
  let missing = 0;
  for (const row of rows) {
    const id = String(row.stripe_subscription_id || '').trim();
    if (!id) continue;
    try {
      const listed = await stripe.invoices.list({ subscription: id, status: 'paid', limit: 100 });
      for (const invoice of listed.data || []) {
        if (!(Number(invoice.amount_paid || 0) > 0)) continue;
        invoices += 1;
        const known = await SubscriptionPayment.exists({ stripe_invoice_id: String(invoice.id) });
        if (!known) missing += 1;
      }
    } catch {
      // A subscription Stripe cannot read is counted with the local gap, not applied.
    }
  }
  return { invoices, missing };
}

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is required');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const [pro, client] = await Promise.all([
    Subscription.find({ status: { $in: PAID }, stripe_subscription_id: { $nin: ['', null] } }).select('user_id stripe_subscription_id status').lean(),
    ClientSubscription.find({ status: { $in: PAID }, stripe_subscription_id: { $nin: ['', null] } }).select('user_id stripe_subscription_id status').lean(),
  ]);
  const missingPro = await missingFor(pro);
  const missingClient = await missingFor(client);
  let stripe = { checked: false, invoices: 0, missing: 0 };
  if (String(process.env.STRIPE_SECRET_KEY || '').trim()) {
    const seen = new Set();
    const unique = [...pro, ...client].filter((row) => {
      const id = String(row.stripe_subscription_id || '');
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const gaps = await stripeInvoiceGaps(getStripeClient(), unique);
    stripe = { checked: true, invoices: gaps.invoices, missing: gaps.missing };
  }
  const payments = await SubscriptionPayment.find({ amount_cents: { $gt: 0 }, purchase_type: { $ne: 'storefront_template' } }).select('campaign_id paid_at user_id').lean();
  console.log(JSON.stringify({
    paid_pro_with_stripe: pro.length,
    paid_client_with_stripe: client.length,
    paid_pro_without_payment: missingPro.length,
    paid_client_without_payment: missingClient.length,
    recorded_plan_payments: payments.length,
    recorded_payments_without_campaign: payments.filter((row) => !row.campaign_id).length,
    stripe_paid_invoices_checked: stripe.invoices,
    stripe_paid_invoices_missing_locally: stripe.missing,
    stripe_checked: stripe.checked,
    changed: 0,
  }));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
