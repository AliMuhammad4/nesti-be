import mongoose from 'mongoose';

const campaignLifecycleHoldSchema = new mongoose.Schema({
  campaign_key: { type: String, required: true },
  contact_key: { type: String, required: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  email: { type: String, default: '', lowercase: true },
  hold: { type: String, enum: ['', 'paused', 'stopped'], default: '' },
  hold_at: { type: Date, default: null },
  hold_by: { type: String, default: '' },
}, { timestamps: true });

campaignLifecycleHoldSchema.index({ campaign_key: 1, contact_key: 1 }, { unique: true });
campaignLifecycleHoldSchema.index({ campaign_key: 1, email: 1 });

export default mongoose.model('CampaignLifecycleHold', campaignLifecycleHoldSchema);
