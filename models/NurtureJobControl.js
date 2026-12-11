import mongoose from 'mongoose';

const nurtureJobControlSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    enabled: { type: Boolean, default: true },
    last_run_at: { type: Date, default: null },
    last_result: {
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
    },
  },
  { timestamps: true },
);

export default mongoose.model('NurtureJobControl', nurtureJobControlSchema);
