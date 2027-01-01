import mongoose from 'mongoose';
import crypto from 'crypto';
import logger from '../../utils/logger.js';

const COLLECTION = 'admin_read_snapshots';
const REFRESH_MS = 90 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const LOCK_ID = 'refresh_lock';
const OWNER = crypto.randomUUID();
const memory = new Map();
const refreshing = new Map();
let loaded = null;
let timer = null;

function collection() {
  if (process.env.NODE_TEST_CONTEXT || mongoose.connection.readyState !== 1) return null;
  return mongoose.connection.collection(COLLECTION);
}

function text(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function overviewSnapshotKey(query = {}) {
  const keys = Object.keys(query).filter((key) => text(query[key]) !== '');
  if (!keys.length) return 'overview';
  if (keys.length === 1 && keys[0] === 'part' && ['summary', 'charts'].includes(text(query.part))) return 'overview:' + text(query.part);
  return '';
}

export function pipelineSnapshotKey(query = {}) {
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 10);
  if (page !== 1) return '';
  if (text(query.q) || text(query.stage) || text(query.active)) return '';
  const status = text(query.status);
  const role = text(query.role);
  const source = text(query.source);
  if (limit === 10 && !status && (!role || role === 'all') && (!source || source === 'all')) return 'pipeline:list';
  if (limit === 200 && status === 'open' && (!role || role === 'all') && (!source || source === 'all')) return 'pipeline:board';
  return '';
}

async function loadAll() {
  const col = collection();
  if (!col) return;
  const rows = await col.find({ _id: { $ne: LOCK_ID } }).toArray();
  for (const row of rows) {
    if (row?.body) memory.set(String(row._id), { body: row.body, at: new Date(row.updated_at || 0).getTime() });
  }
}

function ensureLoaded() {
  if (!loaded) loaded = loadAll().catch(() => { loaded = null; });
  return loaded;
}

function stamp(entry) {
  const body = entry.body;
  if (!body || typeof body !== 'object') return body;
  return { ...body, snapshot_updated_at: new Date(entry.at).toISOString() };
}

async function saveSnapshot(key, body) {
  const at = Date.now();
  memory.set(key, { body, at });
  const col = collection();
  if (!col) return;
  await col.updateOne({ _id: key }, { $set: { body, updated_at: new Date(at) } }, { upsert: true });
}

async function computeSnapshot(key) {
  if (key.startsWith('overview')) {
    const part = key.includes(':') ? key.split(':')[1] : '';
    const { adminCampaignOverview } = await import('../../controllers/adminCampaign/overviewController.js');
    return new Promise((resolve, reject) => {
      let status = 200;
      const res = {
        status(code) { status = code; return res; },
        json(body) { resolve(status === 200 ? body : null); return res; },
      };
      Promise.resolve().then(() => adminCampaignOverview({ query: part ? { part } : {}, params: {} }, res)).catch(reject);
    });
  }
  const { computeAdminSalesPipelineList } = await import('./adminSalesPipelineService.js');
  const query = key === 'pipeline:board'
    ? { page: 1, limit: 200, status: 'open', role: 'all', source: 'all' }
    : { page: 1, limit: 10 };
  const result = await computeAdminSalesPipelineList(query);
  return result?.status === 200 ? result.body : null;
}

export function refreshSnapshot(key) {
  if (refreshing.has(key)) return refreshing.get(key);
  const work = computeSnapshot(key)
    .then(async (body) => {
      if (body) await saveSnapshot(key, body);
      return body;
    })
    .catch((error) => {
      logger.warn('Admin read snapshot refresh failed', { key, message: error?.message });
      return null;
    })
    .finally(() => refreshing.delete(key));
  refreshing.set(key, work);
  return work;
}

const SNAPSHOT_KEYS = ['overview', 'overview:summary', 'overview:charts', 'pipeline:list', 'pipeline:board'];

async function acquireLock() {
  const col = collection();
  if (!col) return false;
  const now = new Date();
  try {
    const result = await col.findOneAndUpdate(
      { _id: LOCK_ID, $or: [{ expires_at: { $lte: now } }, { owner: OWNER }] },
      { $set: { owner: OWNER, expires_at: new Date(now.getTime() + LOCK_MS) } },
      { upsert: true, returnDocument: 'after' },
    );
    const doc = result?.value || result;
    return !doc || doc.owner === OWNER;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

async function releaseLock() {
  const col = collection();
  if (!col) return;
  await col.updateOne({ _id: LOCK_ID, owner: OWNER }, { $set: { expires_at: new Date(0) } });
}

export async function refreshAllSnapshots() {
  if (!(await acquireLock().catch(() => false))) return false;
  try {
    for (const key of SNAPSHOT_KEYS) await refreshSnapshot(key);
  } finally {
    await releaseLock().catch(() => {});
  }
  return true;
}

let scheduled = null;
export function scheduleSnapshotRefresh() {
  if (scheduled || process.env.NODE_TEST_CONTEXT) return;
  scheduled = setTimeout(() => {
    scheduled = null;
    void refreshAllSnapshots();
  }, 2000);
  scheduled.unref?.();
}

export async function startSnapshotRefresh() {
  if (process.env.NODE_TEST_CONTEXT) return;
  await ensureLoaded();
  void refreshAllSnapshots();
  if (!timer) {
    timer = setInterval(() => { void refreshAllSnapshots(); }, REFRESH_MS);
    timer.unref?.();
  }
}

export async function readSnapshot(key, compute) {
  if (!key || process.env.NODE_TEST_CONTEXT) return { snapshot: false, body: await compute() };
  await ensureLoaded();
  const entry = memory.get(key);
  const outdated = key.startsWith('pipeline:') && Array.isArray(entry?.body?.items) && entry.body.items.some((item) => item && !Object.prototype.hasOwnProperty.call(item, 'profile_image'));
  if (entry?.body && !outdated) {
    if (Date.now() - entry.at >= REFRESH_MS) void refreshSnapshot(key);
    return { snapshot: true, body: stamp(entry) };
  }
  const body = await compute();
  if (body && (body.success !== false)) void saveSnapshot(key, body).catch(() => {});
  return { snapshot: false, body };
}
