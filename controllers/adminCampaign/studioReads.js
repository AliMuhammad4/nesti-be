import logger from '../../utils/logger.js';
import { clearCatalogCache } from '../../services/campaign/campaignCatalog.js';
import { clearLifecycleSnapshots } from '../../services/campaign/lifecycleAdmin/lifecycleData.js';
import { clearRenewalSnapshots } from '../../services/campaign/subscriptionRenewal.js';
import { adminCampaignList, adminCampaignOverview } from './overviewController.js';
import { adminLifecycleSummaries } from './lifecycleCampaignController.js';
import { adminGetRenewalSummary } from './renewalController.js';

const FRESH_MS = 15 * 1000;
const KEEP_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 200;
const entries = new Map();

function runHandler(handler, input) {
  return new Promise((resolve, reject) => {
    let status = 200;
    const res = {
      status(code) {
        status = code;
        return res;
      },
      json(body) {
        resolve({ status, body });
        return res;
      },
    };
    Promise.resolve()
      .then(() => handler(input, res))
      .then(() => reject(new Error('The studio read finished without a response.')), reject);
  });
}

function load(key, entry, handler, input) {
  const pending = runHandler(handler, input).then((result) => {
    if (result.status === 200) {
      entry.body = result.body;
      entry.at = Date.now();
    }
    return result;
  }).finally(() => {
    entry.pending = null;
    if (!entry.body && entries.get(key) === entry) entries.delete(key);
  });
  entry.pending = pending;
  return pending;
}

function readKey(path, query) {
  return `${path}?${JSON.stringify(Object.entries(query || {}).sort(([a], [b]) => a.localeCompare(b)))}`;
}

// Answers from the last finished response. After 15 seconds that response is still returned,
// marked `refreshing`, while a new one loads. Only for handlers that read query and params alone.
export function studioRead(handler) {
  return async (req, res) => {
    if (handler === adminCampaignOverview) {
      const { overviewSnapshotKey, readSnapshot } = await import('../../services/admin/adminReadSnapshot.js');
      const snapshotKey = overviewSnapshotKey(req.query || {});
      if (snapshotKey) {
        const served = await readSnapshot(snapshotKey, async () => {
          const captured = await runHandler(handler, { query: { ...req.query }, params: { ...req.params } });
          return captured.status === 200 ? captured.body : null;
        });
        if (served.body) return res.json(served.body);
      }
    }
    const input = { query: { ...req.query }, params: { ...req.params } };
    const key = readKey(req.path, input.query);
    let entry = entries.get(key);
    const age = entry?.body ? Date.now() - entry.at : Infinity;
    if (age < FRESH_MS) return res.json(entry.body);
    if (age < KEEP_MS) {
      if (!entry.pending) {
        load(key, entry, handler, input).catch((error) => {
          logger.warn('Campaign Studio background refresh failed', { path: req.path, message: error?.message });
        });
      }
      return res.json({ ...entry.body, refreshing: true });
    }
    if (!entry?.pending) {
      entry = { body: null, at: 0, pending: null };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
      load(key, entry, handler, input);
    }
    const result = await entry.pending;
    return res.status(result.status).json(result.body);
  };
}

// A load that started before the clear keeps its own detached entry, so it cannot put old data back.
export function clearStudioReads() {
  entries.clear();
  void import('../../services/admin/adminReadSnapshot.js').then((mod) => mod.scheduleSnapshotRefresh()).catch(() => {});
  clearCatalogCache();
  clearLifecycleSnapshots();
  clearRenewalSnapshots();
}

export function clearStudioReadsOnWrite(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path.endsWith('/preview')) return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    clearStudioReads();
    return json(body);
  };
  return next();
}

// Fills the reads every studio visit needs, so the first visit after a restart is not a cold one.
export async function warmStudioReads() {
  const reads = [
    ['/campaigns/overview', adminCampaignOverview],
    ['/campaigns/lifecycle', adminLifecycleSummaries],
    ['/campaigns/renewal/summary', adminGetRenewalSummary],
    ['/campaigns/list', adminCampaignList],
  ];
  for (const [path, handler] of reads) {
    const key = readKey(path, {});
    if (entries.has(key)) continue;
    const entry = { body: null, at: 0, pending: null };
    entries.set(key, entry);
    try {
      await load(key, entry, handler, { query: {}, params: {} });
    } catch (error) {
      logger.warn('Campaign Studio preload failed', { path, message: error?.message });
    }
  }
}
