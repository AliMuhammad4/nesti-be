/**
 * Dry-run: list subscriptions and trials whose saved status is out of date.
 * Prints counts only. Changes nothing.
 *
 *   node scripts/listOutdatedSubscriptions.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import Subscription from '../models/Subscription.js';
import ClientSubscription from '../models/ClientSubscription.js';
import User from '../models/User.js';

const PAID = ['trialing', 'active', 'past_due'];

async function missingUsers(rows) {
  const ids = [...new Set(rows.map((row) => String(row.user_id || '')).filter(Boolean))];
  if (!ids.length) return 0;
  const found = new Set((await User.find({ _id: { $in: ids } }).select('_id').lean()).map((row) => String(row._id)));
  return ids.filter((id) => !found.has(id)).length;
}

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is required');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const now = new Date();
  const [pro, client] = await Promise.all([
    Subscription.find({}).select('user_id status stripe_subscription_id current_period_end trial_end cancel_at_period_end').lean(),
    ClientSubscription.find({}).select('user_id status stripe_subscription_id current_period_end cancel_at_period_end').lean(),
  ]);
  const paidPro = pro.filter((row) => PAID.includes(row.status));
  const paidClient = client.filter((row) => PAID.includes(row.status));
  console.log(JSON.stringify({
    professional_subscriptions: pro.length,
    client_subscriptions: client.length,
    paid_pro_past_renewal: paidPro.filter((row) => row.current_period_end && new Date(row.current_period_end) < now).length,
    paid_client_past_renewal: paidClient.filter((row) => row.current_period_end && new Date(row.current_period_end) < now).length,
    free_trials_past_end: pro.filter((row) => row.status === 'free_trial' && row.trial_end && new Date(row.trial_end) < now).length,
    paid_pro_missing_account: await missingUsers(paidPro),
    paid_client_missing_account: await missingUsers(paidClient),
    any_pro_missing_account: await missingUsers(pro),
    any_client_missing_account: await missingUsers(client),
    changed: 0,
  }));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
