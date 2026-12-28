import mongoose from 'mongoose';

const campaignRenewalConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'subscription_renewal', unique: true },
  enabled: { type: Boolean, default: true },
  status: { type: String, enum: ['live', 'paused', 'stopped'], default: 'live' },
  reminder_days: { type: [Number], default: [7, 1] },
  reminder_7d_enabled: { type: Boolean, default: true },
  reminder_1d_enabled: { type: Boolean, default: true },
  past_due_enabled: { type: Boolean, default: true },
  cancellation_feedback_enabled: { type: Boolean, default: true },
  winback_enabled: { type: Boolean, default: true },
  winback_days: { type: Number, default: 14, min: 3, max: 60 },
  pro_upgrades_enabled: { type: Boolean, default: true },
  client_upgrades_enabled: { type: Boolean, default: true },
  trial_winback_enabled: { type: Boolean, default: true },
  trial_winback_days: { type: Number, default: 3, min: 1, max: 30 },
  trial_cutoff: { type: Date, default: null },
  trigger_cutoff: { type: Date, default: null },
  last_run_at: { type: Date, default: null },
  updated_by: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('CampaignRenewalConfig', campaignRenewalConfigSchema);
