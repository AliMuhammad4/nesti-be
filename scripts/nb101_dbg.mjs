import 'dotenv/config';
import mongoose from 'mongoose';
mongoose.set('debug', (coll, method, query, doc, opts) => { console.log('Q', coll, method, JSON.stringify(query).slice(0, 160)); });
import { sentEmailHistory } from '../services/campaign/sentEmailHistory.js';
await mongoose.connect(process.env.MONGO_URI);
for (let i = 0; i < 3; i++) {
  const s = Date.now();
  console.log('--- run', i);
  const r = await sentEmailHistory({ campaign: 'all', page: 1, limit: 20 });
  console.log('RUN', i, Date.now() - s, 'ms', r.history_total);
}
await mongoose.disconnect();
