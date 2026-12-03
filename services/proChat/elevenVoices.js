function text(value) {
  return String(value ?? '').trim();
}

export const SARAH_LIBRARY_VOICE = 'EXAVITQu4vr4xnSDxMaL';

export function sarahVoiceId(env = process.env) {
  const value = text(env.ELEVENLABS_SARAH_VOICE_ID);
  return /^[A-Za-z0-9]{20}$/.test(value) ? value : SARAH_LIBRARY_VOICE;
}

// A saved Sarah pick follows ELEVENLABS_SARAH_VOICE_ID. Any other saved id is left as-is.
export function resolveElevenVoice(saved, env = process.env) {
  const voice = text(saved);
  const sarah = sarahVoiceId(env);
  if (voice === SARAH_LIBRARY_VOICE || voice === sarah) return sarah;
  return voice;
}
