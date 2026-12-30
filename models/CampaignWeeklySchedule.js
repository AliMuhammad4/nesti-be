import mongoose from 'mongoose';

const weeklySlotSchema = new mongoose.Schema({
  id: { type: String, required: true },
  label: { type: String, default: '' },
  weekday: { type: Number, default: 1, min: 0, max: 6 },
  hour: { type: Number, default: 10, min: 0, max: 23 },
  minute: { type: Number, default: 0, min: 0, max: 59 },
  timezone: { type: String, default: 'America/Toronto' },
  enabled: { type: Boolean, default: true },
}, { _id: false });

const campaignWeeklyScheduleSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: 'weekly' },
  enabled: { type: Boolean, default: true },
  slots: { type: [weeklySlotSchema], default: [] },
  founder: {
    enabled: { type: Boolean, default: true },
    week_of_month: { type: Number, default: 1, min: 1, max: 5 },
    slot: { type: String, default: 'monday' },
  },
  calendar_start: { type: Date, default: null },
  updated_by: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('CampaignWeeklySchedule', campaignWeeklyScheduleSchema);
