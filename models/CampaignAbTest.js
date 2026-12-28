import mongoose from 'mongoose';

const variantSchema = new mongoose.Schema({
  subject: { type: String, default: '' },
  preheader: { type: String, default: '' },
  body: { type: String, default: '' },
  cta: { type: String, default: '' },
  accent: { type: String, default: '' },
  header: { type: String, default: '' },
  send_hour: { type: Number, default: null },
  offer_label: { type: String, default: '' },
  offer_plan: { type: String, default: '' },
  discount_percent: { type: Number, default: 0 },
}, { _id: false });

const campaignAbTestSchema = new mongoose.Schema({
  campaign_key: { type: String, required: true, index: true },
  step_id: { type: String, required: true },
  name: { type: String, default: '' },
  test_type: {
    type: String,
    enum: ['subject', 'cta', 'design', 'send_time', 'offer'],
    default: 'subject',
  },
  enabled: { type: Boolean, default: true },
  split_percent: { type: Number, default: 50, min: 10, max: 90 },
  variant_a: { type: variantSchema, default: () => ({}) },
  variant_b: { type: variantSchema, default: () => ({}) },
  winner: { type: String, enum: ['', 'a', 'b'], default: '' },
  winner_metric: { type: String, default: 'paid_conversions' },
  updated_by: { type: String, default: '' },
}, { timestamps: true });

campaignAbTestSchema.index({ campaign_key: 1, step_id: 1, test_type: 1 }, { unique: true });

export default mongoose.model('CampaignAbTest', campaignAbTestSchema);
