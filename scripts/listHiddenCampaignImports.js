/**
 * Dry-run: count hidden campaign imports that stay off the sales board.
 * Prints counts only. Does not delete or change any records.
 *
 *   node scripts/listHiddenCampaignImports.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import EnterpriseInquiry from '../models/EnterpriseInquiry.js';
import EmailCampaignEnrollment from '../models/EmailCampaignEnrollment.js';
import EmailSuppression from '../models/EmailSuppression.js';

const TEST_EMAIL = /@(example\.com|example\.org)$/i;

async function main() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is required');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  const hidden = await EnterpriseInquiry.find({ source: 'contact' }).select('email phone').lean();
  const testImports = hidden.filter((row) => TEST_EMAIL.test(String(row.email || '')));
  const emails = [...new Set(testImports.map((row) => String(row.email || '').trim().toLowerCase()).filter(Boolean))];
  const [enrollments, suppressions] = await Promise.all([
    emails.length ? EmailCampaignEnrollment.countDocuments({ email: { $in: emails } }) : 0,
    emails.length ? EmailSuppression.countDocuments({ email: { $in: emails } }) : 0,
  ]);
  console.log(JSON.stringify({
    hidden_contact_leads: hidden.length,
    test_imports: testImports.length,
    related_enrollments: enrollments,
    related_blocked_emails: suppressions,
    removed: 0,
  }));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error?.message || error);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
