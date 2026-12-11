import crypto from 'crypto';
import mongoose from 'mongoose';

const OPERATION_ID = /^[A-Za-z0-9_-]{8,80}$/;
const nurtureLanes = new Map();
const liveSendLocks = new Set();
const SEND_LOCK_MS = 30 * 1000;
const SEND_LOCK_RETRY_MS = 250;
const HEARTBEAT_MS = 10 * 1000;
const PROCESS_ID = `${process.pid}-${crypto.randomUUID()}`;
const LOCK_UNAVAILABLE = 'Email could not be sent because the database is unavailable. Try again in a moment.';

export const nurtureSendLockDeps = {
  locks: () => mongoose.connection.collection('job_locks'),
  ready: () => mongoose.connection.readyState === 1,
};

export async function releaseProcessSendLocks() {
  if (!nurtureSendLockDeps.ready()) return;
  const filter = { process_id: PROCESS_ID };
  if (liveSendLocks.size) filter.owner = { $nin: [...liveSendLocks] };
  await nurtureSendLockDeps.locks().deleteMany(filter).catch(() => {});
}

async function inUserSendLock(key, run) {
  if (!key) return run();
  if (!nurtureSendLockDeps.ready()) throw new Error(LOCK_UNAVAILABLE);
  const locks = nurtureSendLockDeps.locks();
  const id = `nurture-send:${key}`;
  const owner = `${PROCESS_ID}:${crypto.randomUUID()}`;
  const giveUpAt = Date.now() + SEND_LOCK_MS;
  liveSendLocks.add(owner);
  let heartbeat;
  try {
    for (;;) {
      const now = new Date();
      try {
        await locks.findOneAndUpdate(
          { _id: id, locked_until: { $lt: now } },
          { $set: { owner, process_id: PROCESS_ID, locked_until: new Date(now.getTime() + SEND_LOCK_MS) } },
          { upsert: true },
        );
        break;
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
      if (Date.now() > giveUpAt) throw new Error('Another email for this account is still being sent. Try again in a moment.');
      await new Promise((resolve) => setTimeout(resolve, SEND_LOCK_RETRY_MS));
    }
    heartbeat = setInterval(() => {
      locks.updateOne(
        { _id: id, owner },
        { $set: { locked_until: new Date(Date.now() + SEND_LOCK_MS) } },
      ).catch(() => {});
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    return await run();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    liveSendLocks.delete(owner);
    await locks.deleteOne({ _id: id, owner }).catch(() => {});
  }
}

export function nurtureOperationId({ operationId = '', confirmResend = false, digest = '' } = {}) {
  const given = String(operationId || '').trim();
  if (OPERATION_ID.test(given)) return given;
  if (confirmResend) return crypto.randomUUID();
  const stable = String(digest || '').trim();
  if (/^[a-f0-9]{16}$/.test(stable)) return `content-${stable}`;
  return crypto.randomUUID();
}

export function nurtureManualIdempotencyKey({ userId, clientId, recipient, operationId }) {
  const owner = String(userId || '').trim();
  const client = String(clientId || '').trim();
  const to = String(recipient || '').trim().toLowerCase();
  const operation = String(operationId || '').trim();
  if (!owner || !client || !to || !OPERATION_ID.test(operation)) {
    throw new Error('A nurture send needs an owner, client, recipient, and operation id.');
  }
  return `nurture-manual:${owner}:${client}:${to}:${operation}`;
}

export async function auditCollapsedNurtureKeys(NurtureLog) {
  if (!NurtureLog?.aggregate) return 0;
  const rows = await NurtureLog.aggregate([
    { $match: { idempotency_key: /^nurture-manual:[^:]+:none:/ } },
    {
      $group: {
        _id: '$idempotency_key',
        profiles: { $addToSet: '$lead_profile_id' },
        recipients: { $addToSet: '$to_email' },
      },
    },
    {
      $project: {
        profileCount: { $size: '$profiles' },
        recipientCount: { $size: '$recipients' },
      },
    },
    { $match: { $or: [{ profileCount: { $gt: 1 } }, { recipientCount: { $gt: 1 } }] } },
    { $limit: 20 },
  ]);
  return rows.length;
}

function pumpNurtureLane(key) {
  const lane = nurtureLanes.get(key);
  if (!lane || lane.running) return;
  const next = lane.manual.shift() || lane.bulk.shift();
  if (!next) {
    nurtureLanes.delete(key);
    return;
  }
  lane.running = Promise.resolve()
    .then(() => inUserSendLock(key, next.run))
    .then(next.resolve, next.reject)
    .finally(() => {
      if (nurtureLanes.get(key) !== lane) return;
      lane.running = null;
      pumpNurtureLane(key);
    });
}

export function inNurtureSendTurn(userId, run, { priority = 'manual' } = {}) {
  const key = String(userId || '');
  const lane = nurtureLanes.get(key) || { running: null, manual: [], bulk: [] };
  nurtureLanes.set(key, lane);
  return new Promise((resolve, reject) => {
    (priority === 'bulk' ? lane.bulk : lane.manual).push({ run, resolve, reject });
    pumpNurtureLane(key);
  });
}

if (typeof mongoose.connection?.on === 'function') {
  mongoose.connection.on('connected', () => { void releaseProcessSendLocks(); });
  mongoose.connection.on('reconnected', () => { void releaseProcessSendLocks(); });
}
export async function upsertQueuedNurtureLog(NurtureLog, key, payload) {
  if (!key) return null;
  await NurtureLog.findOneAndUpdate(
    { idempotency_key: key },
    {
      $setOnInsert: {
        ...payload,
        idempotency_key: key,
        status: 'queued',
        counted_at: null,
        sent_at: null,
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  await NurtureLog.updateOne(
    { idempotency_key: key, status: 'failed' },
    { $set: { status: 'queued', counted_at: null, sent_at: null } },
  );
  return key;
}

export async function finishQueuedNurtureLog(NurtureLog, key, result) {
  if (!key) return;
  if (result?.alreadySent) {
    await NurtureLog.updateOne(
      { idempotency_key: key, status: { $ne: 'sent' } },
      { $set: { status: 'sent', sent_at: new Date() } },
    );
    return;
  }
  if (!result?.success) {
    await NurtureLog.updateOne(
      { idempotency_key: key, status: 'queued' },
      { $set: { status: 'failed' } },
    );
  }
}

export async function sendWithNurtureLog({ NurtureLog, key, payload, queue }) {
  await upsertQueuedNurtureLog(NurtureLog, key, payload);
  const result = await queue();
  await finishQueuedNurtureLog(NurtureLog, key, result);
  return result;
}
