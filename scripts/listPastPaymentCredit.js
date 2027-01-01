/**
 * Dry-run: list past plan payments that could receive campaign credit.
 * Credit is counted only when a real click sits in the 30 days before payment.
 * Prints counts only. Changes nothing.
 *
 *   node scripts/listPastPaymentCredit.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import User from '../models/User.js';
import CampaignEvent from '../models/CampaignEvent.js';

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is required');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const payments = await SubscriptionPayment.find({ amount_cents: { $gt: 0 }, purchase_type: { $ne: 'storefront_template' } })
    .select('user_id campaign_id paid_at')
    .lean();
  const userIds = [...new Set(payments.map((row) => String(row.user_id || '')).filter(Boolean))];
  const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select('email').lean() : [];
  const emailByUser = new Map(users.map((row) => [String(row._id), String(row.email || '').trim().toLowerCase()]));
  const emails = [...new Set([...emailByUser.values()].filter(Boolean))];
  const clicks = emails.length
    ? await CampaignEvent.find({ email: { $in: emails }, kind: 'clicked' }).select('email campaign_id occurred_at createdAt').lean()
    : [];
  let alreadyCredited = 0;
  let clickSupported = 0;
  let noClick = 0;
  for (const payment of payments) {
    if (payment.campaign_id) {
      alreadyCredited += 1;
      continue;
    }
    const email = emailByUser.get(String(payment.user_id || '')) || '';
    const paidAt = payment.paid_at ? new Date(payment.paid_at).getTime() : 0;
    const hit = clicks.some((click) => {
      if (String(click.email || '').toLowerCase() !== email) return false;
      const at = new Date(click.occurred_at || click.createdAt || 0).getTime();
      return paidAt && at <= paidAt && paidAt - at <= WINDOW_MS;
    });
    if (hit) clickSupported += 1;
    else noClick += 1;
  }
  console.log(JSON.stringify({
    plan_payments: payments.length,
    already_credited: alreadyCredited,
    uncredited_with_click: clickSupported,
    uncredited_without_click: noClick,
    changed: 0,
  }));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
