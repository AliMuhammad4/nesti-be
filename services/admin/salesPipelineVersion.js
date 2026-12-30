import mongoose from 'mongoose';

const VERSION_ID = 'sales_pipeline';

function collection() {
  if (mongoose.connection.readyState !== 1) return null;
  return mongoose.connection.collection('pipeline_versions');
}

export async function bumpSalesPipelineVersion() {
  const col = collection();
  if (!col) return 0;
  const result = await col.findOneAndUpdate(
    { _id: VERSION_ID },
    { $inc: { version: 1 }, $set: { updated_at: new Date() } },
    { upsert: true, returnDocument: 'after' },
  );
  return Number(result?.version || result?.value?.version || 0);
}

export async function readSalesPipelineVersion() {
  const col = collection();
  if (!col) return 0;
  const row = await col.findOne({ _id: VERSION_ID });
  return Number(row?.version || 0);
}

export async function setCallListPaused(reason = '') {
  const col = collection();
  if (!col) return '';
  await col.updateOne(
    { _id: 'call_list' },
    { $set: { paused: Boolean(reason), reason: String(reason || ''), updated_at: new Date() } },
    { upsert: true },
  );
  return String(reason || '');
}

export async function readCallListPaused() {
  const col = collection();
  if (!col) return '';
  const row = await col.findOne({ _id: 'call_list' });
  return row?.paused ? String(row.reason || 'Call list is paused.') : '';
}
