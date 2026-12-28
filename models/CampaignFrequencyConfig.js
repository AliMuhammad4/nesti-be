import mongoose from 'mongoose';

const campaignFrequencyConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'default', unique: true },
  daily_cap: { type: Number, default: 2, min: 1, max: 20 },
  weekly_cap: { type: Number, default: 3, min: 1, max: 50 },
  overlap_exclusion_enabled: { type: Boolean, default: true },
  onboarding_exclusion_days: { type: Number, default: 35, min: 0, max: 90 },
  trial_exclusion_days: { type: Number, default: 3, min: 0, max: 60 },
  updated_by: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('CampaignFrequencyConfig', campaignFrequencyConfigSchema);
