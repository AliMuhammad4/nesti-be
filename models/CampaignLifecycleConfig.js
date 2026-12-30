import mongoose from 'mongoose';

const campaignLifecycleConfigSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  status: { type: String, enum: ['live', 'paused', 'stopped'], default: 'live' },
  disabled_steps: { type: [String], default: [] },
  updated_by: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('CampaignLifecycleConfig', campaignLifecycleConfigSchema);
