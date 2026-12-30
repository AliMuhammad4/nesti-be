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
  duplicated_from: { type: String, default: '' },
  last_launch_error: { type: String, default: '' },
  schedule: {
    enabled: { type: Boolean, default: false },
    mode: { type: String, enum: ['once', 'weekly'], default: 'once' },
    send_at: { type: Date, default: null },
    weekday: { type: Number, default: 1 },
    hour: { type: Number, default: 10 },
    minute: { type: Number, default: 0 },
    timezone: { type: String, default: 'America/Toronto' },
  },
  schedule_last_run_at: { type: Date, default: null },
  schedule_done: { type: Boolean, default: false },
}, { timestamps: true });

export default mongoose.model('CampaignRelease', campaignReleaseSchema);
