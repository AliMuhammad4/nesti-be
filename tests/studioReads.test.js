import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { clearStudioReads, clearStudioReadsOnWrite, studioRead } from '../controllers/adminCampaign/studioReads.js';

function call(read, { path = '/campaigns/overview', query = {}, params = {} } = {}) {
  return new Promise((resolve, reject) => {
    let status = 200;
    const res = {
      status(code) { status = code; return res; },
      json(body) { resolve({ status, body }); return res; },
    };
    read({ path, query, params }, res).catch(reject);
  });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('studio reads share one load, then serve the last response while refreshing', async (t) => {
  clearStudioReads();
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  let runs = 0;
  const read = studioRead(async (_req, res) => {
    runs += 1;
    const value = runs;
    await settle();
    return res.json({ success: true, data: value });
  });
  const [first, second] = await Promise.all([call(read), call(read)]);
  assert.equal(runs, 1);
  assert.deepEqual(first.body, { success: true, data: 1 });
  assert.deepEqual(second.body, first.body);

  mock.timers.tick(16_000);
  const stale = await call(read);
  assert.deepEqual(stale.body, { success: true, data: 1, refreshing: true });
  await settle();
  await settle();
  assert.deepEqual((await call(read)).body, { success: true, data: 2 });
  assert.equal(runs, 2);
});

test('a write clears studio reads and an older load cannot restore old data', async () => {
  clearStudioReads();
  let value = 'before';
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let wait = true;
  const read = studioRead(async (_req, res) => {
    const seen = value;
    if (wait) await gate;
    return res.json({ success: true, data: seen });
  });
  const early = call(read);
  await settle();
  value = 'after';
  wait = false;
  const res = { json: (body) => body };
  clearStudioReadsOnWrite({ method: 'POST', path: '/realtors/pause' }, res, () => {});
  res.json({ success: true });
  assert.equal((await call(read)).body.data, 'after');
  release();
  assert.equal((await early).body.data, 'before');
  assert.equal((await call(read)).body.data, 'after');
});

test('errors are returned and never cached, and each query has its own entry', async () => {
  clearStudioReads();
  let runs = 0;
  const read = studioRead(async (req, res) => {
    runs += 1;
    if (req.query.fail === 'throw') throw new Error('boom');
    if (req.query.fail) return res.status(404).json({ success: false });
    return res.json({ success: true, data: req.query.page || '' });
  });
  assert.equal((await call(read, { query: { fail: '1' } })).status, 404);
  assert.equal((await call(read, { query: { fail: '1' } })).status, 404);
  assert.equal(runs, 2);
  await assert.rejects(call(read, { query: { fail: 'throw' } }), /boom/);
  assert.equal((await call(read, { query: { page: '1' } })).body.data, '1');
  assert.equal((await call(read, { query: { page: '2' } })).body.data, '2');
});
