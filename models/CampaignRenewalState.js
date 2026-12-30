import mongoose from 'mongoose';

const campaignRenewalStateSchema = new mongoose.Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  email: { type: String, default: '', lowercase: true, index: true },
  audience: { type: String, enum: ['professional', 'client', ''], default: '' },
  last_status: { type: String, default: '' },
  last_tier: { type: String, default: '' },
  last_cancel_at_period_end: { type: Boolean, default: false },
  current_stage: { type: String, default: '' },
  transitioned_at: { type: Date, default: null },
  last_upgraded_at: { type: Date, default: null },
  last_canceled_at: { type: Date, default: null },
  subscription_id: { type: String, default: '' },
  paid_period_end: { type: Date, default: null },
  last_paid_plan: { type: String, default: '' },
  last_billing_period: { type: String, default: '' },
  last_step: { type: String, default: '' },
  exited_at: { type: Date, default: null },
  hold: { type: String, enum: ['', 'paused', 'stopped'], default: '' },
  hold_at: { type: Date, default: null },
  hold_by: { type: String, default: '' },
  phase_override: { type: String, enum: ['', 'phase1', 'phase2', 'phase3'], default: '' },
  phase_override_at: { type: Date, default: null },
  phase_override_by: { type: String, default: '' },
  phase_override_from: { type: String, default: '' },
}, { timestamps: true });

campaignRenewalStateSchema.index({ audience: 1, last_status: 1 });

export default mongoose.model('CampaignRenewalState', campaignRenewalStateSchema);
