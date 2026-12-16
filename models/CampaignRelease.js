import mongoose from 'mongoose';

const campaignReleaseSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  status: { type: String, enum: ['draft', 'live'], default: 'draft' },
  checks: { type: [String], default: [] },
  launched_at: { type: Date, default: null },
  paused: { type: Boolean, default: false },
  ended: { type: Boolean, default: false },
}, { timestamps: true });

export default mongoose.model('CampaignRelease', campaignReleaseSchema);
