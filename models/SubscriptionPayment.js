import mongoose from 'mongoose';

const subscriptionPaymentSchema = new mongoose.Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
  stripe_invoice_id: { type: String, required: true },
  amount_cents: { type: Number, default: 0 },
  currency: { type: String, default: 'usd' },
  billing_period: { type: String, default: '' },
  plan_key: { type: String, default: '' },
  audience: { type: String, default: '' },
  campaign_id: { type: String, default: '' },
  step_id: { type: String, default: '' },
  variant: { type: String, default: '' },
  paid_at: { type: Date, default: null },
  billing_reason: { type: String, default: '' },
  stripe_customer_id: { type: String, default: '' },
  stripe_subscription_id: { type: String, default: '' },
  link: { type: String, default: '' },
  revenue_kind: { type: String, default: '' },
  attribution_checked_at: { type: Date, default: null },
  refunded_cents: { type: Number, default: 0 },
  refunded_at: { type: Date, default: null },
  disputed_cents: { type: Number, default: 0 },
  dispute_status: { type: String, default: '' },
  stripe_charge_id: { type: String, default: '' },
  original_campaign_id: { type: String, default: '' },
  purchase_type: { type: String, default: '' },
}, { timestamps: true });

subscriptionPaymentSchema.index({ stripe_invoice_id: 1 }, { unique: true });
subscriptionPaymentSchema.index({ campaign_id: 1, paid_at: -1 });
subscriptionPaymentSchema.index({ stripe_customer_id: 1 });

export default mongoose.model('SubscriptionPayment', subscriptionPaymentSchema);
