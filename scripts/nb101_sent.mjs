import 'dotenv/config';
import mongoose from 'mongoose';
import { sentEmailHistory } from '../services/campaign/sentEmailHistory.js';
import { lifecycleChartStats } from '../services/campaign/lifecycleAdmin/lifecycleData.js';
import { LIFECYCLE_GROUP_KEYS } from '../services/campaign/lifecycleTemplates.js';
await mongoose.connect(process.env.MONGO_URI);
let s = Date.now();
const all = await sentEmailHistory({ campaign: 'all', page: 1, limit: 20 });
console.log('all cold', Date.now() - s, 'ms', JSON.stringify({ total: all.history_total, pages: all.history_pages, sent: all.sent_total, counts: all.status_counts }));
s = Date.now();
await sentEmailHistory({ campaign: 'all', page: 2, limit: 20 });
console.log('all warm', Date.now() - s, 'ms');
s = Date.now();
const sent = await sentEmailHistory({ campaign: 'all', page: 1, limit: 20, status: 'sent' });
console.log('sent filter', Date.now() - s, 'ms', sent.history_total);
for (const key of ['realtors', 'clients', ...LIFECYCLE_GROUP_KEYS, 'subscription_renewal']) {
  s = Date.now();
  const r = await sentEmailHistory({ campaign: key, page: 1, limit: 20 });
  console.log(key, Date.now() - s, 'ms', JSON.stringify({ total: r.history_total, sent: r.sent_total, counts: r.status_counts }));
}
for (const key of LIFECYCLE_GROUP_KEYS) {
  const c = await lifecycleChartStats(key, { allTime: true });
  console.log('chart', key, JSON.stringify({ sent: c.totals.sent, queued: c.totals.queued, failed: c.totals.failed }));
}
const sr = await sentEmailHistory({ campaign: 'all', page: 1, limit: 5, search: 'muhammad' });
console.log('search muhammad', sr.history_total, JSON.stringify(sr.history.map((r) => [r.email, r.name])));
console.log(JSON.stringify(all.history.slice(0, 5).map((r) => [r.campaign_id, r.email, r.name, r.step_id, r.step_label, r.day, r.status, r.sent_at])));
const unknown = await sentEmailHistory({ campaign: 'nope' });
console.log('unknown', unknown);
await mongoose.disconnect();
