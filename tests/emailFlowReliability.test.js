import test from 'node:test';
import assert from 'node:assert/strict';
import { nurtureManualIdempotencyKey, nurtureOperationId } from '../services/nurture/nurtureSendLog.js';
import { isNurtureSuppressed, nurtureSuppressionDeps } from '../services/nurture/nurtureUnsubscribe.js';
import { bookingIdempotencyKey } from '../services/calendly/postBooking/postBookingEmail.js';

test('manual nurture keys stay different for two clients with the same letter', () => {
  const first = nurtureManualIdempotencyKey({
    userId: 'owner',
    clientId: 'profile-a',
    recipient: 'a@example.com',
    operationId: 'operation-1',
  });
  const second = nurtureManualIdempotencyKey({
    userId: 'owner',
    clientId: 'profile-b',
    recipient: 'b@example.com',
    operationId: 'operation-1',
  });
  assert.notEqual(first, second);
  assert.equal(first, nurtureManualIdempotencyKey({
    userId: 'owner',
    clientId: 'profile-a',
    recipient: 'A@example.com',
    operationId: 'operation-1',
  }));
});

test('a resend gets a different operation id from a retry of the same letter', () => {
  const retry = nurtureOperationId({ digest: 'abcdef1234567890' });
  const again = nurtureOperationId({ operationId: retry });
  const resend = nurtureOperationId({ confirmResend: true, digest: 'abcdef1234567890' });
  assert.equal(again, retry);
  assert.notEqual(resend, retry);
});

test('a profile-only client is suppressed without a lead match', async () => {
  const original = { ...nurtureSuppressionDeps };
  nurtureSuppressionDeps.LeadMatch = { async exists() { return null; } };
  nurtureSuppressionDeps.LeadProfile = {
    async exists(filter) {
      assert.equal(String(filter._id), 'profile-1');
      assert.equal(filter.nurture_opted_out, true);
      return { _id: 'profile-1' };
    },
  };
  try {
    const suppressed = await isNurtureSuppressed({
      userId: 'owner',
      leadProfileId: 'profile-1',
      email: 'client@example.com',
    });
    assert.equal(suppressed, true);
  } finally {
    Object.assign(nurtureSuppressionDeps, original);
  }
});

test('booking retries reuse the same event and recipient key', () => {
  const first = bookingIdempotencyKey({
    inviteeUri: 'https://calendly.example/invitees/abc',
    email: 'Guest@example.com',
    role: 'visitor',
  });
  const again = bookingIdempotencyKey({
    inviteeUri: 'https://calendly.example/invitees/abc',
    email: 'guest@example.com',
    role: 'visitor',
  });
  const agent = bookingIdempotencyKey({
    inviteeUri: 'https://calendly.example/invitees/abc',
    email: 'agent@example.com',
    role: 'agent',
  });
  assert.equal(first, again);
  assert.notEqual(first, agent);
  assert.match(first, /^booking-visitor:[a-f0-9]{32}$/);
});

test('overlapping bulk starts do not launch a second worker', async () => {
  const BulkNurtureJob = (await import('../models/BulkNurtureJob.js')).default;
  const { startBulkNurtureDraftJob, startBulkNurtureSendJob } = await import('../controllers/nurtureBulkController.js');
  const originalFind = BulkNurtureJob.findOne;
  const originalCreate = BulkNurtureJob.create;
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  BulkNurtureJob.findOne = () => ({ lean: async () => ({ _id: 'job-1', status: 'running' }) });
  try {
    await startBulkNurtureDraftJob({ user: { _id: 'owner' }, body: {} }, res, () => {});
    assert.equal(res.statusCode, 409);
    res.statusCode = 200;
    await startBulkNurtureSendJob({ user: { _id: 'owner' }, body: {} }, res, () => {});
    assert.equal(res.statusCode, 409);

    let created = 0;
    BulkNurtureJob.findOne = () => ({ lean: async () => null });
    BulkNurtureJob.create = async () => {
      created += 1;
      const error = new Error('duplicate');
      error.code = 11000;
      throw error;
    };
    res.statusCode = 200;
    await startBulkNurtureSendJob({ user: { _id: 'owner' }, body: { source_job_id: 'source' } }, res, () => {});
    assert.equal(created, 1);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /already running/);
  } finally {
    BulkNurtureJob.findOne = originalFind;
    BulkNurtureJob.create = originalCreate;
  }
});

test('the same support reply operation is not sent twice and a failed queue leaves the request open', async () => {
  const ProfessionalSupportRequest = (await import('../models/ProfessionalSupportRequest.js')).default;
  const User = (await import('../models/User.js')).default;
  const { replySupportRequestService, supportReplyDeps } = await import('../services/supportRequest/supportRequestService.js');
  const requestId = '507f1f77bcf86cd799439011';
  const userId = '507f1f77bcf86cd799439012';
  const doc = {
    _id: requestId,
    email: 'guest@example.com',
    topic: 'Help',
    status: 'open',
    replies: [],
    notes: [],
    toObject() { return { ...this, replies: this.replies, notes: this.notes }; },
    async save() { return this; },
  };
  const originalFind = ProfessionalSupportRequest.findOne;
  const originalUpdate = ProfessionalSupportRequest.findOneAndUpdate;
  const originalUpdateOne = ProfessionalSupportRequest.updateOne;
  const originalUser = User.findById;
  const originalQueue = supportReplyDeps.queueDirectEmail;
  const originalKick = supportReplyDeps.kickEmailOutbox;
  const originalReady = supportReplyDeps.isResendConfigured;
  let queued = 0;
  ProfessionalSupportRequest.findOne = async () => doc;
  ProfessionalSupportRequest.findOneAndUpdate = async (filter, update) => {
    const missingKey = filter['replies.idempotency_key']?.$ne;
    if (missingKey) {
      if (doc.replies.some((reply) => reply.idempotency_key === missingKey)) return null;
      doc.replies.push(update.$push.replies);
      return doc;
    }
    const match = filter.replies?.$elemMatch;
    const reply = match && doc.replies.find((item) => item.idempotency_key === match.idempotency_key && item.status === match.status);
    if (!reply) return null;
    reply.status = 'queued';
    reply.error = '';
    return doc;
  };
  ProfessionalSupportRequest.updateOne = async (filter, update) => {
    const replyStatus = update.$set?.['replies.$.status'];
    if (replyStatus) {
      const reply = doc.replies.find((item) => item.idempotency_key === filter['replies.idempotency_key']);
      if (reply) {
        reply.status = replyStatus;
        reply.error = update.$set['replies.$.error'] || '';
      }
    }
    if (update.$set?.status === 'in_progress' && ['new', 'open'].includes(doc.status)) doc.status = 'in_progress';
    return { modifiedCount: 1 };
  };
  User.findById = () => ({ select() { return { lean: async () => ({ email: 'pro@example.com', first_name: 'Pat', last_name: 'Lee' }) }; } });
  supportReplyDeps.isResendConfigured = () => true;
  supportReplyDeps.kickEmailOutbox = () => {};
  supportReplyDeps.queueDirectEmail = async () => {
    queued += 1;
    return queued === 1 ? { success: false, error: new Error('down') } : { success: true, queued: true };
  };
  try {
    const failed = await replySupportRequestService({ _id: userId }, requestId, {
      subject: 'Hello',
      message: 'The same letter',
      operation_id: 'operation-1',
    });
    assert.equal(failed.status, 502);
    assert.equal(doc.status, 'open');
    assert.equal(doc.replies[0].status, 'failed');
    const sent = await replySupportRequestService({ _id: userId }, requestId, {
      subject: 'Hello',
      message: 'The same letter',
      operation_id: 'operation-1',
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.message, 'Reply queued');
    assert.equal(doc.status, 'in_progress');
    const again = await replySupportRequestService({ _id: userId }, requestId, {
      subject: 'Hello',
      message: 'The same letter',
      operation_id: 'operation-1',
    });
    assert.equal(again.body.duplicate, true);
    assert.equal(queued, 2);
    assert.equal(doc.replies.length, 1);
  } finally {
    ProfessionalSupportRequest.findOne = originalFind;
    ProfessionalSupportRequest.findOneAndUpdate = originalUpdate;
    ProfessionalSupportRequest.updateOne = originalUpdateOne;
    User.findById = originalUser;
    supportReplyDeps.queueDirectEmail = originalQueue;
    supportReplyDeps.kickEmailOutbox = originalKick;
    supportReplyDeps.isResendConfigured = originalReady;
  }
});

test('a claimed bulk source row goes back to ready when the send never queued', async () => {
  const BulkNurtureJob = (await import('../models/BulkNurtureJob.js')).default;
  const { releaseClaimedSourceItems } = await import('../controllers/nurtureBulkController.js');
  const originalUpdate = BulkNurtureJob.updateOne;
  let written = null;
  let options = null;
  BulkNurtureJob.updateOne = async (_filter, update, opts) => {
    written = update;
    options = opts;
    return { modifiedCount: 1 };
  };
  try {
    await releaseClaimedSourceItems('source-job', 'token-1', ['profile-b']);
    assert.equal(written.$set.items, undefined);
    assert.equal(written.$set['items.$[item].status'], 'ready');
    assert.equal(written.$set['items.$[item].claim_token'], '');
    assert.equal(options.arrayFilters[0]['item.claim_token'], 'token-1');
    assert.deepEqual(options.arrayFilters[0]['item.lead_profile_id'], { $nin: ['profile-b'] });
  } finally {
    BulkNurtureJob.updateOne = originalUpdate;
  }
});

test('a paid invoice cancels a queued failed-payment email and does not send restored first', async () => {
  const InvoiceEmailState = (await import('../models/InvoiceEmailState.js')).default;
  const EmailDelivery = (await import('../models/EmailDelivery.js')).default;
  const { sendPaymentFailedEmail, sendPaymentRestoredEmail, billingEmailDeps } = await import('../services/billing/billingEmails.js');
  const originalStateUpdate = InvoiceEmailState.updateOne;
  const originalStateFind = InvoiceEmailState.findOne;
  const originalStateUpsert = InvoiceEmailState.findOneAndUpdate;
  const originalDelivery = EmailDelivery.updateOne;
  const originalQueue = billingEmailDeps.queueDirectEmail;
  const cancelled = [];
  let queued = 0;
  InvoiceEmailState.updateOne = async () => ({ modifiedCount: 1 });
  InvoiceEmailState.findOneAndUpdate = async () => ({ paid_at: new Date() });
  EmailDelivery.updateOne = async (filter, update) => {
    cancelled.push({ filter, update });
    return { modifiedCount: 1 };
  };
  billingEmailDeps.queueDirectEmail = async () => {
    queued += 1;
    return { success: true, queued: true };
  };
  try {
    const failed = await sendPaymentFailedEmail('507f1f77bcf86cd799439013', { id: 'in_1', amount_due: 1200, billing_reason: 'subscription_cycle' });
    assert.equal(failed.skipped, true);
    assert.equal(queued, 0);
    InvoiceEmailState.findOne = () => ({
      select() { return { lean: async () => ({ failed_queued_at: null, restored_queued_at: null }) }; },
    });
    const restored = await sendPaymentRestoredEmail('507f1f77bcf86cd799439013', { id: 'in_1', amount_paid: 1200 });
    assert.equal(restored.skipped, true);
    assert.equal(cancelled[0].update.$set.last_error, 'Invoice was paid');
    assert.equal(queued, 0);
  } finally {
    InvoiceEmailState.updateOne = originalStateUpdate;
    InvoiceEmailState.findOne = originalStateFind;
    InvoiceEmailState.findOneAndUpdate = originalStateUpsert;
    EmailDelivery.updateOne = originalDelivery;
    billingEmailDeps.queueDirectEmail = originalQueue;
  }
});

test('a newsletter welcome is skipped once it has already been sent', async () => {
  const NewsletterSubscriber = (await import('../models/NewsletterSubscriber.js')).default;
  const { directInquiryDeps, subscribeNewsletterAddress } = await import('../services/admin/directInquiryService.js');
  const originalFind = NewsletterSubscriber.findOne;
  const originalSend = directInquiryDeps.sendNewsletterWelcomeEmail;
  let sent = 0;
  directInquiryDeps.sendNewsletterWelcomeEmail = async () => { sent += 1; return { sent: true }; };
  NewsletterSubscriber.findOne = async () => ({
    email: 'reader@example.com',
    list_name: 'The Ravinna Report',
    consent: true,
    unsubscribe_token: 'token-1',
    welcome_sent_at: new Date(),
    async save() { return this; },
  });
  try {
    const row = await subscribeNewsletterAddress({ email: 'reader@example.com' });
    assert.equal(sent, 0);
    assert.ok(row.welcome_sent_at);
  } finally {
    NewsletterSubscriber.findOne = originalFind;
    directInquiryDeps.sendNewsletterWelcomeEmail = originalSend;
  }
});

test('a manual nurture turn runs before a bulk turn that is still waiting', async () => {
  const { inNurtureSendTurn, nurtureSendLockDeps } = await import('../services/nurture/nurtureSendLog.js');
  const originalReady = nurtureSendLockDeps.ready;
  const originalLocks = nurtureSendLockDeps.locks;
  nurtureSendLockDeps.ready = () => true;
  nurtureSendLockDeps.locks = () => ({
    async findOneAndUpdate() { return {}; },
    async updateOne() { return {}; },
    async deleteOne() { return {}; },
    async deleteMany() { return {}; },
  });
  let releaseFirst;
  try {
    const first = inNurtureSendTurn('owner-lane', () => new Promise((resolve) => { releaseFirst = resolve; }), { priority: 'bulk' });
    await new Promise((resolve) => setImmediate(resolve));
    const secondBulk = inNurtureSendTurn('owner-lane', async () => 'bulk', { priority: 'bulk' });
    const manual = inNurtureSendTurn('owner-lane', async () => 'manual', { priority: 'manual' });
    releaseFirst('first');
    assert.equal(await manual, 'manual');
    assert.equal(await secondBulk, 'bulk');
    assert.equal(await first, 'first');
  } finally {
    nurtureSendLockDeps.ready = originalReady;
    nurtureSendLockDeps.locks = originalLocks;
  }
});

test('a nurture send is refused while the database is down', async () => {
  const { inNurtureSendTurn, nurtureSendLockDeps } = await import('../services/nurture/nurtureSendLog.js');
  const originalReady = nurtureSendLockDeps.ready;
  nurtureSendLockDeps.ready = () => false;
  try {
    await assert.rejects(
      () => inNurtureSendTurn('owner-down', async () => 'sent'),
      /database is unavailable/,
    );
  } finally {
    nurtureSendLockDeps.ready = originalReady;
  }
});

test('two support replies at the same moment queue one email', async () => {
  const ProfessionalSupportRequest = (await import('../models/ProfessionalSupportRequest.js')).default;
  const User = (await import('../models/User.js')).default;
  const { replySupportRequestService, supportReplyDeps } = await import('../services/supportRequest/supportRequestService.js');
  const requestId = '507f1f77bcf86cd799439011';
  const userId = '507f1f77bcf86cd799439012';
  const doc = {
    _id: requestId,
    email: 'guest@example.com',
    topic: 'Help',
    status: 'open',
    replies: [],
    notes: [],
    toObject() { return { ...this, replies: this.replies, notes: this.notes }; },
  };
  const originalFind = ProfessionalSupportRequest.findOne;
  const originalClaim = ProfessionalSupportRequest.findOneAndUpdate;
  const originalUpdateOne = ProfessionalSupportRequest.updateOne;
  const originalUser = User.findById;
  const originalQueue = supportReplyDeps.queueDirectEmail;
  const originalKick = supportReplyDeps.kickEmailOutbox;
  const originalReady = supportReplyDeps.isResendConfigured;
  let finds = 0;
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  let queued = 0;
  let releaseQueue;
  ProfessionalSupportRequest.findOne = async () => {
    finds += 1;
    if (finds <= 2) await gate;
    return doc;
  };
  ProfessionalSupportRequest.findOneAndUpdate = async (filter, update) => {
    const missingKey = filter['replies.idempotency_key']?.$ne;
    if (missingKey) {
      if (doc.replies.some((reply) => reply.idempotency_key === missingKey)) return null;
      doc.replies.push(update.$push.replies);
      return doc;
    }
    return null;
  };
  ProfessionalSupportRequest.updateOne = async (_filter, update) => {
    if (update.$set?.status === 'in_progress' && doc.status === 'open') doc.status = 'in_progress';
    return { modifiedCount: 1 };
  };
  User.findById = () => ({ select() { return { lean: async () => ({ email: 'pro@example.com', first_name: 'Pat', last_name: 'Lee' }) }; } });
  supportReplyDeps.isResendConfigured = () => true;
  supportReplyDeps.kickEmailOutbox = () => {};
  supportReplyDeps.queueDirectEmail = () => {
    queued += 1;
    return new Promise((resolve) => { releaseQueue = resolve; });
  };
  try {
    const first = replySupportRequestService({ _id: userId }, requestId, {
      subject: 'Hello',
      message: 'The same letter',
      operation_id: 'operation-1',
    });
    const second = replySupportRequestService({ _id: userId }, requestId, {
      subject: 'Hello',
      message: 'The same letter',
      operation_id: 'operation-1',
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finds, 2);
    openGate();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queued, 1);
    assert.equal(doc.replies.length, 1);
    releaseQueue({ success: true, queued: true });
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.body.duplicate).length, 1);
    assert.equal(results.filter((result) => result.status === 200).length, 2);
  } finally {
    ProfessionalSupportRequest.findOne = originalFind;
    ProfessionalSupportRequest.findOneAndUpdate = originalClaim;
    ProfessionalSupportRequest.updateOne = originalUpdateOne;
    User.findById = originalUser;
    supportReplyDeps.queueDirectEmail = originalQueue;
    supportReplyDeps.kickEmailOutbox = originalKick;
    supportReplyDeps.isResendConfigured = originalReady;
  }
});

test('stopping a bulk send updates only the rows that never queued', async () => {
  const BulkNurtureJob = (await import('../models/BulkNurtureJob.js')).default;
  const { failUnreachedSendItems } = await import('../controllers/nurtureBulkController.js');
  const originalFind = BulkNurtureJob.findById;
  const originalUpdate = BulkNurtureJob.updateOne;
  const job = {
    user_id: 'owner',
    items: [
      { lead_profile_id: 'profile-a', status: 'sending', idempotency_key: '', subject: 'Keep me' },
      { lead_profile_id: 'profile-b', status: 'ready', idempotency_key: '', subject: 'Edited later' },
    ],
  };
  const updates = [];
  BulkNurtureJob.findById = () => ({ select() { return { lean: async () => job }; } });
  BulkNurtureJob.updateOne = async (_filter, update, options) => {
    updates.push({ update, options });
    return { modifiedCount: 1 };
  };
  try {
    await failUnreachedSendItems('send-job', 'This bulk send stopped before this email was sent.');
    assert.equal(updates.some((entry) => Array.isArray(entry.update.$set?.items)), false);
    assert.equal(updates[0].update.$set['items.$[item].status'], 'error');
    assert.deepEqual(updates[0].options.arrayFilters[0]['item.status'].$in, ['pending', 'sending']);
    assert.equal(job.items[1].subject, 'Edited later');
  } finally {
    BulkNurtureJob.findById = originalFind;
    BulkNurtureJob.updateOne = originalUpdate;
  }
});

test('a database reconnect keeps a send lock that is still in use', async () => {
  const { inNurtureSendTurn, releaseProcessSendLocks, nurtureSendLockDeps } = await import('../services/nurture/nurtureSendLog.js');
  const originalReady = nurtureSendLockDeps.ready;
  const originalLocks = nurtureSendLockDeps.locks;
  let deleted = null;
  nurtureSendLockDeps.ready = () => true;
  nurtureSendLockDeps.locks = () => ({
    async findOneAndUpdate() { return {}; },
    async updateOne() { return {}; },
    async deleteOne() { return {}; },
    async deleteMany(filter) {
      deleted = filter;
      return { deletedCount: 0 };
    },
  });
  try {
    await inNurtureSendTurn('reconnect-owner', async () => {
      await releaseProcessSendLocks();
    });
    assert.equal(deleted.owner.$nin.length, 1);
    assert.match(String(deleted.owner.$nin[0]), /:/);
  } finally {
    nurtureSendLockDeps.ready = originalReady;
    nurtureSendLockDeps.locks = originalLocks;
  }
});

test('invoice email records expire after the delivery ledger', async () => {
  const InvoiceEmailState = (await import('../models/InvoiceEmailState.js')).default;
  const ttl = InvoiceEmailState.schema.indexes().find((index) => index[0].createdAt === 1);
  assert.equal(ttl[1].expireAfterSeconds, 180 * 24 * 60 * 60);
});
