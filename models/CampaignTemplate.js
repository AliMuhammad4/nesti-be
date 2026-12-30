import mongoose from 'mongoose';

const campaignTemplateSchema = new mongoose.Schema({
  campaign_key: { type: String, required: true, index: true },
  step_id: { type: String, required: true },
  variant: { type: String, default: '' },
  revision: { type: Number, default: 1 },
  status: { type: String, enum: ['draft', 'published'], default: 'draft' },
  subject: { type: String, default: '' },
  preheader: { type: String, default: '' },
  body: { type: String, default: '' },
  cta: { type: String, default: '' },
  cta_path: { type: String, default: '' },
  schedule_days: { type: Number, default: null },
  schedule_note: { type: String, default: '' },
  style: {
    heading_font: { type: String, default: 'sans' },
    heading_size: { type: Number, default: 32 },
    body_size: { type: Number, default: 15 },
    accent: { type: String, default: 'forest' },
    header: { type: String, default: 'band' },
    image_url: { type: String, default: '' },
  },
}, { timestamps: true });

campaignTemplateSchema.index({ campaign_key: 1, step_id: 1, variant: 1, status: 1, revision: -1 });

export default mongoose.model('CampaignTemplate', campaignTemplateSchema);
