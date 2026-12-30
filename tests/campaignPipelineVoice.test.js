import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { campaignToken, readCampaignToken } from '../services/campaign/campaignCore.js';
import { dailyCapForRates, zoneForRegion, zoneForRegionKnown } from '../services/campaign/campaignSchedule.js';
import { isRoleCampaignKey } from '../services/campaign/campaignLeadSync.js';
import { CALL_PERMISSION_WORDING, callRequestToken } from '../services/admin/callPermissionService.js';
import { resolveAdminPipelineStage } from '../services/admin/adminPipelineStage.js';
import { salesCallerNote } from '../services/proChat/voiceSalesBrief.js';
import { spokenGreeting } from '../services/proChat/twilioVoiceService.js';
import { verifySignature } from '../routes/resendWebhookRoutes.js';

test('unknown regions stay unknown for calls, while email windows can still use Toronto', () => {
  assert.equal(zoneForRegionKnown(''), '');
  assert.equal(zoneForRegionKnown('Atlantis'), '');
  assert.equal(zoneForRegionKnown('Ontario'), 'America/Toronto');
  assert.equal(zoneForRegion(''), 'America/Toronto');
});

test('delivery reports do not raise the daily cap until enough mail is confirmed', () => {
  assert.equal(dailyCapForRates({ sent: 40, delivered: 0, bounced: 0, complained: 0 }), 50);
  assert.equal(dailyCapForRates({ sent: 40, delivered: 40, bounced: 0, complained: 0 }), 100);
});

test('only role campaigns create sales leads from a click', () => {
  assert.equal(isRoleCampaignKey('realtors'), true);
  assert.equal(isRoleCampaignKey('clients'), true);
  assert.equal(isRoleCampaignKey('trial_ending'), false);
  assert.equal(isRoleCampaignKey('subscription_renewal'), false);
});

test('placeholder campaign notes are not read to the caller', () => {
  assert.equal(salesCallerNote({ company_name: 'Campaign contact', message: 'Imported from a campaign list.', city: 'Toronto' }), 'Toronto');
  assert.equal(salesCallerNote({ company_name: 'North Team', message: 'Need a demo', city: '' }), 'North Team. Need a demo');
});

test('saved extra stages map back to the four agreed stages', () => {
  assert.equal(resolveAdminPipelineStage({ pipeline_stage: 'ready_to_call' }), 'new');
  assert.equal(resolveAdminPipelineStage({ pipeline_stage: 'meeting_qualified' }), 'ready');
  assert.equal(resolveAdminPipelineStage({ pipeline_stage: 'calling' }), 'calling');
});

test('call permission uses its own signed request token and wording', () => {
  const token = callRequestToken('aaaaaaaaaaaaaaaaaaaaaaaa');
  const data = readCampaignToken(token);
  assert.equal(data.kind, 'call_request');
  assert.equal(CALL_PERMISSION_WORDING.includes('AI assistant'), true);
  assert.equal(readCampaignToken(campaignToken({ kind: 'other', exp: Date.now() + 10000 }))?.kind, 'other');
});

test('Ravi introduces himself as Nesti’s AI assistant', () => {
  assert.match(spokenGreeting(), /Nesti’s AI assistant/);
});

test('legacy voice routes stay turned off and sales lead emails stay gone', async () => {
  const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const admin = await readFile(new URL('../routes/adminRoutes.js', import.meta.url), 'utf8');
  const chat = await readFile(new URL('../routes/proChatRoutes.js', import.meta.url), 'utf8');
  assert.match(app, /The old Twilio voice webhook is turned off/);
  assert.match(admin, /Text preview is turned off/);
  assert.match(admin, /Voice suggestions are turned off/);
  assert.match(chat, /The old text voice turn is turned off/);
  assert.doesNotMatch(admin, /sales-pipeline\/:id\/email/);
});

test('a signed Resend sample is accepted and a bad signature is rejected', () => {
  const previous = process.env.RESEND_WEBHOOK_SECRET;
  const secret = 'whsec_' + Buffer.from('nesti-resend-test-secret').toString('base64');
  process.env.RESEND_WEBHOOK_SECRET = secret;
  try {
    const raw = JSON.stringify({ type: 'email.delivered', data: { email_id: 'msg_1', to: ['pat@example.com'] } });
    const id = 'msg_test';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = 'v1,' + crypto.createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${id}.${timestamp}.${raw}`).digest('base64');
    const headers = (name) => ({ 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': signature }[name] || '');
    assert.equal(verifySignature(raw, { get: headers }), true);
    assert.equal(verifySignature(raw, { get: (name) => (name === 'svix-signature' ? 'v1,bad' : headers(name)) }), false);
  } finally {
    if (previous === undefined) delete process.env.RESEND_WEBHOOK_SECRET;
    else process.env.RESEND_WEBHOOK_SECRET = previous;
  }
});

test('calls need permission and a saved approval, and results are not guessed', async () => {
  const voice = await readFile(new URL('../services/proChat/twilioVoiceService.js', import.meta.url), 'utf8');
  const queue = await readFile(new URL('../services/admin/salesCallQueueService.js', import.meta.url), 'utf8');
  const sync = await readFile(new URL('../services/proChat/callResultSync.js', import.meta.url), 'utf8');
  const eligibility = await readFile(new URL('../services/campaign/campaignEligibility.js', import.meta.url), 'utf8');
  const ledger = await readFile(new URL('../services/campaign/campaignLedger.js', import.meta.url), 'utf8');
  assert.match(voice, /This is a test lead, so calls are turned off\./);
  assert.match(queue, /'call_queue.approved_by': \{ \$ne: null \}/);
  assert.match(queue, /limit = 1/);
  assert.doesNotMatch(queue, /inferOutcomeFromMinutes/);
  assert.doesNotMatch(queue, /\$inc: \{ 'call_queue.call_attempts': 1 \}/);
  assert.match(sync, /skipped: 'practice'/);
  assert.match(sync, /applied: 'dial_failed'/);
  assert.match(eligibility, /Engaged with a campaign email/);
  assert.match(ledger, /reason === 'unsubscribe'/);
});
