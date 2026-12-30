import mongoose from 'mongoose';

const emailDeliverySchema = new mongoose.Schema({
  idempotency_key: { type: String, required: true },
  recipient: { type: String, required: true },
  subject: { type: String, required: true },
  text_body: { type: String, required: true },
  html_body: { type: String, default: '' },
  source: { type: String, default: '' },
  status: {
    type: String,
    enum: ['queued', 'sending', 'sent', 'failed', 'uncertain'],
    default: 'sending',
    index: true,
  },
  attempt_count: { type: Number, default: 1 },
  provider_message_id: { type: String, default: '' },
  last_error: { type: String, default: '' },
  reply_to: { type: String, default: '' },
  inquiry_id: { type: String, default: '' },
  call_id: { type: String, default: '' },
  next_attempt_at: { type: Date, default: null },
  lease_until: { type: Date, default: null },
  claim_token: { type: String, default: '' },
  settled_at: { type: Date, default: null },
}, { timestamps: true });

emailDeliverySchema.index({ idempotency_key: 1 }, { unique: true });
emailDeliverySchema.index({ source: 1, status: 1, updatedAt: -1 });
emailDeliverySchema.index({ source: 1, createdAt: -1 });
emailDeliverySchema.index({ status: 1, next_attempt_at: 1 });
emailDeliverySchema.index({ status: 1, lease_until: 1 });
emailDeliverySchema.index({ status: 1, createdAt: 1 });
emailDeliverySchema.index({ claim_token: 1 });
emailDeliverySchema.index({ recipient: 1, createdAt: -1 });
emailDeliverySchema.index({ settled_at: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export default mongoose.model('EmailDelivery', emailDeliverySchema);
