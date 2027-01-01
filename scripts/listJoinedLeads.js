/**
 * Dry-run: list sales leads whose Joined mark does not match the subscription.
 * Prints counts only. Changes nothing.
 *
 *   node scripts/listJoinedLeads.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import EnterpriseInquiry from '../models/EnterpriseInquiry.js';
import User from '../models/User.js';
import Subscription from '../models/Subscription.js';
import ClientSubscription from '../models/ClientSubscription.js';

const PAID = ['trialing', 'active', 'past_due'];
const DESK = ['landing_chat', 'direct_inquiry', 'campaign'];

function norm(email) {
  return String(email || '').trim().toLowerCase();
}

async function paidEmails() {
  const [pro, client] = await Promise.all([
    Subscription.find({ status: { $in: PAID } }).select('user_id').lean(),
    ClientSubscription.find({ status: { $in: PAID } }).select('user_id').lean(),
  ]);
  const ids = [...new Set([...pro, ...client].map((row) => String(row.user_id || '')).filter(Boolean))];
  if (!ids.length) return new Set();
  const users = await User.find({ _id: { $in: ids } }).select('email').lean();
  return new Set(users.map((row) => norm(row.email)).filter(Boolean));
}

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is required');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const paid = await paidEmails();
  const leads = await EnterpriseInquiry.find({ source: { $in: DESK } }).select('email close_outcome pipeline_stage').lean();
  const paidNotJoined = leads.filter((row) => paid.has(norm(row.email)) && row.close_outcome !== 'won');
  const joinedNotPaid = leads.filter((row) => row.close_outcome === 'won' && !paid.has(norm(row.email)));
  console.log(JSON.stringify({
    desk_leads: leads.length,
    paid_accounts: paid.size,
    paid_but_not_joined: paidNotJoined.length,
    joined_but_not_paid: joinedNotPaid.length,
    changed: 0,
  }));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
