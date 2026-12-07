import { ParticipantKind, TrackKind } from '@livekit/rtc-node';
import ProfessionalCall from '../../models/ProfessionalCall.js';
import logger from '../../utils/logger.js';
import { callFailureMessage, logTwilioCallErrors } from '../../services/proChat/twilioErrorLog.js';
import { text } from './text.js';

export const ANSWER_WAIT_MS = 50_000;
const ENDED_STATUSES = ['hangup', 'disconnected', 'busy', 'failed', 'no-answer', 'canceled', 'cancelled'];

const DISCONNECT_NAMES = {
  11: 'USER_UNAVAILABLE',
  12: 'USER_REJECTED',
  13: 'SIP_TRUNK_FAILURE',
  14: 'CONNECTION_TIMEOUT',
  15: 'MEDIA_FAILURE',
};

const PLAIN_REASONS = {
  USER_UNAVAILABLE: 'the phone was not answered',
  USER_REJECTED: 'the phone declined the call or was busy',
  SIP_TRUNK_FAILURE: 'Twilio or the SIP trunk refused the call. A Twilio trial can only call verified numbers, and the country must be allowed in Twilio geo permissions',
  CONNECTION_TIMEOUT: 'the phone network did not answer in time',
  MEDIA_FAILURE: 'the phone audio could not connect',
};

export function isPhoneRoom(c) {
  if (c?.isTest) return false;
  return /^phone:/.test(text(c?.ctx?.room?.name || c?.call?.room_name));
}

function isPhoneLeg(participant) {
  return participant?.kind === ParticipantKind.SIP;
}

function phoneHasAudio(participant) {
  for (const publication of participant?.trackPublications?.values?.() || []) {
    const kind = publication?.kind ?? publication?.track?.kind;
    if (kind === TrackKind.KIND_AUDIO || kind === 'audio') return true;
  }
  return false;
}

function sawAnswer(phone, participant) {
  if (phone.answered || phone.status === 'active') return true;
  if (text(participant?.attributes?.['sip.callStatus']) === 'active') return true;
  return phoneHasAudio(participant);
}

export function phoneFailureReason(participant, fallback = 'the phone hung up before answering') {
  const raw = participant?.disconnectReason;
  const name = typeof raw === 'number' ? (DISCONNECT_NAMES[raw] || '') : text(raw);
  const plain = PLAIN_REASONS[name] || fallback;
  const sip = Object.entries(participant?.attributes || {})
    .filter(([key, value]) => key.startsWith('sip.') && !/phonenumber/i.test(key) && text(value))
    .map(([key, value]) => `${key}=${text(value)}`)
    .join(', ');
  return [plain, name && !PLAIN_REASONS[name] ? `reason ${name}` : '', sip].filter(Boolean).join('. ');
}

async function markAnswered(callId) {
  if (!callId) return;
  const now = new Date();
  await ProfessionalCall.updateOne(
    { _id: callId, status: { $in: ['connecting', 'ringing'] } },
    { $set: { status: 'active', started_at: now, transcription_started_at: now, transcription_status: 'active' } },
  ).catch((error) => logger.warn(`Phone call could not be marked answered (${error?.message || 'unknown error'})`, { call_id: callId }));
}

async function closeRecord(callId, phone) {
  if (!callId) return;
  const now = new Date();
  const fields = {
    status: 'ended',
    ended_at: now,
    active_thread_key: null,
    transcription_status: 'completed',
    minutes_status: phone.answered ? 'pending' : 'not_ready',
  };
  if (phone.failure) fields.transcription_error_message = phone.failure.slice(0, 500);
  if (phone.answered) {
    fields.started_at = { $ifNull: ['$started_at', now] };
    fields.transcription_started_at = { $ifNull: ['$transcription_started_at', now] };
  }
  await ProfessionalCall.updateOne(
    { _id: callId, status: { $in: ['connecting', 'ringing', 'active'] } },
    [{ $set: fields }],
  ).catch((error) => logger.warn(`Phone call record was not closed (${error?.message || 'unknown error'})`, { call_id: callId }));
}

async function saveFailure(callId, message) {
  if (!callId || !message) return;
  await ProfessionalCall.updateOne(
    { _id: callId },
    { $set: { transcription_error_message: message.slice(0, 500) } },
  ).catch((error) => logger.warn(`Phone call reason was not saved (${error?.message || 'unknown error'})`, { call_id: callId }));
}

export function watchPhoneCall(c) {
  const { ctx, callId } = c;
  const phone = { answered: false, failure: '', status: '', sid: '', reported: false, startedAt: Date.now() };
  const reportFailure = async (reason, outcome) => {
    if (phone.reported) return;
    phone.reported = true;
    phone.failure = reason;
    await closeRecord(callId, phone);
    done(outcome);
    try {
      const twilio = await logTwilioCallErrors({ since: phone.startedAt, callSid: phone.sid });
      const trial = (twilio.lines || []).find((line) => line.startsWith('Twilio error. Code:'));
      const note = (twilio.lines || []).find((line) => line.startsWith('Twilio error log.'));
      if (trial) {
        const twilioReason = callFailureMessage(trial);
        phone.failure = (/verified|trial account|geo permission|32100|21219|21216/i.test(reason) ? reason : `${twilioReason}. ${reason}`).slice(0, 500);
        await saveFailure(callId, phone.failure);
        logger.warn(trial, { call_id: callId });
      } else if (note) {
        logger.warn(note, { call_id: callId });
      } else {
        logger.warn(`Phone call failed. ${reason}`, { call_id: callId });
      }
    } catch (error) {
      logger.warn(`Twilio error log. The error list could not be read (${error?.message || 'unknown error'})`, { call_id: callId });
    }
  };
  c.phone = phone;
  let settle;
  const outcome = new Promise((resolve) => { settle = resolve; });
  const done = (value) => {
    if (!settle) return;
    const resolve = settle;
    settle = null;
    resolve(value);
  };
  const check = (participant) => {
    if (!isPhoneLeg(participant)) return;
    const status = text(participant.attributes?.['sip.callStatus']);
    const sid = text(participant.attributes?.['sip.twilio.callSid']);
    if (sid) phone.sid = sid;
    if (status && status !== phone.status) {
      phone.status = status;
      logger.info(`Phone call is ${status}`, { call_id: callId });
    }
    if (status === 'active' && !phone.answered) {
      phone.answered = true;
      void markAnswered(callId);
      done('answered');
      return;
    }
    if (ENDED_STATUSES.includes(status) && !phone.answered) {
      if (sawAnswer(phone, participant)) {
        phone.answered = true;
        done('hangup');
        void markAnswered(callId).then(() => { void c.finish?.('the phone hung up'); });
        return;
      }
      void reportFailure(phoneFailureReason(participant), 'gone');
    }
  };
  ctx.room?.on?.('participantConnected', check);
  ctx.room?.on?.('participantAttributesChanged', (_changed, participant) => check(participant));
  ctx.room?.on?.('participantDisconnected', (participant) => {
    if (!isPhoneLeg(participant)) return;
    if (phone.answered || sawAnswer(phone, participant)) {
      const first = !phone.answered;
      if (first) {
        phone.answered = true;
        done('hangup');
      }
      logger.info('The phone hung up', { call_id: callId });
      void (first ? markAnswered(callId) : Promise.resolve()).then(() => { void c.finish?.('the phone hung up'); });
      return;
    }
    void reportFailure(phoneFailureReason(participant), 'gone');
  });
  for (const participant of ctx.room?.remoteParticipants?.values?.() || []) check(participant);
  const timer = setTimeout(() => {
    if (phone.answered) return;
    void reportFailure(`the phone rang for ${Math.round(ANSWER_WAIT_MS / 1000)} seconds without an answer`, 'timeout');
  }, ANSWER_WAIT_MS);
  timer.unref?.();
  c.timers.push(timer);
  ctx.addShutdownCallback(() => closeRecord(callId, phone));
  return outcome;
}
