import mongoose from 'mongoose';

const campaignReleaseSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  status: { type: String, enum: ['draft', 'live'], default: 'draft' },
  checks: { type: [String], default: [] },
  launched_at: { type: Date, default: null },
  paused: { type: Boolean, default: false },
  ended: { type: Boolean, default: false },
  name: { type: String, default: '' },
  role: { type: String, default: '' },
  import_batch: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('CampaignRelease', campaignReleaseSchema);
