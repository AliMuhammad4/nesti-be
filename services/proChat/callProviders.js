export const CALL_PROVIDERS = Object.freeze({
  LIVEKIT: 'livekit',
  TWILIO: 'twilio',
  PREVIEW: 'preview',
});

export const RECORDING_STATUSES = Object.freeze([
  'not_requested',
  'pending',
  'processing',
  'ready',
  'failed',
  'expired',
]);

export function isTwilioCall(call) {
  return String(call?.provider || '') === CALL_PROVIDERS.TWILIO;
}

export function flagEnabled(name, defaultValue = false) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return defaultValue;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return defaultValue;
}

export function voiceAgentEnabled() {
  return flagEnabled('VOICE_AGENT_ENABLED', false);
}

export function twilioVoiceEnabled() {
  return flagEnabled('TWILIO_VOICE_ENABLED', false) && voiceAgentEnabled();
}

// A phone call needs a LiveKit outbound SIP trunk. Twilio itself is wired in
// the LiveKit console; this flag is true once that trunk id is in the env.
export function phoneCallingReady() {
  return Boolean(String(process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID || '').trim());
}

export function voiceRecordingEnabled() {
  return flagEnabled('VOICE_RECORDING_R2_ENABLED', false) && twilioVoiceEnabled();
}

export function voiceAgentAutocommitEnabled() {
  return flagEnabled('VOICE_AGENT_AUTOCOMMIT', false);
}
