import 'dotenv/config';
import mongoose from 'mongoose';
import EmailDelivery from '../models/EmailDelivery.js';
import CampaignEvent from '../models/CampaignEvent.js';
import { allCampaigns } from '../services/campaign/campaignCatalog.js';
import { campaignStats, clearCampaignStatsCache } from '../services/campaign/campaignStats.js';
import { adminCampaignAnalytics } from '../controllers/adminCampaign/overviewController.js';

const t = async (label, fn) => { const s = Date.now(); const v = await fn(); console.log(label, Date.now() - s, 'ms'); return v; };
await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
await t('ping', () => db.command({ ping: 1 }));
console.log('deliveries', await EmailDelivery.estimatedDocumentCount(), 'events', await CampaignEvent.estimatedDocumentCount());
console.log('delivery indexes', JSON.stringify((await db.collection(EmailDelivery.collection.name).indexes()).map((i) => i.key)));
console.log('event indexes', JSON.stringify((await db.collection(CampaignEvent.collection.name).indexes()).map((i) => i.key)));
const bySource = await EmailDelivery.aggregate([{ $group: { _id: { source: '$source', status: '$status' }, n: { $sum: 1 } } }, { $sort: { n: -1 } }]);
console.log('delivery by source/status', JSON.stringify(bySource));
const known = await t('allCampaigns', () => allCampaigns());
console.log('campaigns', known.map((c) => c.key + (c.import_batch ? '*' : '')).join(','));
const keys = known.map((c) => c.key);
clearCampaignStatsCache();
const stats = await t('campaignStats cold history', () => campaignStats(keys, { historyLimit: 20, historyPage: 1, historySearch: '', historyEmails: [], historyStatus: 'all', known }));
console.log('stats totals', JSON.stringify({ sent: stats.totals.sent, queued: stats.totals.queued, failed: stats.totals.failed, bounced: stats.totals.bounced, skipped: stats.totals.skipped }), 'history_total', stats.history_total, 'total_sends', stats.total_sends);
const byStatus = {};
for (const r of stats.history) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
console.log('page1 status', JSON.stringify(byStatus));
await t('campaignStats warm history', () => campaignStats(keys, { historyLimit: 20, historyPage: 1, historySearch: '', historyEmails: [], historyStatus: 'all', known }));

function call(query) {
  return new Promise((resolve, reject) => {
    const res = { status() { return res; }, json(body) { resolve(body); return res; } };
    Promise.resolve(adminCampaignAnalytics({ query, params: { key: 'all' } }, res)).catch(reject);
  });
}
clearCampaignStatsCache();
const a = await t('analytics paged cold', () => call({ page: '1', limit: '20' }));
console.log('analytics history_total', a.data.history_total, 'pages', a.data.history_pages, 'total_sends', a.data.total_sends, 'totals.sent', a.data.totals?.sent, 'rows', a.data.history.length, JSON.stringify(a.data.history[0]));
const b = await t('analytics paged warm', () => call({ page: '1', limit: '20' }));
const c = await t('analytics paged page2', () => call({ page: '2', limit: '20' }));
const full = await t('analytics all (no paging)', () => call({}));
console.log('analytics_totals', JSON.stringify(full.data.analytics_totals && { sent: full.data.analytics_totals.sent, queued: full.data.analytics_totals.queued, failed: full.data.analytics_totals.failed }), 'totals.sent', full.data.totals?.sent);
console.log('by_role', JSON.stringify((full.data.analytics_by_role || []).map((r) => [r.role || r.key, r.sent, r.queued, r.failed])));
await mongoose.disconnect();
