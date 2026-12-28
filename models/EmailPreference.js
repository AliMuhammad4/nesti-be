import mongoose from 'mongoose';

const emailPreferenceSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  weekly: { type: Boolean, default: true },
  promotional: { type: Boolean, default: true },
  behavioral: { type: Boolean, default: true },
  unsubscribed_all: { type: Boolean, default: false },
  updated_source: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('EmailPreference', emailPreferenceSchema);
