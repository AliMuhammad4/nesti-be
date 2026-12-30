import mongoose from 'mongoose';

const emailCampaignEnrollmentSchema = new mongoose.Schema({
  campaign_key: { type: String, required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  inquiry_id: { type: mongoose.Schema.Types.ObjectId, ref: 'EnterpriseInquiry', default: null },
  role: { type: String, default: '' },
  first_name: { type: String, default: '' },
  region: { type: String, default: '' },
  variant: { type: String, default: 'a' },
  step_index: { type: Number, default: 0 },
  status: { type: String, enum: ['active', 'completed', 'stopped', 'paused'], default: 'active' },
  journey: { type: String, default: 'acquisition' },
  clicked: { type: Boolean, default: false },
  next_send_at: { type: Date, default: null, index: true },
  held: { type: Boolean, default: false },
  stopped_by_admin: { type: Boolean, default: false },
  enrollment_cycle: { type: Number, default: 0 },
  stop_reason: { type: String, default: '' },
}, { timestamps: true });

emailCampaignEnrollmentSchema.index({ campaign_key: 1, email: 1 }, { unique: true });
emailCampaignEnrollmentSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { journey: 'acquisition', status: { $in: ['active', 'paused'] } } },
);
emailCampaignEnrollmentSchema.index({ status: 1, next_send_at: 1 });
emailCampaignEnrollmentSchema.index({ email: 1, status: 1 });
emailCampaignEnrollmentSchema.index({ journey: 1, createdAt: -1 });
emailCampaignEnrollmentSchema.index({ campaign_key: 1, status: 1 });

export default mongoose.model('EmailCampaignEnrollment', emailCampaignEnrollmentSchema);
