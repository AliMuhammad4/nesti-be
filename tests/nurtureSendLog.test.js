import test from 'node:test';
import assert from 'node:assert/strict';
import { sendWithNurtureLog } from '../services/nurture/nurtureSendLog.js';
import { countNurtureSends } from '../services/billing/planQuota.js';
import NurtureLog from '../models/NurtureLog.js';

test('a nurture log is stored before the email is queued', async () => {
  const order = [];
  const log = {
    async findOneAndUpdate(filter) {
      order.push(`upsert:${filter.idempotency_key}`);
      return { status: 'queued' };
    },
    async updateOne(filter, update) {
      order.push(`update:${filter.status?.$ne || filter.status}:${update.$set.status}`);
    },
  };
  const result = await sendWithNurtureLog({
    NurtureLog: log,
    key: 'nurture-manual:one',
    payload: { user_id: 'user-1', to_email: 'a@example.com', subject: 'Hi', body: 'Hello' },
    queue: async () => {
      order.push('queue');
      return { success: true, queued: true, alreadySent: false };
    },
  });
  assert.equal(result.queued, true);
  assert.deepEqual(order, ['upsert:nurture-manual:one', 'update:failed:queued', 'queue']);
});

test('an already sent nurture email updates the existing log', async () => {
  const writes = [];
  const log = {
    async findOneAndUpdate() { return { status: 'queued' }; },
    async updateOne(filter, update) { writes.push({ filter, set: update.$set }); },
  };
  const result = await sendWithNurtureLog({
    NurtureLog: log,
    key: 'nurture-manual:two',
    payload: { user_id: 'user-1', to_email: 'a@example.com', subject: 'Hi', body: 'Hello' },
    queue: async () => ({ success: true, queued: false, alreadySent: true }),
  });
  assert.equal(result.alreadySent, true);
  assert.equal(writes.at(-1).set.status, 'sent');
  assert.ok(writes.at(-1).set.sent_at instanceof Date);
  assert.equal(writes.filter((item) => item.set.status === 'queued').length, 1);
});

test('queued nurture sends count toward the plan', async () => {
  const original = NurtureLog.countDocuments;
  let filter = null;
  NurtureLog.countDocuments = async (query) => {
    filter = query;
    return 3;
  };
  try {
    const used = await countNurtureSends('user-1');
    assert.equal(used, 3);
    assert.equal(filter.user_id, 'user-1');
    assert.deepEqual(filter.$or[0], { status: 'sent' });
    assert.equal(filter.$or[1].status, 'queued');
    assert.ok(filter.$or[1].createdAt.$gte instanceof Date);
    assert.ok(Date.now() - filter.$or[1].createdAt.$gte.getTime() >= 24 * 60 * 60 * 1000 - 1000);
  } finally {
    NurtureLog.countDocuments = original;
  }
});
