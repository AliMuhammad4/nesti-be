import { callLanguageNote, languageCue } from '../../services/proChat/callLanguage.js';
import { SARAH_LIBRARY_VOICE, sarahVoiceId } from '../../services/proChat/elevenVoices.js';
import { callLanguagePriceNote, declinedPlansNote, liveSalesInstructions, pitchedPlanNote } from '../../services/proChat/voiceSalesBrief.js';
import { elevenLabsCanSay, elevenLabsOptions, RaviVoice } from '../raviVoiceTts.js';
import logger from '../../utils/logger.js';

export function voiceGender(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'female' || raw === 'male' || raw === 'auto') return raw;
  return 'auto';
}

export function usesFeminineVoice(voiceId, gender = 'auto') {
  const choice = voiceGender(gender);
  if (choice === 'female') return true;
  if (choice === 'male') return false;
  return voiceId === SARAH_LIBRARY_VOICE || voiceId === sarahVoiceId();
}

export function femaleVoiceNote(female, code) {
  if (!female || (code !== 'ur' && code !== 'pa')) return '';
  return ' You are a woman. Every first-person verb about yourself is feminine: Urdu کرتی ہوں، سکتی ہوں، بتاتی ہوں، رہی ہوں، سمجھی، گئی، چکی ہوں; Shahmukhi Punjabi کردی ہاں، سکدی ہاں، رہی ہاں، سمجھی، گئی; Gurmukhi Punjabi ਕਰਦੀ ਹਾਂ, ਸਕਦੀ ਹਾਂ, ਰਹੀ ਹਾਂ. Address the caller as before (سکتے ہیں، سکدے او). Never use masculine forms about yourself such as کرتا ہوں، سکتا ہوں، رہا ہوں، سمجھا، کردا ہاں، سکدا ہاں، ਕਰਦਾ ਹਾਂ.';
}

function scriptLock(c) {
  if (c.callLanguage !== 'pa' || !c.punjabiScript) return '';
  const name = c.punjabiScript === 'gurmukhi' ? 'Gurmukhi' : 'Shahmukhi';
  return ` Keep Punjabi in ${name} for the rest of this call.`;
}

export function attachCallBrief(c) {
  const { session, callId, mode, role, caller, settings } = c;
  c.voiceCan = (code) => {
    if (session.tts instanceof RaviVoice) return elevenLabsCanSay(code);
    return session.tts ? code === 'en' : true;
  };
  c.femaleVoice = session.tts instanceof RaviVoice && usesFeminineVoice(
    elevenLabsOptions({ voiceId: c.pickedVoice }).voiceId,
    c.tuned?.voice_gender ?? c.settings?.voice_gender,
  );
  c.languageNow = () => `${languageCue(c.callLanguage, mode, c.voiceCan, c.femaleVoice)}${femaleVoiceNote(c.femaleVoice, c.callLanguage)}${scriptLock(c)}`;
  c.switchVoice = (code) => {
    if (!(session.tts instanceof RaviVoice) || code === c.voiceLanguage) return;
    try {
      session.tts.speakLanguage(code);
      c.voiceLanguage = code;
      if (c.debugOn) logger.info(`Ravi voice language ${code} model=${session.tts.model}`, { call_id: callId });
    } catch (error) {
      logger.warn('Ravi voice language change failed', { call_id: callId, language: code, message: error?.message });
    }
  };
  c.instructionsFor = () => liveSalesInstructions({ role, caller, settings });
  c.baseInstructions = c.instructionsFor();
  c.stateNote = '';
  c.refreshCallState = () => {
    const englishHold = c.callLanguage === 'en' && c.spokeOtherLanguage
      ? 'Call state: the call language is English. Reply in English.'
      : '';
    const notes = [
      c.callLanguage !== 'en'
        ? `${callLanguageNote(c.callLanguage, mode, c.voiceCan, c.femaleVoice)}${femaleVoiceNote(c.femaleVoice, c.callLanguage)}${scriptLock(c)}`
        : englishHold,
      callLanguagePriceNote(role, c.callLanguage),
      c.declines ? declinedPlansNote(c.declines) : c.pitched ? pitchedPlanNote() : '',
    ].filter(Boolean);
    c.stateNote = notes.join(' ');
  };
  c.noteDecline = () => {
    if (c.lastDeclineTurn === c.callerTurn) return;
    c.lastDeclineTurn = c.callerTurn;
    c.declines += 1;
    c.instructionsStale = true;
  };
}
