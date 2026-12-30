import mongoose from 'mongoose';

const checkoutIntentSchema = new mongoose.Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  plan_key: { type: String, default: '' },
  billing_period: { type: String, default: 'month' },
  audience: { type: String, default: 'professional' },
  status: { type: String, enum: ['open', 'paid', 'closed'], default: 'open' },
  campaign_id: { type: String, default: '' },
  step_id: { type: String, default: '' },
  variant: { type: String, default: '' },
  link: { type: String, default: '' },
  recovery_sent: { type: [String], default: [] },
}, { timestamps: true });

checkoutIntentSchema.index({ user_id: 1, status: 1 });

export default mongoose.model('CheckoutIntent', checkoutIntentSchema);
