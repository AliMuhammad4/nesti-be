/**
 * Dry-run: count past campaign clickers who still have no sales lead.
 * Prints counts only. Does not create or change any records.
 *
 *   node scripts/listPastCampaignClickers.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import EmailCampaignEnrollment from '../models/EmailCampaignEnrollment.js';
import CampaignEvent from '../models/CampaignEvent.js';
import EnterpriseInquiry from '../models/EnterpriseInquiry.js';

const DESK = ['landing_chat', 'direct_inquiry', 'campaign'];
const ROLE = ['realtors', 'mortgage_brokers', 'lawyers', 'clients'];

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is required');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const clicked = await CampaignEvent.distinct('email', { kind: 'clicked' });
  const enrolledClicked = await EmailCampaignEnrollment.distinct('email', { clicked: true, campaign_key: { $in: ROLE } });
  const emails = [...new Set([...clicked, ...enrolledClicked].map((email) => String(email || '').trim().toLowerCase()).filter(Boolean))];
  const leads = emails.length
    ? await EnterpriseInquiry.find({ email: { $in: emails }, source: { $in: DESK } }).select('email').lean()
    : [];
  const haveLead = new Set(leads.map((row) => String(row.email || '').trim().toLowerCase()));
  const missing = emails.filter((email) => !haveLead.has(email));
  console.log(JSON.stringify({
    clickers: emails.length,
    already_have_lead: haveLead.size,
    missing_lead: missing.length,
    created: 0,
  }));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
