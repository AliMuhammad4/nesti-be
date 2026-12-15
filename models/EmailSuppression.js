import mongoose from 'mongoose';

const emailSuppressionSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  reason: { type: String, enum: ['unsubscribe', 'bounce', 'complaint', 'import'], default: 'unsubscribe' },
  source: { type: String, default: '' },
}, { timestamps: true });

emailSuppressionSchema.index({ email: 1 }, { unique: true });

export default mongoose.model('EmailSuppression', emailSuppressionSchema);
