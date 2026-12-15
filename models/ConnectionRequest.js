import mongoose from 'mongoose';

const connectionRequestSchema = new mongoose.Schema({
  from_user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  to_user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  kind: { type: String, enum: ['peer', 'client_opportunity'], default: 'peer' },
}, { timestamps: true });

connectionRequestSchema.index({ from_user_id: 1, kind: 1, createdAt: -1 });

export default mongoose.model('ConnectionRequest', connectionRequestSchema);
