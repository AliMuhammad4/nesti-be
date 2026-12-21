import mongoose from 'mongoose';

const prospectContactSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  first_name: { type: String, default: '' },
  last_name: { type: String, default: '' },
  phone: { type: String, default: '' },
  role: { type: String, default: 'agent' },
  region: { type: String, default: '' },
  consent_basis: { type: String, enum: ['express', 'implied', 'account', ''], default: '' },
  consent_at: { type: Date, default: null },
  source: { type: String, default: 'import' },
  import_batch: { type: String, default: '' },
}, { timestamps: true });

prospectContactSchema.index({ email: 1 }, { unique: true });
prospectContactSchema.index({ role: 1, consent_basis: 1 });
prospectContactSchema.index({ import_batch: 1 });

export default mongoose.model('ProspectContact', prospectContactSchema);
