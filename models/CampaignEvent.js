import mongoose from 'mongoose';

const campaignEventSchema = new mongoose.Schema({
  campaign_id: { type: String, default: '', index: true },
  step_id: { type: String, default: '' },
  variant: { type: String, default: 'a' },
  email: { type: String, default: '', lowercase: true },
  kind: {
    type: String,
    enum: ['queued', 'sent', 'failed', 'delivered', 'opened', 'clicked', 'unsubscribed', 'bounced', 'complained', 'stopped', 'restarted'],
    required: true,
  },
  message_id: { type: String, default: '' },
  occurred_at: { type: Date, default: null },
  detail: { type: String, default: '' },
}, { timestamps: true });

campaignEventSchema.index({ campaign_id: 1, kind: 1, createdAt: -1 });
campaignEventSchema.index({ email: 1, createdAt: -1 });

export default mongoose.model('CampaignEvent', campaignEventSchema);
