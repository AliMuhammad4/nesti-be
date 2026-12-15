import mongoose from 'mongoose';

const campaignPromotionSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  annual_percent_off: { type: Number, default: 20, min: 0, max: 80 },
  eligible: { type: String, enum: ['all', 'professional', 'client'], default: 'all' },
  starts_at: { type: Date, default: null },
  ends_at: { type: Date, default: null },
  active: { type: Boolean, default: true },
}, { timestamps: true });

export default mongoose.model('CampaignPromotion', campaignPromotionSchema);
