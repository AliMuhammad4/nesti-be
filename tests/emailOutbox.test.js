import test from 'node:test';
import assert from 'node:assert/strict';
import {
  completeBulkSendJob,
  deliverOutboxEmail,
  drainEmailOutbox,
  emailOutboxDeps,
  reconcileGuideEmails,
  settleBulkItem,
  sweepEmailOutbox,
} from '../jobs/emailOutboxJob.js';

emailOutboxDeps.LeadProfile = { async exists() { return null; } };
emailOutboxDeps.BulkNurtureJob = {
  find() {
    const api = {
      select() { return api; },
      sort() { return api; },
      limit() { return { lean: async () => [] }; },
      lean: async () => [],
    };
    return api;
  },
  async updateOne() { return { modifiedCount: 0 }; },
  async findOneAndUpdate() { return { lean: async () => null }; },
};
emailOutboxDeps.ProfessionalSupportRequest = {
  find() {
    const api = {
      select() { return api; },
      limit() { return api; },
      lean: async () => [],
    };
    return api;
  },
  async updateOne() { return { modifiedCount: 0 }; },
};
emailOutboxDeps.NurtureLog = {
  async updateMany() { return { modifiedCount: 0 }; },
  findOne() {
    return { select() { return { lean: async () => null }; } };
  },
  find() {
    const api = {
      select() { return api; },
      sort() { return api; },
      limit() { return { lean: async () => [] }; },
      lean: async () => [],
    };
    return api;
  },
};

function stub(object, key, replacement) {
  const original = object[key];
  object[key] = replacement;
  return () => { object[key] = original; };
}

function leanable(value) {
  return {
    lean: async () => value,
    then(onFulfilled, onRejected) {
      return Promise.resolve(value).then(onFulfilled, onRejected);
    },
  };
}

function leanFind(value) {
  const api = {
    select() { return api; },
    sort() { return api; },
    limit() { return leanable(value); },
    lean: async () => value,
  };
  return api;
}

test('an uncertain send is not queued again and the lead is not marked sent', async () => {
  const mirrored = [];
  let writes = 0;
  const delivery = {
    _id: '1',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    html_body: '',
    source: 'landing_welcome',
    idempotency_key: 'landing_welcome:1',
    inquiry_id: 'lead-1',
    attempt_count: 5,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async exists() { return null; },
      async updateMany(_filter, update) { mirrored.push(update.$set); },
      async updateOne() {},
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(filter, update) {
        writes += 1;
        if (writes === 1) {
          assert.ok(update.$set.lease_until instanceof Date);
          assert.equal(update.$set.status, undefined);
          return { modifiedCount: 1 };
        }
        assert.equal(String(filter.lease_until), String(delivery.lease_until));
        assert.equal(update.$set.status, 'uncertain');
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async (options) => {
      assert.equal(options.maxAttempts, 1);
      return { success: false, uncertain: true, error: new Error('request timed out') };
    }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'uncertain');
    assert.equal(writes, 2);
    assert.equal(mirrored[0]['guide_emails.$[email].status'], 'failed');
    assert.match(mirrored[0]['guide_emails.$[email].failure_reason'], /Send it again if it did not arrive/);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a finished send does not update the lead when the lease was already taken', async () => {
  let mirrored = 0;
  let writes = 0;
  let sent = false;
  const delivery = {
    _id: '2',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    source: 'admin_lead',
    idempotency_key: 'mail-2',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date(),
  };
  const restores = [
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async updateMany() { mirrored += 1; },
    }),
    stub(emailOutboxDeps, 'ProfessionalCall', { async updateOne() {} }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne() {
        writes += 1;
        return { modifiedCount: writes === 1 ? 1 : 0 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => {
      sent = true;
      return { success: true, id: 'msg-1' };
    }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(sent, true);
    assert.equal(outcome, 'lost');
    assert.equal(mirrored, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a lead who unsubscribed is skipped for any inquiry email', async () => {
  let savedStatus = '';
  const delivery = {
    _id: '3',
    recipient: 'lead@example.com',
    subject: 'Welcome',
    text_body: 'Note',
    source: 'landing_welcome',
    idempotency_key: 'welcome-3',
    inquiry_id: 'lead-3',
    lease_until: new Date(),
  };
  const restores = [
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async exists(filter) {
        assert.equal(filter.email_opted_out, true);
        return { _id: 'lead-3' };
      },
      async updateMany(_filter, update) { savedStatus = update.$set['guide_emails.$[email].status']; },
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(_filter, update) {
        assert.equal(update.$set.status, 'failed');
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => { throw new Error('should not send'); }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'unsubscribed');
    assert.equal(savedStatus, 'failed');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('old sending history is not marked sent without a delivery record', async () => {
  const updates = [];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      find() {
        return leanFind([]);
      },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async bulkWrite(ops) { updates.push(ops[0].updateOne.update.$set); },
    }),
  ];
  try {
    const changes = await reconcileGuideEmails({
      _id: 'lead-4',
      guide_emails: [{
        status: 'sending',
        idempotency_key: 'missing',
        sent_at: new Date(Date.now() - 15 * 60 * 1000),
      }],
    });
    assert.equal(changes.missing.status, 'failed');
    assert.equal(updates[0]['guide_emails.$[email].status'], 'failed');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a stuck email with no next attempt is expired', async () => {
  const expired = [];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateMany() { return { modifiedCount: 0 }; },
      find(filter) {
        assert.equal(filter.next_attempt_at, undefined);
        return leanFind([{
          _id: 'stuck',
          status: 'sending',
          next_attempt_at: null,
          idempotency_key: 'stuck',
          inquiry_id: '',
        }]);
      },
      async updateOne(_filter, update) {
        expired.push(update.$set.status);
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      find() { return leanFind([]); },
      async updateMany() {},
    }),
    stub(emailOutboxDeps, 'NurtureLog', {
      find() { return leanFind([]); },
    }),
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() { return leanFind([]); },
    }),
  ];
  try {
    const result = await sweepEmailOutbox(new Date());
    assert.equal(expired[0], 'failed');
    assert.equal(result.expired, 1);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a failed queue count does not leave the outbox stuck', async () => {
  let calls = 0;
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      find() {
        calls += 1;
        if (calls === 1) throw new Error('database timeout');
        const query = {
          sort() { return query; },
          limit() { return query; },
          select() { return query; },
          lean: async () => [],
        };
        return query;
      },
    }),
  ];
  try {
    await assert.rejects(() => drainEmailOutbox(), /database timeout/);
    const second = await drainEmailOutbox();
    assert.equal(second, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('an unconfirmed send with attempts left goes back in the queue with the same key', async () => {
  let writes = 0;
  let mirrored = 0;
  const delivery = {
    _id: '5',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    html_body: '',
    source: 'admin_lead',
    idempotency_key: 'mail-5',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async updateMany() { mirrored += 1; },
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(_filter, update) {
        writes += 1;
        if (writes === 2) {
          assert.equal(update.$set.status, 'queued');
          assert.ok(update.$set.next_attempt_at instanceof Date);
        }
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async (options) => {
      assert.equal(options.idempotencyKey, 'mail-5');
      return { success: false, uncertain: true, error: new Error('request timed out') };
    }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'retry');
    assert.equal(writes, 2);
    assert.equal(mirrored, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a delivered nurture email moves its log from queued to sent', async () => {
  const flips = [];
  const kpi = [];
  const delivery = {
    _id: '6',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    html_body: '',
    source: 'fifteen_day_followup',
    idempotency_key: 'fifteen_day_followup:match:2026-11-20',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'NurtureLog', {
      async updateMany(filter, update) {
        flips.push({ filter, set: update.$set });
        return { modifiedCount: 1 };
      },
      findOne() {
        return {
          select() {
            return {
              lean: async () => ({
                _id: 'log-1',
                user_id: 'user-1',
                lead_match_id: 'match-1',
                conversation_id: null,
                automation_type: 'fifteen_day_followup',
                subject: 'Hello',
                kpi_grade: 'A',
                counted_at: null,
                idempotency_key: delivery.idempotency_key,
              }),
            };
          },
        };
      },
    }),
    stub(emailOutboxDeps, 'LeadMatch', {
      async exists() { return null; },
      async updateOne() { return { modifiedCount: 1 }; },
    }),
    stub(emailOutboxDeps, 'recordLeadKpiEvent', async (input) => { kpi.push(input); }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', { async updateMany() {} }),
    stub(emailOutboxDeps, 'ProfessionalCall', { async updateOne() {} }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne() { return { modifiedCount: 1 }; },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg-6' })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'sent');
    assert.deepEqual(flips[0].filter.status, { $in: ['queued', 'failed'] });
    assert.equal(flips[0].set.status, 'sent');
    assert.equal(kpi.length, 1);
    assert.equal(kpi[0].grade, 'A');
    assert.ok(flips.some((item) => item.set?.count_pending_at instanceof Date));
    assert.ok(flips.some((item) => item.set?.counted_at instanceof Date));
    assert.ok(flips.findIndex((item) => item.set?.count_pending_at instanceof Date) < flips.findIndex((item) => item.set?.counted_at instanceof Date));
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a nurture email to a client who unsubscribed is not sent', async () => {
  const flips = [];
  let sent = 0;
  const delivery = {
    _id: '8',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    html_body: '',
    source: 'nurture_manual',
    idempotency_key: 'nurture-manual:user:match:digest:2',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'NurtureLog', {
      async updateMany(filter, update) {
        flips.push({ filter, set: update.$set });
        return { modifiedCount: 1 };
      },
      findOne() {
        return { select() { return { lean: async () => ({ lead_match_id: 'match-1' }) }; } };
      },
    }),
    stub(emailOutboxDeps, 'LeadMatch', { async exists() { return { _id: 'match-1' }; } }),
    stub(emailOutboxDeps, 'BulkNurtureJob', { find() { return leanFind([]); } }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', { async updateMany() {} }),
    stub(emailOutboxDeps, 'ProfessionalCall', { async updateOne() {} }),
    stub(emailOutboxDeps, 'EmailDelivery', { async updateOne() { return { modifiedCount: 1 }; } }),
    stub(emailOutboxDeps, 'sendEmail', async () => { sent += 1; return { success: true, id: 'x' }; }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'unsubscribed');
    assert.equal(sent, 0);
    assert.ok(flips.some((item) => item.set?.status === 'failed'));
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a password reset email loses its body once it is sent', async () => {
  const writes = [];
  const delivery = {
    _id: '9',
    recipient: 'user@example.com',
    subject: 'Reset',
    text_body: 'Your code is 123456',
    html_body: '<p>123456</p>',
    source: 'auth_reset',
    idempotency_key: 'auth-reset:user@example.com:1',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(filter, update) {
        writes.push(update.$set);
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', { async updateMany() {} }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg-9' })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'sent');
    const closing = writes.find((item) => item.status === 'sent');
    assert.equal(closing.text_body, '');
    assert.equal(closing.html_body, '');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a password reset email keeps retrying past the normal attempt limit', async () => {
  const writes = [];
  const delivery = {
    _id: '10',
    recipient: 'user@example.com',
    subject: 'Reset',
    text_body: 'Your code is 123456',
    html_body: '',
    source: 'auth_reset',
    idempotency_key: 'auth-reset:user@example.com:2',
    inquiry_id: '',
    attempt_count: 6,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(filter, update) {
        writes.push(update.$set);
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: false, uncertain: true, error: new Error('timeout') })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'retry');
    assert.ok(writes.some((item) => item.status === 'queued'));
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a failed count still settles the bulk item', async () => {
  const bulk = [];
  const claims = [];
  const delivery = {
    _id: '7',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    html_body: '',
    source: 'nurture_manual',
    idempotency_key: 'nurture-manual:user:match:digest:1',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date('2026-12-04T12:00:00Z'),
  };
  const restores = [
    stub(emailOutboxDeps, 'NurtureLog', {
      async updateMany(filter, update) {
        claims.push({ filter, set: update.$set });
        return { modifiedCount: 1 };
      },
      findOne() {
        return {
          select() {
            return {
              lean: async () => ({
                _id: 'log-2',
                user_id: 'user-1',
                lead_match_id: 'match-1',
                conversation_id: null,
                automation_type: '',
                subject: 'Hello',
                kpi_grade: 'B',
                counted_at: null,
                idempotency_key: delivery.idempotency_key,
              }),
            };
          },
        };
      },
    }),
    stub(emailOutboxDeps, 'LeadMatch', { async exists() { return null; }, async updateOne() { return { modifiedCount: 1 }; } }),
    stub(emailOutboxDeps, 'recordLeadKpiEvent', async () => { throw new Error('kpi down'); }),
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() {
        return leanFind([{ _id: 'job-1' }]);
      },
      findOneAndUpdate(_filter, update) {
        if (update.$set?.status === 'completed') {
          return leanable({ _id: 'job-1', status: 'completed', type: 'bulk_nurture_send', progress: { sent: 1 } });
        }
        bulk.push(update);
        return leanable({
          _id: 'job-1',
          status: 'running',
          items: [{ status: 'sent', idempotency_key: delivery.idempotency_key }],
        });
      },
    }),
    stub(emailOutboxDeps, 'notifyBulkSendJobCompleted', async () => {}),
    stub(emailOutboxDeps, 'EnterpriseInquiry', { async updateMany() {} }),
    stub(emailOutboxDeps, 'ProfessionalCall', { async updateOne() {} }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne() { return { modifiedCount: 1 }; },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg-7' })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'sent');
    assert.equal(bulk.length, 1);
    assert.equal(bulk[0].$set['items.$[item].status'], 'sent');
    assert.ok(claims.some((item) => item.set.count_pending_at instanceof Date));
    assert.equal(claims.at(-1).set.count_pending_at, null);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('the sweep counts a sent nurture log that was never stamped', async () => {
  const counted = [];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateMany() { return { modifiedCount: 0 }; },
      find(filter) {
        if (filter?.status?.$in) return leanFind([]);
        return leanFind([]);
      },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      find() { return leanFind([]); },
      async bulkWrite() {},
    }),
    stub(emailOutboxDeps, 'NurtureLog', {
      find(filter) {
        if (filter?.status === 'queued') return leanFind([]);
        assert.equal(filter?.kpi_grade?.$exists, true);
        assert.equal(filter?.$or?.[0]?.counted_at?.$type, 'null');
        return leanFind([{
          _id: 'log-3',
          user_id: 'user-1',
          lead_match_id: 'match-1',
          conversation_id: null,
          automation_type: '',
          subject: 'Hello',
          kpi_grade: 'C',
          counted_at: null,
        }]);
      },
      async updateMany(filter, update) {
        counted.push({ filter, set: update.$set });
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'LeadMatch', { async exists() { return null; }, async updateOne() { return { modifiedCount: 1 }; } }),
    stub(emailOutboxDeps, 'recordLeadKpiEvent', async (input) => { counted.push(input); }),
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() { return leanFind([]); },
    }),
  ];
  try {
    const result = await sweepEmailOutbox(new Date());
    assert.equal(result.nurture.counted, 1);
    assert.equal(counted.find((item) => item.grade)?.grade, 'C');
    assert.ok(counted.some((item) => item.set?.counted_at instanceof Date));
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('the sweep skips a sent nurture log that has no grade marker', async () => {
  let kpi = 0;
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateMany() { return { modifiedCount: 0 }; },
      find(filter) {
        if (filter?.status?.$in) return leanFind([]);
        return leanFind([]);
      },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      find() { return leanFind([]); },
      async bulkWrite() {},
    }),
    stub(emailOutboxDeps, 'NurtureLog', {
      find(filter) {
        if (filter?.status === 'queued') return leanFind([]);
        assert.equal(filter?.$or?.[0]?.counted_at?.$type, 'null');
        if (filter?.kpi_grade?.$exists) return leanFind([]);
        return leanFind([{
          _id: 'log-old',
          user_id: 'user-1',
          lead_match_id: 'match-1',
          conversation_id: null,
          automation_type: 'fifteen_day_followup',
          subject: 'Hello',
          counted_at: null,
        }]);
      },
      findOneAndUpdate() {
        throw new Error('old logs must not be claimed');
      },
    }),
    stub(emailOutboxDeps, 'recordLeadKpiEvent', async () => { kpi += 1; }),
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() { return leanFind([]); },
    }),
  ];
  try {
    const result = await sweepEmailOutbox(new Date());
    assert.equal(result.nurture.counted, 0);
    assert.equal(kpi, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a bulk send job completes only once while running', async () => {
  const notices = [];
  let attempts = 0;
  const restores = [
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      findById() {
        return leanFind({
          _id: 'job-2',
          status: 'running',
          items: [{ status: 'sent' }],
        });
      },
      findOneAndUpdate() {
        attempts += 1;
        if (attempts === 1) {
          return leanable({ _id: 'job-2', status: 'completed', type: 'bulk_nurture_send', progress: { sent: 1 } });
        }
        return leanable(null);
      },
    }),
    stub(emailOutboxDeps, 'notifyBulkSendJobCompleted', async (job) => { notices.push(job._id); }),
  ];
  try {
    const first = await completeBulkSendJob('job-2');
    const second = await completeBulkSendJob('job-2');
    assert.equal(first?._id, 'job-2');
    assert.equal(second, null);
    assert.deepEqual(notices, ['job-2']);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('settleBulkItem marks one queued row and finishes the job', async () => {
  const updates = [];
  const restores = [
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() {
        return leanFind([{ _id: 'job-3' }]);
      },
      findOneAndUpdate(_filter, update) {
        if (update.$set?.status === 'completed') {
          return leanable({ _id: 'job-3', status: 'completed', type: 'bulk_nurture_send', progress: { sent: 1 } });
        }
        updates.push(update);
        return leanable({
          _id: 'job-3',
          status: 'running',
          items: [{ status: 'sent', idempotency_key: 'nurture-manual:key' }],
        });
      },
    }),
    stub(emailOutboxDeps, 'notifyBulkSendJobCompleted', async () => {}),
  ];
  try {
    const settled = await settleBulkItem('nurture-manual:key', 'sent');
    assert.equal(settled, 1);
    assert.equal(updates[0].$set['items.$[item].status'], 'sent');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a ready reset code is claimed ahead of older background mail', async () => {
  const updates = [];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      find(filter) {
        const claimed = filter?.claim_token ? [
          { _id: 'reset', status: 'sending', source: 'auth_reset', recipient: 'a@example.com', subject: 'Code', text_body: 'Code', idempotency_key: 'auth-reset:a@example.com:1', attempt_count: 1, claim_token: filter.claim_token, lease_until: new Date() },
          { _id: 'older-mail', status: 'sending', source: 'welcome', recipient: 'b@example.com', subject: 'Hi', text_body: 'Hi', idempotency_key: 'mail', attempt_count: 1, claim_token: filter.claim_token, lease_until: new Date() },
        ] : null;
        const rows = claimed || (filter?.source === 'auth_reset' ? [{ _id: 'reset' }] : [{ _id: 'older-mail' }]);
        const query = {
          sort() { return query; },
          limit() { return query; },
          select() { return query; },
          lean: async () => rows,
        };
        return query;
      },
      async updateOne() { return { modifiedCount: 1 }; },
      async updateMany(filter) {
        updates.push(filter._id.$in.map(String));
        return { modifiedCount: filter._id.$in.length };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg' })),
    stub(emailOutboxDeps, 'EnterpriseInquiry', { async updateMany() { return { modifiedCount: 1 }; } }),
    stub(emailOutboxDeps, 'User', { findOne() { return { select() { return { lean: async () => null }; } }; } }),
  ];
  try {
    const handled = await drainEmailOutbox(2);
    assert.equal(handled, 2);
    assert.deepEqual(updates[0], ['reset', 'older-mail']);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('the outbox claims a ready batch in one update', async () => {
  const updates = [];
  const ready = [
    { _id: 'a', recipient: 'a@example.com', subject: 'A', text_body: 'A', html_body: '', source: 'admin_lead', idempotency_key: 'a', attempt_count: 0 },
    { _id: 'b', recipient: 'b@example.com', subject: 'B', text_body: 'B', html_body: '', source: 'admin_lead', idempotency_key: 'b', attempt_count: 0 },
  ];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async countDocuments() { return ready.length; },
      find(filter) {
        const query = {
          sort() { return query; },
          limit() { return query; },
          select() { return query; },
          lean: async () => (filter?.claim_token ? ready.map((row) => ({ ...row, status: 'sending', attempt_count: 1 })) : ready),
        };
        return query;
      },
      async updateMany(filter, update) {
        updates.push({ ids: filter._id.$in, status: update.$set.status, token: update.$set.claim_token });
        return { modifiedCount: filter._id.$in.length };
      },
      async updateOne() { return { modifiedCount: 1 }; },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg' })),
    stub(emailOutboxDeps, 'EnterpriseInquiry', { async updateMany() { return { modifiedCount: 1 }; } }),
  ];
  try {
    const handled = await drainEmailOutbox(10);
    assert.equal(handled, 2);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].ids, ['a', 'b']);
    assert.equal(updates[0].status, 'sending');
    assert.ok(updates[0].token);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a nurture email is dropped after enqueue when the client opts out', async () => {
  let sent = false;
  const delivery = {
    _id: 'opt-out',
    recipient: 'client@example.com',
    subject: 'Hello',
    text_body: 'Note',
    source: 'nurture_manual',
    idempotency_key: 'nurture-manual:owner:profile-1:client@example.com:operation-1',
    inquiry_id: '',
    attempt_count: 1,
    lease_until: new Date(),
    claim_token: 'claim-1',
  };
  const restores = [
    stub(emailOutboxDeps, 'NurtureLog', {
      findOne() {
        return { select() { return { lean: async () => ({ user_id: 'owner', lead_profile_id: 'profile-1', to_email: 'client@example.com' }) }; } };
      },
      async updateMany() { return { modifiedCount: 0 }; },
    }),
    stub(emailOutboxDeps, 'LeadMatch', { async exists() { return null; } }),
    stub(emailOutboxDeps, 'LeadProfile', {
      async exists(filter) {
        assert.equal(String(filter._id), 'profile-1');
        return { _id: 'profile-1' };
      },
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(_filter, update) {
        assert.equal(update.$set.status, 'failed');
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => { sent = true; return { success: true }; }),
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() { return leanFind([]); },
      async findOneAndUpdate() { return { lean: async () => null }; },
    }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'unsubscribed');
    assert.equal(sent, false);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a provider rejection is not retried', async () => {
  const statuses = [];
  const delivery = {
    _id: 'reject',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    source: 'admin_lead',
    idempotency_key: 'mail-reject',
    inquiry_id: 'lead-reject',
    attempt_count: 1,
    lease_until: new Date(),
    claim_token: 'claim-reject',
  };
  const restores = [
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async exists() { return null; },
      async updateMany() {},
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(_filter, update) {
        statuses.push(update.$set.status);
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: false, error: new Error('invalid recipient') })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'failed');
    assert.equal(statuses.at(-1), 'failed');
    assert.equal(statuses.includes('queued'), false);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a crash after provider acceptance does not mark the lead sent', async () => {
  let mirrored = 0;
  const delivery = {
    _id: 'crash',
    recipient: 'lead@example.com',
    subject: 'Hello',
    text_body: 'Note',
    source: 'admin_lead',
    idempotency_key: 'mail-crash',
    inquiry_id: 'lead-crash',
    attempt_count: 1,
    lease_until: new Date(),
    claim_token: 'claim-crash',
  };
  const restores = [
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async exists() { return null; },
      async updateMany() { mirrored += 1; },
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(_filter, update) {
        if (update.$set.status === 'sent') return { modifiedCount: 0 };
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg-crash' })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'lost');
    assert.equal(mirrored, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a sent guide email gets its sent time from the delivery', async () => {
  const updates = [];
  const sentAt = new Date('2026-12-08T12:00:00.000Z');
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      find() {
        return leanFind([{ idempotency_key: 'guide-1', status: 'sent', settled_at: sentAt }]);
      },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async bulkWrite(ops) { updates.push(ops[0].updateOne.update.$set); },
    }),
  ];
  try {
    const changes = await reconcileGuideEmails({
      _id: 'lead-sent-time',
      guide_emails: [{ status: 'queued', idempotency_key: 'guide-1', sent_at: null }],
    });
    assert.equal(changes['guide-1'].status, 'sent');
    assert.equal(updates[0]['guide_emails.$[email].sent_at'], sentAt);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a queued support reply with no delivery is marked failed', async () => {
  const updates = [];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateMany() { return { modifiedCount: 0 }; },
      find() { return leanFind([]); },
      findOne() {
        const api = { select() { return api; }, lean: async () => null };
        return api;
      },
      async updateOne() { return { modifiedCount: 0 }; },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      find() { return leanFind([]); },
      async updateMany() {},
    }),
    stub(emailOutboxDeps, 'NurtureLog', {
      find() { return leanFind([]); },
      async updateMany() { return { modifiedCount: 0 }; },
    }),
    stub(emailOutboxDeps, 'BulkNurtureJob', {
      find() { return leanFind([]); },
    }),
    stub(emailOutboxDeps, 'ProfessionalSupportRequest', {
      find() {
        return {
          select() { return this; },
          limit() { return this; },
          lean: async () => [{
            _id: 'request-1',
            replies: [{ status: 'queued', sent_at: new Date(Date.now() - 31 * 60 * 1000), idempotency_key: 'support-reply:1:op' }],
          }],
        };
      },
      async updateOne(_filter, update) {
        updates.push(update.$set);
        return { modifiedCount: 1 };
      },
    }),
  ];
  try {
    const result = await sweepEmailOutbox(new Date());
    assert.equal(result.supportReplies, 1);
    assert.equal(updates[0]['replies.$[reply].status'], 'failed');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a queued guide email with no timestamp is aged out', async () => {
  const updates = [];
  const restores = [
    stub(emailOutboxDeps, 'EmailDelivery', {
      find() { return leanFind([]); },
    }),
    stub(emailOutboxDeps, 'EnterpriseInquiry', {
      async bulkWrite(ops) { updates.push(ops[0].updateOne.update.$set); },
    }),
  ];
  try {
    const changes = await reconcileGuideEmails({
      _id: 'lead-missing-time',
      guide_emails: [{ status: 'queued', idempotency_key: 'missing-time' }],
    });
    assert.equal(changes['missing-time'].status, 'failed');
    assert.equal(updates[0]['guide_emails.$[email].status'], 'failed');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('a replaced reset code is not sent', async () => {
  let sent = false;
  const expires = new Date('2026-12-08T12:00:00.000Z').getTime();
  const delivery = {
    _id: 'old-reset',
    recipient: 'user@example.com',
    subject: 'Reset',
    text_body: 'old',
    source: 'auth_reset',
    idempotency_key: `auth-reset:user@example.com:${expires}`,
    attempt_count: 1,
    lease_until: new Date(),
    claim_token: 'claim-reset',
  };
  const restores = [
    stub(emailOutboxDeps, 'User', {
      findOne() {
        return { select() { return { lean: async () => ({ reset_password_expires: new Date(expires + 1000) }) }; } };
      },
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne(_filter, update) {
        assert.equal(update.$set.status, 'failed');
        return { modifiedCount: 1 };
      },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => { sent = true; return { success: true }; }),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'failed');
    assert.equal(sent, false);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('an accepted trial notice records the sent time', async () => {
  const writes = [];
  const userId = '507f1f77bcf86cd799439099';
  const delivery = {
    _id: 'trial',
    recipient: 'user@example.com',
    subject: 'Trial',
    text_body: 'Ending',
    source: 'trial_ending',
    idempotency_key: `trial-ending-${userId}-1`,
    attempt_count: 1,
    lease_until: new Date(),
    claim_token: 'claim-trial',
  };
  const restores = [
    stub(emailOutboxDeps, 'User', {
      async updateOne(filter, update) { writes.push({ filter, update }); return { modifiedCount: 1 }; },
    }),
    stub(emailOutboxDeps, 'EmailDelivery', {
      async updateOne() { return { modifiedCount: 1 }; },
    }),
    stub(emailOutboxDeps, 'sendEmail', async () => ({ success: true, id: 'msg-trial' })),
  ];
  try {
    const outcome = await deliverOutboxEmail(delivery);
    assert.equal(outcome, 'sent');
    assert.equal(String(writes[0].filter._id), userId);
    assert.ok(writes[0].update.$set['trial_notices.ending_sent_at'] instanceof Date);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('renewal delivery keys stay distinct from acquisition campaign keys', async () => {
  const { isRenewalDelivery, parseRenewalDeliveryKey } = await import('../services/campaign/renewalCampaign.js');
  assert.equal(isRenewalDelivery({ source: 'campaign_journey', idempotency_key: 'renewal:1d:client:abc:2026-12-22' }), true);
  assert.equal(isRenewalDelivery({ source: 'campaign', idempotency_key: 'campaign:realtors:d1:a@nesti.ca:a' }), false);
  assert.equal(parseRenewalDeliveryKey('renewal:winback:pro:abc:2026-12-01')?.campaign_id, 'subscription_renewal');
});
