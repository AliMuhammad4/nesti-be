import 'dotenv/config';
import mongoose from 'mongoose';
import EmailDelivery from '../models/EmailDelivery.js';
import CampaignEvent from '../models/CampaignEvent.js';
import { allCampaigns } from '../services/campaign/campaignCatalog.js';
import { campaignStats, clearCampaignStatsCache } from '../services/campaign/campaignStats.js';
import { campaignDeliveryKeyFilter } from '../services/campaign/deliveryKeyRange.js';
const t = async (label, fn) => { const s = Date.now(); const v = await fn(); console.log(label, Date.now() - s, 'ms'); return v; };
const c0 = Date.now();
await mongoose.connect(process.env.MONGO_URI);
console.log('connect', Date.now() - c0, 'ms');
await t('ping1', () => mongoose.connection.db.command({ ping: 1 }));
await t('ping2', () => mongoose.connection.db.command({ ping: 1 }));
const known = await t('allCampaigns', () => allCampaigns());
const ids = known.map((c) => c.key);
await t('events find', () => CampaignEvent.find({ campaign_id: { $in: ids } }).select('campaign_id step_id variant cycle email kind message_id occurred_at detail link createdAt').batchSize(5000).lean());
await t('deliveries find', () => EmailDelivery.find({ ...campaignDeliveryKeyFilter(ids) }).select('idempotency_key status last_error provider_message_id createdAt updatedAt').batchSize(5000).lean());
clearCampaignStatsCache();
await t('campaignStats cold', () => campaignStats(ids, { historyLimit: 20, historyPage: 1, known }));
const cols = await mongoose.connection.db.listCollections({ name: 'admin_read_snapshots' }).toArray();
if (cols.length) {
  const snaps = await mongoose.connection.db.collection('admin_read_snapshots').find({}).toArray();
  for (const s of snaps) {
    const body = s.body || s.data || s.value;
    const d = body?.data || body;
    console.log('SNAP', s._id, s.key, Object.keys(s).join(','), 'sent', d?.analytics_totals?.sent, d?.totals?.sent, 'updated', s.updatedAt || s.at || s.refreshedAt);
  }
}
await mongoose.disconnect();
