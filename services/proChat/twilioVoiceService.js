import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { AccessToken, SipClient, TrackSource } from 'livekit-server-sdk';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import LeadMatch from '../../models/LeadMatch.js';
import LeadProfile from '../../models/LeadProfile.js';
import ClientProfile from '../../models/ClientProfile.js';
import User from '../../models/User.js';
import EnterpriseInquiry from '../../models/EnterpriseInquiry.js';
import logger from '../../utils/logger.js';
import { fail, ok } from '../admin/adminCommon.js';
import { recordAdminAudit } from '../admin/adminAuditService.js';
import { CALL_PROVIDERS, phoneCallingReady, voiceAgentEnabled, voiceRecordingEnabled } from './callProviders.js';
import { isPrivateRecordingsConfigured } from '../media/r2Client.js';
import { emitMayaIncomingCall } from '../realtime/workspaceSocket.js';
import { ingestFinalTranscriptSegment } from './transcriptSegmentService.js';
import { handleVoiceGather } from './voiceAgentTurnService.js';
import { dispatchRaviAgent } from './raviAgentDispatchService.js';
import { normalizeE164, pickSalesPhone } from './voicePhone.js';
import { salesCallerFrom } from './voiceSalesBrief.js';
import ProfessionalProfile from '../../models/ProfessionalProfile.js';
import { TERMINAL_RETENTION_MS } from './callRegistryShared.js';
import { deleteLiveKitRoom } from './liveKitRoomService.js';

const ACTIVE_TTL_MS = 2 * 60 * 60 * 1000;
const PHONE_RING_SECONDS = 45;
const PHONE_DIAL_TIMEOUT_SECONDS = 60;
const PHONE_MAX_CALL_SECONDS = 20 * 60;
const PHONE_RING_DEADLINE_MS = 60 * 1000;
const EARLY_DIAL_MS = 8_000;

function text(value) {
  return String(value || '').trim();
}

function twilioConfig() {
  return {
    accountSid: text(process.env.TWILIO_ACCOUNT_SID),
    authToken: text(process.env.TWILIO_AUTH_TOKEN),
    from: text(process.env.TWILIO_FROM_NUMBER),
  };
}

export function twilioConfigured(config = twilioConfig()) {
  return Boolean(config.accountSid && config.authToken);
}

function sipStatus(status, fields) {
  const details = Object.entries(fields)
    .filter(([, value]) => text(value))
    .map(([label, value]) => `${label}: ${text(value)}`);
  return [`LiveKit SIP ${status}`, ...details].join('. ');
}

export async function confirmTwilioTrunk({ sip = null, trunkId = text(process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID) } = {}) {
  const id = text(trunkId);
  if (!id) return sipStatus('not connected', { Trunk: 'missing' });
  const host = liveKitHttpUrl();
  const apiKey = text(process.env.LIVEKIT_API_KEY);
  const apiSecret = text(process.env.LIVEKIT_API_SECRET);
  const client = sip || (host && apiKey && apiSecret
    ? new SipClient(host, apiKey, apiSecret, { requestTimeout: 20, failover: false })
    : null);
  if (!client) return sipStatus('not connected', { Configuration: 'missing' });
  let trunks;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      trunks = await client.listSipOutboundTrunk({ trunkIds: [id] });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      const reason = text(error?.message);
      if (attempt === 0 && /timeout|aborted/i.test(reason)) continue;
      break;
    }
  }
  if (lastError) {
    const reason = /timeout|aborted/i.test(text(lastError?.message))
      ? 'LiveKit did not answer in time'
      : text(lastError?.message) || 'LiveKit did not answer';
    return sipStatus('not connected', { Reason: reason });
  }
  const trunk = (trunks || []).find((item) => text(item?.sipTrunkId) === id);
  if (!trunk) return sipStatus('not connected', { Trunk: 'not found' });
  const address = text(trunk.address);
  const name = text(trunk.name) || 'unnamed';
  const numbers = Array.isArray(trunk.numbers) ? trunk.numbers.filter(Boolean).length : 0;
  const provider = /twilio/i.test(address) ? 'Twilio' : 'other';
  return sipStatus(provider === 'Twilio' && text(trunk.authUsername) ? 'connected' : 'not connected', {
    Trunk: name,
    Provider: provider,
    Address: address,
    Authentication: text(trunk.authUsername) ? 'saved' : 'missing',
    Numbers: String(numbers),
  });
}

export function agentVoice(value) {
  return value === 'female' ? 'female' : 'male';
}

export function spokenGreeting() {
  return 'Hi, I am Ravi, Nesti’s AI assistant, and I am glad we connected. People use Nesti to track the goal, plan the money, and get matched with the right professional. What are you hoping to get done?';
}

function xmlEscape(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildVoiceTwiml({ callId, say, done = false }) {
  const polly = 'Polly.Matthew';
  const message = xmlEscape(say || 'Hello, this is Ravi from Nesti. I can walk you through the tools and the plan that fits your work.');
  const action = `${text(process.env.TWILIO_WEBHOOK_BASE_URL).replace(/\/+$/, '')}/api/webhooks/twilio/gather?callId=${encodeURIComponent(callId)}`;
  const sayTag = `<Say voice="${polly}" language="en-US">${message}</Say>`;
  if (done) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${sayTag}<Hangup/></Response>`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${sayTag}<Gather input="speech" language="en-US" speechTimeout="auto" actionOnEmptyResult="true" action="${xmlEscape(action)}" method="POST"/></Response>`;
}

async function leadPhone(lead) {
  const profile = lead?.lead_profile_id
    ? await LeadProfile.findById(lead.lead_profile_id).select('identity.phone identity.canonical_phone').lean()
    : null;
  const inquirerId = lead?.compatibility_factors?.client_user_id;
  const inquirer = inquirerId
    ? await User.findById(inquirerId).select('phone').lean()
    : null;
  return text(profile?.identity?.phone || profile?.identity?.canonical_phone || inquirer?.phone);
}

async function clientPipelineLeadIds(userId) {
  if (!userId) return [];
  const leads = await LeadMatch.find({
    'compatibility_factors.client_user_id': userId,
    match_status: { $nin: ['converted', 'closed_lost'] },
  })
    .select('_id')
    .limit(20)
    .lean();
  return leads.map((lead) => String(lead._id));
}

async function askedNotToCall(targetType, targetId) {
  try {
    const found = await ProfessionalCall.exists({ voice_target_type: targetType, voice_target_id: String(targetId), 'voice_pipeline.do_not_call': true });
    if (found) return true;
    if (targetType !== 'sales') return false;
    const inquiry = await EnterpriseInquiry.findById(targetId).select('email phone voice_pipeline.do_not_call').lean();
    if (inquiry?.voice_pipeline?.do_not_call) return true;
    const match = [];
    if (text(inquiry?.email)) match.push({ email: new RegExp(`^\\s*${text(inquiry.email).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') });
    if (text(inquiry?.phone)) match.push({ phone: text(inquiry.phone) });
    if (!match.length) return false;
    return Boolean(await EnterpriseInquiry.exists({ $or: match, 'voice_pipeline.do_not_call': true }));
  } catch {
    return false;
  }
}

async function loadTarget({ targetType, targetId }) {
  if (targetType === 'lead') {
    const lead = await LeadMatch.findById(targetId).lean();
    if (!lead) return { error: fail(404, 'Lead not found') };
    return { lead, phone: await leadPhone(lead), leadIds: [String(lead._id)], label: 'lead' };
  }
  if (targetType === 'sales') {
    const inquiry = await EnterpriseInquiry.findById(targetId).lean();
    if (!inquiry) return { error: fail(404, 'Sales lead not found') };
    let user = inquiry.user_id ? await User.findById(inquiry.user_id).select('phone first_name last_name role email').lean() : null;
    if (!user && text(inquiry.email)) {
      user = await User.findOne({ email: text(inquiry.email).toLowerCase() }).collation({ locale: 'en', strength: 2 }).select('phone first_name last_name role email').lean();
    }
    const profile = user?._id
      ? await ProfessionalProfile.findOne({ user_id: user._id }).select('phone').lean()
      : null;
    const caller = salesCallerFrom(inquiry, user);
    return {
      phone: pickSalesPhone({
        inquiryPhone: inquiry.phone,
        profilePhone: profile?.phone,
        userPhone: user?.phone,
      }),
      leadIds: [],
      label: 'sales',
      role: caller.role,
    };
  }
  const client = await ClientProfile.findById(targetId).populate('user_id', 'phone first_name last_name email').lean();
  if (!client) return { error: fail(404, 'Client not found') };
  const userId = client.user_id?._id || client.user_id;
  return {
    client,
    phone: text(client.user_id?.phone),
    leadIds: await clientPipelineLeadIds(userId),
    label: 'client',
  };
}

function liveKitHttpUrl() {
  return text(process.env.LIVEKIT_URL).replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
}

function sipLabel(code, status) {
  const number = text(code);
  const name = text(status);
  if (!number && !name) return '';
  if (name && (name.length > 24 || /\d{5}/.test(name))) {
    return number ? ` (SIP ${number})` : '';
  }
  return ` (SIP ${[number, name].filter(Boolean).join(' ')})`;
}

function sipCodeReason(code) {
  const value = Number(code);
  if (value === 486 || value === 600 || value === 603) return 'Number busy';
  if (value === 480 || value === 408 || value === 487) return 'Phone rang but nobody answered';
  if (value === 404 || value === 484 || value === 604) return 'The number is not valid or does not exist';
  return '';
}

function isLiveKitTimeout(error, haystack, code) {
  const name = text(error?.name);
  return name === 'TimeoutError'
    || name === 'AbortError'
    || code === '23'
    || code === 'TIMEOUT_ERR'
    || /deadline[_ ]exceeded/i.test(haystack)
    || /aborted due to timeout/i.test(haystack)
    || /the operation was aborted/i.test(haystack);
}

export function explainPhoneFailure(error) {
  const message = text(error?.message);
  const code = text(error?.code);
  const httpStatus = error?.status || error?.statusCode || '';
  const sipCode = error?.sipStatusCode || error?.metadata?.sip_status_code || '';
  const sipStatus = text(error?.sipStatus || error?.metadata?.sip_status);
  const haystack = [message, code, sipStatus, JSON.stringify(error?.metadata || {})].join(' ').toLowerCase();
  const sipNote = sipLabel(sipCode, sipStatus);
  if (/21219|32100|verified caller|trial account can only call verified/.test(haystack)) {
    return `Number not verified on Twilio trial. Verify this number in the Twilio console, or upgrade the account.${sipNote}`.slice(0, 500);
  }
  if (/21216|geo permission|geographic permission/.test(haystack)) {
    return (/pakistan|\+92/.test(haystack) ? 'Pakistan calling not enabled' : 'This country is not enabled in Twilio geo permissions') + sipNote;
  }
  const sipReason = sipCodeReason(sipCode);
  if (sipReason) return `${sipReason}${sipNote}`.slice(0, 500);
  if (['401', '403', '407'].includes(text(sipCode))) {
    return `Twilio refused the call: check the trunk username and password, geo permissions, and that a trial account only calls verified numbers${sipNote}`.slice(0, 500);
  }
  if (isLiveKitTimeout(error, haystack, code)) {
    return "Couldn't reach LiveKit (network/timeout)";
  }
  if (/quota|credit|billing|free plan|plan limit|insufficient|limit reached|exceed/.test(haystack)) {
    return 'The LiveKit or Twilio plan limit blocked the call';
  }
  if (/unauth|forbidden|permission|invalid api/.test(haystack)) {
    return httpStatus ? `LiveKit refused the request (HTTP ${httpStatus})` : 'LiveKit refused the request';
  }
  if (sipCode) {
    return `Twilio refused the call: ${message || sipStatus || 'no reason was returned'}${sipNote}`.slice(0, 500);
  }
  return `Couldn't start the call: ${message || 'No reason was returned'}`.slice(0, 500);
}

function logPhoneFailure(reason) {
  logger.warn(`Phone call failed. ${text(reason) || 'No reason was returned'}`);
}

// Puts the phone on the same LiveKit room as a browser call, then Ravi joins it.
// The SIP trunk is created in the LiveKit console; this makes no Twilio API call.
export async function placePhoneCall({
  roomName,
  phone,
  callId,
  role,
  greeting,
  dispatch = dispatchRaviAgent,
  sip = null,
} = {}) {
  if (!phoneCallingReady()) return { ok: false, status: 503, message: 'Phone calling is not set up yet' };
  const destination = normalizeE164(phone);
  if (!destination) {
    logPhoneFailure('A destination phone number is required. The saved number is missing or not a full international number.');
    return { ok: false, status: 400, message: 'A destination phone number is required' };
  }
  const trunk = text(process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID);
  const host = liveKitHttpUrl();
  const apiKey = text(process.env.LIVEKIT_API_KEY);
  const apiSecret = text(process.env.LIVEKIT_API_SECRET);
  const client = sip || (host && apiKey && apiSecret ? new SipClient(host, apiKey, apiSecret, { failover: false }) : null);
  if (!client) return { ok: false, status: 503, message: 'LiveKit is not configured' };
  const sipCall = Promise.resolve().then(() => client.createSipParticipant(trunk, destination, roomName, {
    fromNumber: text(process.env.TWILIO_FROM_NUMBER) || undefined,
    participantIdentity: `phone:${destination}`,
    participantName: 'Caller',
    participantMetadata: JSON.stringify({ call_id: String(callId || '') }),
    playDialtone: false,
    waitUntilAnswered: true,
    ringingTimeout: PHONE_RING_SECONDS,
    maxCallDuration: PHONE_MAX_CALL_SECONDS,
    timeout: PHONE_DIAL_TIMEOUT_SECONDS,
    krispEnabled: true,
  }));
  const dialing = sipCall.then(async () => {
    try {
      const dispatched = await dispatch({ roomName, callId, role, greeting });
      if (!dispatched?.ok) return { ok: false, detail: dispatched?.message || 'Ravi could not join the call' };
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: explainPhoneFailure(error) };
    }
  }, (error) => ({ ok: false, detail: explainPhoneFailure(error) }));
  return { ok: true, dialing, answered: sipCall };
}

function earlyDialResult(dialing) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ pending: true });
    }, EARLY_DIAL_MS);
    timer.unref?.();
    Promise.resolve(dialing).then((result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result || { ok: true });
    }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, detail: 'The phone call could not be started' });
    });
  });
}

function unansweredReason(reason) {
  return /rang (for \d+ seconds )?without an answer|hung up before answering|was not answered/i.test(text(reason));
}

async function savePhoneCallResult(callId, reason) {
  const call = await ProfessionalCall.findById(callId).select('voice_target_type voice_target_id voice_outcome voice_practice').lean();
  if (!call || call.voice_target_type !== 'sales' || call.voice_practice || call.voice_outcome) return;
  const unanswered = unansweredReason(reason);
  const outcome = unanswered ? 'no_answer' : '';
  if (outcome) {
    await ProfessionalCall.updateOne(
      { _id: callId, voice_outcome: { $in: ['', null] } },
      { $set: { voice_outcome: outcome, voice_outcome_at: new Date(), voice_outcome_note: text(reason).slice(0, 240) } },
    );
  }
  const { syncCallResult } = await import('./callResultSync.js');
  await syncCallResult({
    callId,
    inquiryId: call.voice_target_id,
    outcome: unanswered ? 'no_answer' : 'dial_failed',
    note: reason,
  }).catch(() => {});
  // A Twilio trial limit that arrives after dialing pauses the whole call list.
  if (!unanswered && /trial|not verified|21219|32100/i.test(text(reason))) {
    await import('../admin/salesPipelineVersion.js').then((mod) => mod.setCallListPaused(text(reason).slice(0, 240) || 'Twilio trial limit')).catch(() => {});
  }
}

function watchPhoneDial({ callId, roomName, dialing, answered }) {
  const endUnanswered = async (reason) => {
    const message = text(reason).slice(0, 500);
    const ended = await ProfessionalCall.updateOne(
      { _id: callId, status: { $in: ['connecting', 'ringing'] } },
      { $set: { ...terminalVoiceUpdate({}), transcription_error_message: message } },
    ).then((result) => Boolean(result?.modifiedCount)).catch(() => false);
    if (ended) void savePhoneCallResult(callId, message);
    if (ended || !message) return ended;
    if (/rang (for \d+ seconds )?without an answer|hung up before answering|was not answered/i.test(message)) return false;
    await ProfessionalCall.updateOne(
      {
        _id: callId,
        status: 'ended',
        $or: [
          { transcription_error_message: { $in: [null, ''] } },
          { transcription_error_message: { $exists: false } },
          { transcription_error_message: /rang (for \d+ seconds )?without an answer|hung up before answering|was not answered/i },
        ],
      },
      { $set: { transcription_error_message: message } },
    ).catch(() => {});
    return false;
  };
  const deadline = setTimeout(() => {
    void endUnanswered('The phone rang without an answer').then((ended) => {
      if (ended) closeLiveKitRoomSoon(roomName);
    });
  }, PHONE_RING_DEADLINE_MS);
  deadline.unref?.();
  Promise.resolve(answered).then(() => clearTimeout(deadline), () => {});
  Promise.resolve(dialing).then((result) => {
    clearTimeout(deadline);
    if (result?.ok !== false) return;
    logPhoneFailure(result.detail);
    void endUnanswered(result.detail).then(() => closeLiveKitRoomSoon(roomName));
  });
}

export async function startAdminVoiceCall({
  actorUser,
  targetType,
  targetId,
  toPhone,
  transcriptionConsent,
  voice,
  dispatch,
  sip,
}) {
  if (!['lead', 'client', 'sales'].includes(targetType)) return fail(400, 'Invalid voice target');
  if (!phoneCallingReady()) {
    logPhoneFailure('Phone calling is not set up yet. The LiveKit outbound trunk id is missing.');
    return fail(503, 'Phone calling is not set up yet');
  }
  if (!voiceAgentEnabled()) {
    logPhoneFailure('Voice agent is disabled.');
    return fail(503, 'Voice agent is disabled');
  }
  const livekitUrl = text(process.env.LIVEKIT_URL);
  if (!livekitUrl || !text(process.env.LIVEKIT_API_KEY) || !text(process.env.LIVEKIT_API_SECRET)) {
    return fail(503, 'LiveKit is not configured');
  }
  const loaded = await loadTarget({ targetType, targetId });
  if (loaded.error) return loaded.error;
  if (await askedNotToCall(targetType, targetId)) return fail(409, 'This contact asked not to be called again');
  if (targetType === 'sales') {
    const inquiry = await EnterpriseInquiry.findById(targetId).lean();
    const { evaluateReadyToCallEligibility } = await import('../admin/salesCallQueueService.js');
    const gate = await evaluateReadyToCallEligibility(inquiry, { skipCooldown: true });
    const phoneBlocks = {
      do_not_call: 'This lead asked not to be called.',
      test_record: 'This is a test lead, so calls are turned off.',
      missing_phone: 'No phone number is saved for this lead.',
      closed_won: 'This lead already joined, so calls are turned off.',
      closed: 'This lead is closed, so calls are turned off.',
      paid_subscriber: 'This lead already has a subscription, so calls are turned off.',
    };
    if (!gate.eligible && phoneBlocks[gate.reason]) {
      return fail(409, phoneBlocks[gate.reason], { reason: gate.reason });
    }
    if (!inquiry?.call_permission?.allowed) {
      return fail(409, 'This lead has not given call permission, so the call cannot start.', { reason: 'missing_call_permission' });
    }
    await recordAdminAudit({
      actorUserId: actorUser?._id || actorUser?.id || null,
      action: 'sales.voice.phone_call',
      targetType: 'sales_lead',
      targetId: String(targetId),
      meta: {
        approved_by: String(actorUser?._id || actorUser?.id || ''),
        approved_at: new Date().toISOString(),
        consent_source: 'admin_click',
        transcription_consent: true,
        dispatched: Boolean(dispatch),
      },
    });
  }
  const destination = normalizeE164(toPhone) || normalizeE164(loaded.phone);
  if (!destination) {
    logPhoneFailure('A destination phone number is required. The saved number is missing or not a full international number.');
    return fail(400, 'A destination phone number is required');
  }

  const threadId = `admin-voice:${targetType}:${targetId}`;
  const olderPhoneRooms = await ProfessionalCall.find({
    thread_id: threadId,
    provider: CALL_PROVIDERS.LIVEKIT,
    status: { $in: ['connecting', 'ringing', 'active'] },
    room_name: /^phone:/,
  }).select('room_name').lean();
  await ProfessionalCall.updateMany(
    { thread_id: threadId, provider: CALL_PROVIDERS.LIVEKIT, status: { $in: ['connecting', 'ringing', 'active'] }, room_name: { $not: /^phone:/ } },
    { $set: { status: 'ended', ended_at: new Date(), active_thread_key: null } },
  );
  const phoneEndedAt = new Date();
  await ProfessionalCall.updateMany(
    {
      thread_id: threadId,
      provider: CALL_PROVIDERS.LIVEKIT,
      status: { $in: ['connecting', 'ringing', 'active'] },
      room_name: /^phone:/,
      $or: [{ started_at: { $ne: null } }, { transcription_started_at: { $ne: null } }],
    },
    { $set: { status: 'ended', ended_at: phoneEndedAt, active_thread_key: null, transcription_status: 'completed', minutes_status: 'pending' } },
  );
  await ProfessionalCall.updateMany(
    {
      thread_id: threadId,
      provider: CALL_PROVIDERS.LIVEKIT,
      status: { $in: ['connecting', 'ringing', 'active'] },
      room_name: /^phone:/,
    },
    { $set: { status: 'ended', ended_at: phoneEndedAt, active_thread_key: null, transcription_status: 'completed', minutes_status: 'not_ready' } },
  );
  for (const older of olderPhoneRooms || []) {
    if (older?.room_name) closeLiveKitRoomSoon(older.room_name);
  }
  const roomName = `phone:${targetType}:${targetId}:${randomUUID()}`;
  const actorId = String(actorUser?._id || actorUser?.id || '');
  const now = new Date();
  const call = await ProfessionalCall.create({
    room_name: roomName,
    thread_id: threadId,
    active_thread_key: `${threadId}:live`,
    caller_id: actorId || 'voice-agent',
    participant_ids: [actorId || 'voice-agent'],
    participant_states: [{
      user_id: actorId || 'voice-agent',
      status: 'joined',
      joined_at: now,
      transcription_consent: true,
      transcription_consented_at: now,
      transcription_consent_recorded_at: now,
      transcription_consent_version: '1',
    }],
    call_scope: 'direct',
    call_type: 'voice',
    provider: CALL_PROVIDERS.LIVEKIT,
    voice_target_type: targetType,
    voice_target_id: String(targetId),
    voice_to_phone: destination,
    voice_agent_voice: agentVoice(voice),
    voice_lead_ids: loaded.leadIds || [],
    transcription_policy_version: '1',
    transcription_status: 'pending',
    minutes_status: 'not_ready',
    recording_status: isPrivateRecordingsConfigured() ? 'pending' : 'not_requested',
    status: 'connecting',
    connecting_at: now,
    expires_at: new Date(Date.now() + ACTIVE_TTL_MS),
    delete_at: new Date(Date.now() + ACTIVE_TTL_MS + TERMINAL_RETENTION_MS),
  });
  const greeting = spokenGreeting();
  const placed = await placePhoneCall({
    roomName,
    phone: destination,
    callId: call._id,
    role: targetType === 'client' || targetType === 'lead' ? 'client' : (loaded.role || 'unknown'),
    greeting,
    dispatch,
    sip,
  });
  if (!placed.ok) {
    await ProfessionalCall.updateOne(
      { _id: call._id },
      { $set: { ...terminalVoiceUpdate(call), transcription_error_message: text(placed.detail || placed.message).slice(0, 500) } },
    );
    closeLiveKitRoomSoon(roomName);
    return fail(placed.status || 503, placed.message);
  }
  const early = await earlyDialResult(placed.dialing);
  if (early?.ok === false) {
    const reason = text(early.detail) || 'The phone call could not be started';
    logPhoneFailure(reason);
    await ProfessionalCall.updateOne(
      { _id: call._id, status: { $in: ['connecting', 'ringing'] } },
      { $set: { ...terminalVoiceUpdate(call), transcription_error_message: reason.slice(0, 500) } },
    );
    closeLiveKitRoomSoon(roomName);
    return fail(502, reason);
  }
  if (early?.pending) {
    await ProfessionalCall.updateOne(
      { _id: call._id, status: 'connecting' },
      { $set: { status: 'ringing', invited_at: new Date() } },
    );
    watchPhoneDial({ callId: call._id, roomName, dialing: placed.dialing, answered: placed.answered });
  } else {
    await ProfessionalCall.updateOne(
      { _id: call._id, status: { $in: ['connecting', 'ringing'] } },
      { $set: { status: 'active', started_at: new Date(), invited_at: new Date() } },
    );
  }
  if (targetType === 'sales' && early?.pending !== true) {
    await EnterpriseInquiry.updateOne(
      { _id: targetId, status: 'pending' },
      { $set: { status: 'contacted' } },
    );
  }
  await recordAdminAudit({
    actorUserId: actorId,
    action: 'voice.call.start',
    targetType: targetType === 'lead' ? 'LeadMatch' : targetType === 'sales' ? 'EnterpriseInquiry' : 'ClientProfile',
    targetId,
    meta: { call_id: String(call._id), provider: 'livekit', phone: true },
  });
  logger.info('Phone call started through Ravi', { call_id: String(call._id) });
  return ok({ call: { id: String(call._id), status: early?.pending ? 'ringing' : 'active', provider: 'livekit', to: destination }, phone: true });
}

export async function startAdminVoicePreview({ actorUser, targetType, targetId, voice }) {
  if (!voiceAgentEnabled()) return fail(503, 'Voice agent is disabled');
  if (!['lead', 'client', 'sales'].includes(targetType)) return fail(400, 'Invalid voice target');
  const loaded = await loadTarget({ targetType, targetId });
  if (loaded.error) return loaded.error;
  const roomName = `preview:${targetType}:${targetId}:${randomUUID()}`;
  const threadId = `admin-voice:${targetType}:${targetId}`;
  const actorId = String(actorUser?._id || actorUser?.id || '');
  const now = new Date();
  let call;
  try {
    call = await ProfessionalCall.create({
      room_name: roomName,
      thread_id: threadId,
      active_thread_key: `${threadId}:live`,
      caller_id: actorId || 'voice-agent',
      participant_ids: [actorId || 'voice-agent'],
      participant_states: [{
        user_id: actorId || 'voice-agent',
        status: 'joined',
        joined_at: now,
        transcription_consent: true,
        transcription_consented_at: now,
        transcription_consent_recorded_at: now,
        transcription_consent_version: '1',
      }],
      call_scope: 'direct',
      call_type: 'voice',
      provider: CALL_PROVIDERS.PREVIEW,
      voice_target_type: targetType,
      voice_target_id: String(targetId),
      voice_to_phone: loaded.phone || '',
    voice_lead_ids: loaded.leadIds || [],
    voice_agent_voice: agentVoice(voice),
    transcription_policy_version: '1',
    transcription_status: 'active',
    transcription_started_at: now,
    minutes_status: 'not_ready',
    recording_status: 'not_requested',
    status: 'active',
    started_at: now,
    connecting_at: now,
    expires_at: new Date(Date.now() + ACTIVE_TTL_MS),
    delete_at: new Date(Date.now() + ACTIVE_TTL_MS + TERMINAL_RETENTION_MS),
  });
  } catch (error) {
    if (error?.code === 11000) return fail(409, 'A call is already open for this person');
    throw error;
  }
  const greeting = spokenGreeting(call.voice_agent_voice);
  await ingestFinalTranscriptSegment({
    callId: call._id,
    segmentId: `agent-open-${call._id}`,
    speakerUserId: 'nesti-voice-agent',
    speakerName: 'Nesti Voice',
    text: greeting,
    provider: 'openai',
    providerEventId: `agent:${call._id}:open`,
    model: process.env.OPENAI_VOICE_AGENT_MODEL || 'gpt-4o-mini',
  });
  return ok({ call: { id: String(call._id), status: 'active', provider: 'preview' }, say: greeting });
}

export async function startAdminLiveKitVoice({ actorUser, targetType, targetId, voice }) {
  if (!voiceAgentEnabled()) return fail(503, 'Voice agent is disabled');
  const livekitUrl = text(process.env.LIVEKIT_URL);
  const apiKey = text(process.env.LIVEKIT_API_KEY);
  const apiSecret = text(process.env.LIVEKIT_API_SECRET);
  if (!livekitUrl || !apiKey || !apiSecret) return fail(503, 'LiveKit is not configured');
  if (!['lead', 'client', 'sales'].includes(targetType)) return fail(400, 'Invalid voice target');
  const loaded = await loadTarget({ targetType, targetId });
  if (loaded.error) return loaded.error;
  if (await askedNotToCall(targetType, targetId)) return fail(409, 'This contact asked not to be called again');
  const threadId = `admin-voice:${targetType}:${targetId}`;
  await ProfessionalCall.updateMany(
    { thread_id: threadId, provider: { $in: [CALL_PROVIDERS.PREVIEW, CALL_PROVIDERS.LIVEKIT] }, status: { $in: ['connecting', 'ringing', 'active'] } },
    { $set: { status: 'ended', ended_at: new Date(), active_thread_key: null, transcription_status: 'completed' } },
  );
  const roomName = `admin-voice:${targetType}:${targetId}:${randomUUID()}`;
  const actorId = String(actorUser?._id || actorUser?.id || 'admin');
  const now = new Date();
  const call = await ProfessionalCall.create({
    room_name: roomName,
    thread_id: threadId,
    active_thread_key: `${threadId}:live`,
    caller_id: actorId,
    participant_ids: [actorId],
    participant_states: [{
      user_id: actorId,
      status: 'joined',
      joined_at: now,
      transcription_consent: true,
      transcription_consented_at: now,
      transcription_consent_recorded_at: now,
      transcription_consent_version: '1',
    }],
    call_scope: 'direct',
    call_type: 'voice',
    provider: CALL_PROVIDERS.LIVEKIT,
    voice_target_type: targetType,
    voice_target_id: String(targetId),
    voice_practice: targetType === 'sales',
    voice_to_phone: loaded.phone || '',
    voice_lead_ids: loaded.leadIds || [],
    voice_agent_voice: agentVoice(voice),
    transcription_policy_version: '1',
    transcription_status: 'active',
    transcription_started_at: now,
    minutes_status: 'not_ready',
    recording_status: isPrivateRecordingsConfigured() ? 'pending' : 'not_requested',
    status: 'connecting',
    connecting_at: now,
    expires_at: new Date(Date.now() + ACTIVE_TTL_MS),
    delete_at: new Date(Date.now() + ACTIVE_TTL_MS + TERMINAL_RETENTION_MS),
  });
  const greeting = spokenGreeting();
  const dispatched = await dispatchRaviAgent({
    roomName,
    callId: call._id,
    role: targetType === 'client' || targetType === 'lead' ? 'client' : (loaded.role || 'unknown'),
    greeting,
  });
  if (!dispatched.ok) {
    await ProfessionalCall.updateOne(
      { _id: call._id },
      { $set: { status: 'ended', ended_at: new Date(), active_thread_key: null, transcription_error_message: dispatched.message } },
    );
    closeLiveKitRoomSoon(roomName);
    return fail(503, dispatched.message);
  }
  const token = new AccessToken(apiKey, apiSecret, { identity: actorId, ttl: 60 * 30 });
  token.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: true,
    canSubscribe: true,
    canPublishSources: [TrackSource.MICROPHONE],
  });
  const clientUserId = String(loaded.client?.user_id?._id || loaded.client?.user_id || '');
  let ringing = false;
  if (targetType === 'client' && clientUserId) {
    const clientToken = new AccessToken(apiKey, apiSecret, { identity: `client:${clientUserId}`, ttl: 60 * 30 });
    clientToken.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: [TrackSource.MICROPHONE],
    });
    ringing = emitMayaIncomingCall(clientUserId, {
      call_id: String(call._id),
      url: livekitUrl,
      token: await clientToken.toJwt(),
      say: greeting,
      agent_name: 'Ravi',
    });
  }
  const nextStatus = ringing ? 'ringing' : 'active';
  await ProfessionalCall.updateOne(
    { _id: call._id, status: 'connecting' },
    { $set: nextStatus === 'active' ? { status: 'active', started_at: new Date() } : { status: 'ringing', invited_at: new Date() } },
  );
  return ok({
    call: { id: String(call._id), status: nextStatus, provider: 'livekit' },
    url: livekitUrl,
    token: ringing ? '' : await token.toJwt(),
    say: greeting,
    agent_name: 'Ravi',
    ringing,
    offline: Boolean(targetType === 'client' && clientUserId && !ringing),
  });
}

// Admin browser test call: no lead/client target, no phone, no recording.
export async function startAdminTestVoice({ actorUser, role, overrides }) {
  if (!voiceAgentEnabled()) return fail(503, 'Voice agent is disabled');
  const livekitUrl = text(process.env.LIVEKIT_URL);
  const apiKey = text(process.env.LIVEKIT_API_KEY);
  const apiSecret = text(process.env.LIVEKIT_API_SECRET);
  if (!livekitUrl || !apiKey || !apiSecret) return fail(503, 'LiveKit is not configured');
  const actorId = String(actorUser?._id || actorUser?.id || 'admin');
  const threadId = `admin-voice:test:${actorId}`;
  const openFilter = { thread_id: threadId, provider: CALL_PROVIDERS.LIVEKIT, status: { $in: ['connecting', 'ringing', 'active'] } };
  const roomName = `admin-voice:test:${actorId}:${randomUUID()}`;
  const now = new Date();
  const callId = new mongoose.Types.ObjectId();
  const token = new AccessToken(apiKey, apiSecret, { identity: actorId, ttl: 60 * 30 });
  token.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: true,
    canSubscribe: true,
    canPublishSources: [TrackSource.MICROPHONE],
  });
  const jwt = await token.toJwt();
  const saved = (async () => {
    try {
      const stale = await ProfessionalCall.find(openFilter).select('room_name').lean();
      if (stale.length) {
        await ProfessionalCall.updateMany(
          openFilter,
          { $set: { status: 'ended', ended_at: new Date(), active_thread_key: null, transcription_status: 'completed' } },
        );
        for (const row of stale) closeLiveKitRoomSoon(row.room_name);
      }
      await ProfessionalCall.create({
        _id: callId,
        room_name: roomName,
        thread_id: threadId,
        active_thread_key: `${threadId}:live`,
        caller_id: actorId,
        participant_ids: [actorId],
        participant_states: [{
          user_id: actorId,
          status: 'joined',
          joined_at: now,
          transcription_consent: true,
          transcription_consented_at: now,
          transcription_consent_recorded_at: now,
          transcription_consent_version: '1',
        }],
        call_scope: 'direct',
        call_type: 'voice',
        provider: CALL_PROVIDERS.LIVEKIT,
        voice_target_type: 'test',
        voice_target_id: '',
        voice_agent_voice: text(overrides?.voice),
        transcription_policy_version: '1',
        transcription_status: 'active',
        transcription_started_at: now,
        minutes_status: 'not_ready',
        recording_status: 'not_requested',
        status: 'active',
        connecting_at: now,
        started_at: now,
        expires_at: new Date(Date.now() + ACTIVE_TTL_MS),
        delete_at: new Date(Date.now() + ACTIVE_TTL_MS + TERMINAL_RETENTION_MS),
      });
    } catch (error) {
      logger.warn('Test call save failed', { call_id: String(callId), message: error?.message });
    }
  })();
  const dispatched = await dispatchRaviAgent({
    roomName,
    callId,
    role,
    greeting: spokenGreeting(),
    test: overrides || {},
  });
  if (!dispatched.ok || !dispatched.dispatchId) {
    await saved;
    await ProfessionalCall.updateOne(
      { _id: callId },
      { $set: { status: 'ended', ended_at: new Date(), active_thread_key: null, transcription_error_message: dispatched.message || 'Ravi could not join the call.' } },
    ).catch(() => {});
    closeLiveKitRoomSoon(roomName);
    logger.warn('Test call dispatch failed', { call_id: String(callId), message: dispatched.message });
    return fail(503, dispatched.message || 'Ravi could not join the call.');
  }
  Promise.resolve().then(() => recordAdminAudit({
    actorUserId: actorUser?._id,
    action: 'voice.test.start',
    targetType: 'ProfessionalCall',
    targetId: String(callId),
    meta: { role, engine: text(overrides?.voice_engine) },
  })).catch((error) => logger.warn('Test call audit failed', { call_id: String(callId), message: error?.message }));
  return ok({
    call: { id: String(callId), status: 'active', provider: 'livekit' },
    url: livekitUrl,
    token: jwt,
    agent_name: 'Ravi',
  });
}

async function clientOwnsCall(userId, call) {
  const profile = await ClientProfile.findById(call.voice_target_id).select('user_id').lean();
  const owner = String(profile?.user_id?._id || profile?.user_id || '');
  return Boolean(owner) && owner === String(userId || '');
}

async function closeClientCall(callId, status) {
  await ProfessionalCall.updateOne(
    { _id: callId, status: { $in: ['connecting', 'ringing', 'active'] } },
    { $set: { status, ended_at: new Date(), active_thread_key: null, transcription_status: 'completed' } },
  );
}

export async function answerClientRaviCall({ userId, callId }) {
  const call = await ProfessionalCall.findById(callId).select('provider status voice_target_type voice_target_id').lean();
  if (!call || call.provider !== CALL_PROVIDERS.LIVEKIT || call.voice_target_type !== 'client') return fail(404, 'Call not found');
  if (!(await clientOwnsCall(userId, call))) return fail(403, 'This call is for another client');
  if (['ended', 'expired', 'declined'].includes(call.status)) return fail(400, 'This call has ended');
  await ProfessionalCall.updateOne(
    { _id: callId, status: { $in: ['connecting', 'ringing', 'active'] } },
    { $set: { status: 'active', started_at: new Date() } },
  );
  return ok({ call: { id: String(callId), status: 'active' } });
}

export async function declineClientRaviCall({ userId, callId }) {
  const call = await ProfessionalCall.findById(callId).select('provider status voice_target_type voice_target_id').lean();
  if (!call || call.provider !== CALL_PROVIDERS.LIVEKIT || call.voice_target_type !== 'client') return fail(404, 'Call not found');
  if (!(await clientOwnsCall(userId, call))) return fail(403, 'This call is for another client');
  await closeClientCall(callId, 'declined');
  return ok({ call: { id: String(callId), status: 'declined' } });
}

export async function endClientRaviCall({ userId, callId }) {
  const call = await ProfessionalCall.findById(callId).select('provider status voice_target_type voice_target_id').lean();
  if (!call || call.provider !== CALL_PROVIDERS.LIVEKIT || call.voice_target_type !== 'client') return fail(404, 'Call not found');
  if (!(await clientOwnsCall(userId, call))) return fail(403, 'This call is for another client');
  await closeClientCall(callId, 'ended');
  return ok({ call: { id: String(callId), status: 'ended' } });
}

export async function clientMayaTurn({ userId, callId, text: spoken }) {
  const call = await ProfessionalCall.findById(callId).select('provider status voice_target_type voice_target_id').lean();
  if (!call || call.provider !== CALL_PROVIDERS.LIVEKIT || call.voice_target_type !== 'client') {
    return fail(404, 'Call not found');
  }
  const profile = await ClientProfile.findById(call.voice_target_id).select('user_id').lean();
  const owner = String(profile?.user_id?._id || profile?.user_id || '');
  if (!owner || owner !== String(userId || '')) return fail(403, 'This call is for another client');
  if (call.status === 'ended') return fail(400, 'This call has ended');
  const reply = await handleVoiceGather({ callId, speechResult: spoken });
  return ok({ say: reply.say, audio: reply.audio || '', done: Boolean(reply.done) });
}

export async function sendAdminVoicePreviewTurn({ callId, text: spoken }) {
  const call = await ProfessionalCall.findById(callId).select('provider status').lean();
  if (!call || (call.provider !== CALL_PROVIDERS.PREVIEW && call.provider !== CALL_PROVIDERS.LIVEKIT)) {
    return fail(404, 'Preview call not found');
  }
  if (call.status === 'ended') return fail(400, 'This test has ended');
  const reply = await handleVoiceGather({ callId, speechResult: spoken });
  return ok({ say: reply.say, audio: reply.audio || '', done: Boolean(reply.done) });
}

function closeLiveKitRoomSoon(roomName) {
  if (!text(roomName) || !text(process.env.LIVEKIT_URL) || process.env.NODE_ENV === 'test') return;
  void deleteLiveKitRoom(roomName).catch(() => {});
}

export async function stopAdminVoiceCall({ actorUser, callId, fetchImpl = fetch }) {
  const call = await ProfessionalCall.findById(callId);
  if (!call || ![CALL_PROVIDERS.TWILIO, CALL_PROVIDERS.PREVIEW, CALL_PROVIDERS.LIVEKIT].includes(call.provider)) {
    return fail(404, 'Voice call not found');
  }
  const config = twilioConfig();
  if (call.provider === CALL_PROVIDERS.TWILIO && call.provider_call_sid && twilioConfigured(config)) {
    const body = new URLSearchParams({ Status: 'completed' });
    await fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls/${call.provider_call_sid}.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      },
    ).catch((error) => logger.warn('Twilio hangup failed', { message: error?.message }));
  }
  // Deleting the room disconnects Ravi, which ends its job right away.
  if (call.provider === CALL_PROVIDERS.LIVEKIT) closeLiveKitRoomSoon(call.room_name);
  const ended = terminalVoiceUpdate(call);
  call.status = ended.status;
  call.ended_at = ended.ended_at;
  call.ended_by_id = String(actorUser?._id || '');
  call.active_thread_key = null;
  call.transcription_status = ended.transcription_status;
  call.minutes_status = ended.minutes_status;
  await call.save();
  await recordAdminAudit({
    actorUserId: actorUser?._id,
    action: 'voice.call.stop',
    targetType: 'ProfessionalCall',
    targetId: callId,
  });
  return ok({ call: { id: String(call._id), status: 'ended' } });
}

const STATUS_RANK = { connecting: 1, ringing: 2, active: 3, ended: 4 };

export function terminalVoiceUpdate(call, endedAt = new Date()) {
  const started = Boolean(call?.started_at || call?.transcription_started_at);
  return {
    status: 'ended',
    ended_at: call?.ended_at || endedAt,
    active_thread_key: null,
    transcription_status: 'completed',
    minutes_status: started ? 'pending' : 'not_ready',
  };
}

export function shouldAdvanceCallStatus(current, next) {
  return (STATUS_RANK[next] || 0) >= (STATUS_RANK[current] || 0);
}

export function mapTwilioStatus(status) {
  const value = text(status).toLowerCase();
  if (['queued', 'initiated'].includes(value)) return 'connecting';
  if (value === 'ringing') return 'ringing';
  if (['in-progress', 'answered'].includes(value)) return 'active';
  if (['busy', 'no-answer', 'canceled', 'cancelled', 'failed'].includes(value)) return 'ended';
  if (value === 'completed') return 'ended';
  return '';
}
