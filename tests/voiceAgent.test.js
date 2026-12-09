import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { computeTwilioSignature, verifyTwilioSignature } from '../services/proChat/twilioSignature.js';
import { normalizeSuggestions } from '../services/proChat/voiceAgentTurnService.js';
import { chooseCallRecording, recordingIdempotencyKey } from '../services/proChat/recordingIngestionService.js';
import { buildRecordingObjectKey } from '../services/media/r2Client.js';
import { flagEnabled, voiceAgentAutocommitEnabled } from '../services/proChat/callProviders.js';
import { mapTwilioStatus, buildVoiceTwiml, confirmTwilioTrunk, explainPhoneFailure, placePhoneCall, shouldAdvanceCallStatus, startAdminVoiceCall, terminalVoiceUpdate } from '../services/proChat/twilioVoiceService.js';
import { normalizeE164, pickSalesPhone } from '../services/proChat/voicePhone.js';
import { subscriptionPitchFacts, raviSalesInstructions } from '../services/proChat/voiceAgentTurnService.js';
import { callRole, composeGuide, correctBrandHearing, isPlanDecline, liveSalesInstructions, parseGuide, salesCallerName, salesCallerRole, SERVICE_SEEDS, serviceLine, speakAmount } from '../services/proChat/voiceSalesBrief.js';
import { EventEmitter } from 'node:events';
import { RaviVoice, scriptElevenLabsOptions } from '../workers/raviVoiceTts.js';
import { resolveElevenVoice, sarahVoiceId } from '../services/proChat/elevenVoices.js';
import { beginDialogueSend, dialogueHello, dialogueSocketUrl, DialogueTts, finishDialogueSends, finishDialogueText, noteDialogueFinal, queueDialogueSends, stopDialogueTurn, takeReadySentences } from '../workers/ravi/dialogueTts.js';
import { createLanguageTracker, hintedLanguage, languageCue, punjabiScriptOf, stepPunjabiScript } from '../services/proChat/callLanguage.js';
import { dropLine, goodbyeLine, missedLine, quietLine } from '../workers/ravi/lines.js';
import { isEchoFragment, isPhantomTurn } from '../services/proChat/callerTurnFilter.js';
import { applyHeardLanguage } from '../workers/ravi/callerTurns.js';
import { femaleVoiceNote, usesFeminineVoice } from '../workers/ravi/callBrief.js';
import { shouldForceReply } from '../workers/ravi/replyWatchdog.js';
import { callEndpointing, HEARING_MODEL, hearingPrompt } from '../workers/ravi/session.js';
import { voiceRoomMinHumans, canReactivateVoiceCall } from '../services/proChat/raviAgentConstants.js';

test('twilio signature rejects tampering and accepts the canonical payload', () => {
  const params = { CallSid: 'CA1', RecordingSid: 'RE1' };
  const url = 'https://example.com/api/webhooks/twilio/recording';
  const signature = computeTwilioSignature('token', url, params);
  assert.equal(verifyTwilioSignature({ authToken: 'token', signature, url, params }), true);
  assert.equal(
    verifyTwilioSignature({ authToken: 'token', signature, url, params: { ...params, CallSid: 'CA2' } }),
    false,
  );
});

test('voice suggestions stay on the allowlist for the target type', () => {
  const items = normalizeSuggestions(
    [
      { action: 'lead.patch', payload: { match_status: 'nurturing' }, confidence: 0.8, rationale: 'follow up' },
      { action: 'delete.everything', payload: {}, confidence: 1 },
      { action: 'client.patch', payload: { home_goal: 'buy' }, confidence: 0.4 },
    ],
    { callId: 'call-1', targetType: 'lead', targetId: 'lead-1' },
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].action, 'lead.patch');
  const clientItems = normalizeSuggestions(
    [{ action: 'lead.patch', payload: { lead_id: 'lead-9', match_status: 'nurturing' }, confidence: 0.7, rationale: 'booked' }],
    { callId: 'call-2', targetType: 'client', targetId: 'client-1', leadIds: ['lead-9'] },
  );
  assert.equal(clientItems[0].target_id, 'lead-9');
  assert.equal(clientItems[0].target_type, 'lead');
});

test('recording keys are private and deterministic', () => {
  const key = buildRecordingObjectKey({
    callId: 'call 1',
    recordingSid: 'RE123',
    now: new Date('2026-09-24T00:00:00Z'),
  });
  assert.equal(key, 'voice-recordings/2026/09/call_1/RE123.mp3');
  assert.equal(recordingIdempotencyKey('RE123'), 'twilio-recording:RE123');
  assert.doesNotMatch(key, /^https?:/);
});

test('Sarah on a call uses ELEVENLABS_SARAH_VOICE_ID', () => {
  const env = { ELEVENLABS_SARAH_VOICE_ID: 'EXAVITQu4vr4xnSDxMaL' };
  assert.equal(sarahVoiceId(env), 'EXAVITQu4vr4xnSDxMaL');
  assert.equal(resolveElevenVoice('EXAVITQu4vr4xnSDxMaL', env), 'EXAVITQu4vr4xnSDxMaL');
  assert.equal(resolveElevenVoice('cjVigY5qzO86Huf0OWal', env), 'cjVigY5qzO86Huf0OWal');
  assert.equal(sarahVoiceId({ ELEVENLABS_SARAH_VOICE_ID: 'not-a-voice' }), 'EXAVITQu4vr4xnSDxMaL');
});

test('a call keeps one recording when the browser and the server both save it', () => {
  const browser = { _id: 'a', ingest_status: 'ready', r2_key: 'a.webm', duration_seconds: 108, bytes: 100, createdAt: '2026-11-30T14:36:45Z' };
  const server = { _id: 'b', ingest_status: 'ready', r2_key: 'b.ogg', duration_seconds: 107, bytes: 400, createdAt: '2026-11-30T14:36:57Z' };
  const chosen = chooseCallRecording([browser, server]);
  assert.equal(chosen.length, 1);
  assert.equal(chosen[0]._id, 'a');
  assert.deepEqual(chooseCallRecording([server]), [server]);
});

test('feature flags default autocommit off', () => {
  const previous = process.env.VOICE_AGENT_AUTOCOMMIT;
  delete process.env.VOICE_AGENT_AUTOCOMMIT;
  assert.equal(voiceAgentAutocommitEnabled(), false);
  process.env.VOICE_AGENT_AUTOCOMMIT = 'true';
  assert.equal(flagEnabled('VOICE_AGENT_AUTOCOMMIT'), true);
  if (previous === undefined) delete process.env.VOICE_AGENT_AUTOCOMMIT;
  else process.env.VOICE_AGENT_AUTOCOMMIT = previous;
});

test('twilio status mapping and twiml stay inside the existing call lifecycle', () => {
  assert.equal(mapTwilioStatus('in-progress'), 'active');
  assert.equal(mapTwilioStatus('completed'), 'ended');
  const twiml = buildVoiceTwiml({ callId: 'abc', say: 'Hello & welcome' });
  assert.match(twiml, /Hello &amp; welcome/);
  assert.match(twiml, /Gather input="speech"/);
  assert.match(twiml, /voice="Polly\.Matthew"/);
  assert.match(twiml, /actionOnEmptyResult="true"/);
  assert.equal(shouldAdvanceCallStatus('active', 'ringing'), false);
  assert.equal(shouldAdvanceCallStatus('ringing', 'ended'), true);
  assert.equal(terminalVoiceUpdate({}).minutes_status, 'not_ready');
  assert.equal(terminalVoiceUpdate({ started_at: new Date() }).minutes_status, 'pending');
});

test('sales phones come from inquiry, professional profile, then user', () => {
  assert.equal(normalizeE164('(416) 555-0199'), '+14165550199');
  assert.equal(normalizeE164('not-a-phone'), '');
  assert.equal(pickSalesPhone({ inquiryPhone: '', profilePhone: '4165550100', userPhone: '+14165550101' }), '+14165550100');
  assert.match(subscriptionPitchFacts('client'), /\$29\.99/);
  assert.match(subscriptionPitchFacts('agent'), /\$200/);
});

test('admin and webhook entry points are wired', async () => {
  const [appSource, routes, server] = await Promise.all([
    readFile(new URL('../app.js', import.meta.url), 'utf8'),
    readFile(new URL('../routes/adminRoutes.js', import.meta.url), 'utf8'),
    readFile(new URL('../server.js', import.meta.url), 'utf8'),
  ]);
  assert.match(appSource, /\/api\/webhooks\/twilio/);
  assert.match(appSource, /express\.urlencoded/);
  assert.match(routes, /router\.post\('\/voice\/calls', adminStartVoiceCall\)/);
  assert.match(routes, /\/voice\/recordings\/:id\/playback/);
  assert.match(routes, /\/voice\/suggestions\/:id\/decision/);
  assert.match(server, /startRecordingIngestion/);
});

test('ravi sales calls stay with one human and cannot restart after they end', () => {
  assert.equal(voiceRoomMinHumans({ voice_target_type: 'client', call_scope: 'direct' }), 1);
  assert.equal(voiceRoomMinHumans({ call_scope: 'direct' }), 2);
  assert.equal(canReactivateVoiceCall('ended'), false);
  assert.equal(canReactivateVoiceCall('ringing'), true);
  const instructions = raviSalesInstructions('client');
  assert.match(instructions, /You are Ravi/);
  assert.doesNotMatch(instructions, /Maya/);
  assert.match(instructions, /Never say the purchase is complete/);
});

test('browser sales brief names the caller and speaks prices in words', () => {
  const instructions = liveSalesInstructions({
    role: 'client',
    caller: { name: 'Sara Khan', note: 'buy a first home' },
    settings: {},
  });
  assert.match(instructions, /Sara Khan/);
  assert.match(instructions, /buy a first home/);
  assert.match(instructions, /too expensive/);
  assert.match(instructions, /buy or sell/);
  assert.match(instructions, /Do not call record_sales_outcome on the greeting/);
  assert.match(serviceLine('agent', {}), /Nurture/);
  assert.match(serviceLine('broker', {}), /pre-approval/);
  assert.match(instructions, /nine dollars and ninety-nine cents/);
  assert.equal(instructions.includes('$'), false);
  assert.match(instructions, /Never say the purchase is complete/);
  assert.equal(speakAmount('$150'), 'one hundred fifty dollars');
  assert.match(serviceLine('lawyer', {}), /newcomer/);
  assert.equal(parseGuide('agent', SERVICE_SEEDS.agent)?.length, 5);
  assert.equal(composeGuide('broker'), SERVICE_SEEDS.broker);
  assert.match(liveSalesInstructions({ role: 'agent', caller: {}, settings: {} }), /questions he asks come only from the Sales pipeline note/);
  assert.match(instructions, /does not list homes/);
  assert.match(instructions, /Never say Nesti matches them with homes/);
  assert.equal(correctBrandHearing('tell me how Nasty is different from other platforms'), 'tell me how Nesti is different from other platforms');
  assert.equal(correctBrandHearing('the weather is nasty today'), 'the weather is nasty today');
  assert.equal(isPlanDecline('I am not interested in working with other professionals, so just tell me.', 'The Essential plan is twenty-nine dollars a month. Would you like to start it?'), false);
  const urduVoice = scriptElevenLabsOptions({ env: { ELEVEN_API_KEY: 'test-key', ELEVENLABS_VOICE_ID: 'cjVigY5qzO86Huf0OWal' } });
  assert.equal(urduVoice.model, 'eleven_v4');
  assert.equal(urduVoice.language, 'ur');
  assert.match(dialogueSocketUrl({ model: urduVoice.model, language: 'ur' }), /\/text-to-dialogue\/stream-input\?/);
  assert.match(dialogueSocketUrl({ model: urduVoice.model, language: 'pa' }), /model_id=eleven_v4/);
  assert.match(dialogueSocketUrl({ model: urduVoice.model, language: 'pa' }), /language_code=pa/);
  assert.equal(dialogueSocketUrl({ model: urduVoice.model, language: 'ur' }).includes('text-to-speech'), false);
  assert.deepEqual(dialogueHello(urduVoice.voiceId).voices, [urduVoice.voiceId]);
  class QuietVoice extends EventEmitter {
    constructor(model) {
      super();
      this.model = model;
      this.sampleRate = 22050;
      this.numChannels = 1;
    }
    updateOptions() {}
    prewarm() {}
    currentConnection() { return Promise.resolve(); }
    dropConnection() { this.dropped = true; }
  }
  const switched = new RaviVoice(new QuietVoice('eleven_flash_v2_5'), () => new QuietVoice('eleven_multilingual_v2'), () => new QuietVoice('eleven_v4'));
  switched.speakLanguage('ur');
  assert.equal(switched.model, 'eleven_v4');
  switched.scriptVoice.emit('error', { message: 'Unexpected server response: 400' });
  assert.equal(switched.model, 'eleven_v4');
  assert.equal(switched.onSecond, false);
  assert.equal(switched.scriptVoice.dropped, true);
  assert.equal(serviceLine('agent', { agent_services: 'Custom storefront line' }), 'Custom storefront line');
  assert.match(instructions, /professional advisor/);
  assert.match(instructions, /start the subscription/);
});

test('a sales lead uses the page name and a known role, and an empty role stays unknown', () => {
  assert.equal(salesCallerName({ full_name: '', company_name: 'Acme Realty' }, { first_name: 'Amina', last_name: 'Shah' }), 'Amina Shah');
  assert.equal(salesCallerName({ full_name: 'Pat Lee' }, { first_name: 'Amina', last_name: 'Shah' }), 'Pat Lee');
  assert.equal(salesCallerName({ full_name: '', company_name: 'Homepage chat' }, null), '');
  assert.equal(salesCallerName({ full_name: '', company_name: 'Acme Realty' }, null), 'Acme Realty');
  assert.equal(salesCallerRole({ interest_role: 'agent', source: 'website' }, { role: 'client' }), 'agent');
  assert.equal(salesCallerRole({ interest_role: '', source: 'website' }, { role: 'lawyer' }), 'lawyer');
  assert.equal(salesCallerRole({ interest_role: 'mortgage_broker' }, null), 'broker');
  assert.equal(salesCallerRole({ interest_role: '', source: 'direct_inquiry' }, { role: 'agent' }), '');
  assert.equal(callRole({ targetType: 'lead', metadataRole: 'agent', callerRole: 'broker' }), 'client');
  assert.equal(callRole({ targetType: 'sales', metadataRole: 'unknown', callerRole: 'agent' }), 'agent');
  assert.equal(callRole({ targetType: 'sales', metadataRole: 'professional', callerRole: '' }), '');
  assert.equal(callRole({ targetType: 'test', metadataRole: 'broker' }), 'broker');
  const agent = liveSalesInstructions({ role: 'agent', caller: { name: 'Amina Shah' }, settings: {} });
  assert.match(agent, /Amina Shah/);
  assert.match(agent, /Nurture/);
  assert.match(agent, /professional advisor/);
  const unknown = liveSalesInstructions({ role: 'professional', caller: { name: 'Amina Shah' }, settings: {} });
  assert.match(unknown, /role is not known yet/);
  assert.match(unknown, /realtor, a mortgage broker, or a real estate lawyer/);
  assert.doesNotMatch(unknown, /Nurture/);
});

test('Urdu and Punjabi keep their own sockets and later sentences are not held', () => {
  const voice = new DialogueTts({ apiKey: 'test-key', voiceId: 'EXAVITQu4vr4xnSDxMaL', model: 'eleven_v4', language: 'ur' });
  const urdu = voice.socket;
  voice.socketFor('pa');
  voice.updateOptions({ language: 'pa' });
  assert.equal(voice.language, 'pa');
  assert.equal(voice.socket, voice.socketFor('pa'));
  assert.notEqual(voice.socket, urdu);
  voice.updateOptions({ language: 'ur' });
  assert.equal(voice.socket, urdu);
  assert.equal(urdu.ws, null);
  assert.equal(voice.socketFor('pa').ws, null);
  let finalsSeen = 0;
  const sent = queueDialogueSends(['پہلی بات یہاں ہے۔', 'دوسری بات یہاں ہے۔'], voice.voiceId, (body) => {
    if (body.inputs[0].new_turn === false) assert.equal(finalsSeen, 0);
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].inputs[0].new_turn, true);
  assert.equal(sent[1].inputs[0].new_turn, false);
  finalsSeen = 1;
  let turn = { openSends: 0, sentAll: false, sawFinalSinceLastSend: false };
  turn = beginDialogueSend(turn);
  turn = beginDialogueSend(turn);
  turn = finishDialogueSends(turn);
  turn = noteDialogueFinal(turn);
  assert.equal(turn.openSends, 0);
});

test('an echo does not move the voice, and a wrong Punjabi partial is corrected', () => {
  const echo = 'میں آپ کی مدد کر سکتی ہوں آج';
  assert.equal(isEchoFragment(echo, echo), true);
  const heard = (start, lastRaviText = '') => {
    const languages = createLanguageTracker('auto', start);
    return {
      callLanguage: start,
      voiceLanguage: start,
      languages,
      languageSwitched: false,
      languageSwitchedAt: 0,
      languagePrepared: false,
      lastRaviText,
      lastCallerText: '',
      lastCallerAt: 0,
      session: {},
      callId: 'probe',
      switchVoice(code) { this.voiceLanguage = code; },
      refreshCallState() {},
    };
  };
  const echoed = heard('en', echo);
  applyHeardLanguage(echoed, { transcript: 'میں آپ کی', detected: 'ur', early: true });
  assert.equal(echoed.voiceLanguage, 'en');
  applyHeardLanguage(echoed, { transcript: echo, detected: 'ur', early: true });
  applyHeardLanguage(echoed, { transcript: echo, detected: 'ur', phantom: true });
  assert.equal(echoed.voiceLanguage, 'en');
  assert.equal(echoed.languageSwitched, false);
  const urduLine = 'مجھے ایک گھر چاہیے';
  const corrected = heard('en');
  applyHeardLanguage(corrected, { transcript: urduLine, detected: 'pa', early: true });
  assert.equal(corrected.voiceLanguage, 'pa');
  applyHeardLanguage(corrected, { transcript: urduLine, detected: '' });
  assert.equal(corrected.voiceLanguage, 'ur');
  assert.equal(corrected.languagePrepared, false);
  const kept = heard('en');
  applyHeardLanguage(kept, { transcript: urduLine, detected: 'pa', early: true });
  applyHeardLanguage(kept, { transcript: urduLine, detected: 'pa' });
  assert.equal(kept.voiceLanguage, 'pa');
  assert.equal(kept.languagePrepared, true);
});

test('Sarah wording follows the configured voice id', () => {
  const saved = process.env.ELEVENLABS_SARAH_VOICE_ID;
  process.env.ELEVENLABS_SARAH_VOICE_ID = 'SarahEnvVoice1234567';
  try {
    assert.equal(usesFeminineVoice('EXAVITQu4vr4xnSDxMaL'), true);
    assert.equal(usesFeminineVoice('SarahEnvVoice1234567'), true);
    assert.match(femaleVoiceNote(usesFeminineVoice('SarahEnvVoice1234567'), 'ur'), /کرتی ہوں/);
    assert.match(femaleVoiceNote(usesFeminineVoice('SarahEnvVoice1234567'), 'pa'), /کردی ہاں/);
    assert.equal(femaleVoiceNote(usesFeminineVoice('cjVigY5qzO86Huf0OWal'), 'ur'), '');
    assert.equal(femaleVoiceNote(true, 'en'), '');
  } finally {
    if (saved === undefined) delete process.env.ELEVENLABS_SARAH_VOICE_ID;
    else process.env.ELEVENLABS_SARAH_VOICE_ID = saved;
  }
});

test('a language switch holds the forced reply, and an unknown wait uses medium', () => {
  const now = 20_000;
  assert.equal(shouldForceReply({ waited: 2000, voiceLanguage: 'pa', languageSwitchedAt: now - 1500, now }), false);
  assert.equal(shouldForceReply({ waited: 1600, voiceLanguage: 'ur', languageSwitchedAt: now - 5000, now }), false);
  assert.equal(shouldForceReply({ waited: 3200, voiceLanguage: 'ur', languageSwitchedAt: now - 5000, now }), true);
  assert.equal(shouldForceReply({ waited: 1600, voiceLanguage: 'en', languageSwitchedAt: 0, now }), true);
  assert.equal(callEndpointing(false, 'patient').minDelay, 350);
  assert.equal(callEndpointing(false, 'low').minDelay, 450);
  assert.equal(callEndpointing(false, 'high').minDelay, 300);
});

test('auto hearing stays on the fast model and uses a detected Punjabi line', () => {
  assert.equal(HEARING_MODEL, 'gpt-4o-mini-transcribe');
  assert.match(hearingPrompt('auto'), /میں رئیلٹر ہوں/);
  assert.match(hearingPrompt('auto'), /میں وکیل آں/);
  assert.equal(hearingPrompt('auto').includes('Write Urdu'), false);
  assert.equal(hearingPrompt('auto').includes('may speak English'), false);
  assert.equal(hearingPrompt('english').includes('میں رئیلٹر'), false);
  const shahmukhi = 'مجھے ایک گھر چاہیے';
  assert.equal(hintedLanguage(shahmukhi, ''), 'ur');
  assert.equal(hintedLanguage(shahmukhi, 'pa'), 'pa');
  const tracker = createLanguageTracker('auto');
  assert.equal(tracker.heard(shahmukhi, 'pa'), 'pa');
  assert.equal(tracker.heard('I want to buy a house'), 'en');
  const latin = createLanguageTracker('auto');
  assert.equal(hintedLanguage('I want to buy a house', ''), 'en');
  assert.equal(latin.preview('I want to buy a house', '').current, 'en');
});

test('Sarah’s fixed lines and Punjabi examples use feminine forms', () => {
  assert.match(quietLine('ur', 0, true), /سکتی ہوں/);
  assert.match(quietLine('ur', 0, false), /سکتا ہوں/);
  assert.match(missedLine('ur', true), /سکی/);
  assert.match(missedLine('pa', true), /سکی/);
  assert.match(missedLine('pa', true), /سکدے او/);
  assert.equal(missedLine('pa', true).includes('سکدیاں'), false);
  assert.match(goodbyeLine('ur', true), /کرتی ہوں/);
  assert.match(dropLine('ur', true), /سکتے ہیں/);
  assert.equal(dropLine('ur', true).includes('سکتی ہیں'), false);
  assert.match(dropLine('pa', true), /سکدے او/);
  assert.equal(dropLine('pa', true).includes('سکدیاں'), false);
  assert.match(languageCue('pa', 'auto', () => true, true), /سکدی ہاں/);
  assert.match(languageCue('pa', 'auto', () => true, true), /ਸਕਦੀ ਹਾਂ/);
  assert.match(languageCue('pa', 'auto', () => true, false), /سکدا ہاں/);
});

test('Urdu stays on the dialogue voice after English falls over, and two failures end it', () => {
  class QuietVoice extends EventEmitter {
    constructor(model) {
      super();
      this.model = model;
      this.sampleRate = 22050;
      this.numChannels = 1;
    }
    updateOptions() {}
    prewarm() {}
    currentConnection() { return Promise.resolve(); }
    dropConnection() { this.dropped = true; }
  }
  let gaveUp = '';
  const voice = new RaviVoice(
    new QuietVoice('eleven_flash_v2_5'),
    () => new QuietVoice('eleven_multilingual_v2'),
    () => new QuietVoice('eleven_v4'),
    { onGiveUp: (reason) => { gaveUp = reason; } },
  );
  voice.primary.emit('error', { message: 'fast voice failed' });
  assert.equal(voice.onSecond, true);
  voice.speakLanguage('pa');
  assert.equal(voice.model, 'eleven_v4');
  voice.speakLanguage('en');
  assert.equal(voice.model, 'eleven_multilingual_v2');
  voice.speakLanguage('pa');
  voice.scriptVoice.emit('error', { message: 'dialogue failed' });
  assert.equal(voice.gaveUp, false);
  voice.scriptVoice.emit('error', { message: 'dialogue failed again' });
  assert.equal(voice.gaveUp, true);
  assert.match(gaveUp, /dialogue failed again/);
});

test('Urdu and Punjabi sentences are sent as they end, and an interruption stops the wait', () => {
  const first = takeReadySentences('پہلا جملہ۔ دوسرا');
  assert.deepEqual(first.lines, ['پہلا جملہ۔']);
  assert.equal(first.rest.trim(), 'دوسرا');
  assert.deepEqual(finishDialogueText('پہلا جملہ۔ دوسرا'), ['پہلا جملہ۔', 'دوسرا']);
  assert.equal(stopDialogueTurn({ openSends: 2 }).openSends, 0);
  assert.equal(stopDialogueTurn({ openSends: 2 }).stopped, true);
});

test('English comes back on one sentence only when the words are English', () => {
  const tracker = createLanguageTracker('auto', 'ur');
  assert.equal(tracker.heard('I want to buy a house'), 'en');
  const held = createLanguageTracker('auto', 'ur');
  assert.equal(held.heard('the weather is nice today'), 'ur');
  assert.equal(held.heard('the weather is nice today'), 'en');
  const roman = createLanguageTracker('auto', 'ur');
  assert.equal(roman.heard('mujhe ghar chahiye in this area please'), 'ur');
  const staying = createLanguageTracker('auto', 'pa');
  assert.equal(staying.heard('تسیں ٹھیک ہو'), 'pa');
});

test('a hearing-prompt echo is ignored, and Punjabi script changes on the second turn', () => {
  assert.equal(isPhantomTurn('The caller may speak English, Urdu, or Punjabi.', {}), true);
  assert.equal(isPhantomTurn('Write Urdu in Urdu script and Punjabi after that.', {}), true);
  assert.equal(punjabiScriptOf('ਮੈਂ ਤੁਹਾਡੀ ਮਦਦ ਕਰਦਾ ਹਾਂ'), 'gurmukhi');
  const first = stepPunjabiScript('shahmukhi', '', 'gurmukhi');
  assert.equal(first.current, 'shahmukhi');
  assert.equal(first.pending, 'gurmukhi');
  const second = stepPunjabiScript(first.current, first.pending, 'gurmukhi');
  assert.equal(second.current, 'gurmukhi');
});

test('voice gender follows the setting, and Sarah stays feminine on automatic', () => {
  assert.equal(usesFeminineVoice('EXAVITQu4vr4xnSDxMaL', 'auto'), true);
  assert.equal(usesFeminineVoice('cjVigY5qzO86Huf0OWal', 'auto'), false);
  assert.equal(usesFeminineVoice('clonevoiceid000000000', 'female'), true);
  assert.equal(usesFeminineVoice('EXAVITQu4vr4xnSDxMaL', 'male'), false);
  assert.match(femaleVoiceNote(true, 'ur'), /رہی ہوں/);
  assert.match(femaleVoiceNote(true, 'ur'), /سکتے ہیں/);
});

test('a phone call uses Ravi once the trunk is set, and says so before that', async () => {
  const previous = process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID;
  delete process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID;
  const blocked = await startAdminVoiceCall({
    targetType: 'sales',
    targetId: 'lead',
    transcriptionConsent: true,
  });
  assert.equal(blocked.status, 503);
  assert.match(blocked.body.message, /not set up yet/);
  process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID = 'trunk-1';
  const dialed = {};
  const placed = await placePhoneCall({
    roomName: 'phone:room',
    phone: '+15551212',
    callId: 'call-1',
    role: 'agent',
    greeting: 'Hi',
    dispatch: async (job) => {
      dialed.job = job;
      return { ok: true };
    },
    sip: {
      createSipParticipant: async (trunk, number, room) => {
        dialed.sip = { trunk, number, room };
      },
    },
  });
  assert.equal(placed.ok, true);
  await placed.dialing;
  assert.equal(dialed.job.roomName, 'phone:room');
  assert.equal(dialed.sip.trunk, 'trunk-1');
  assert.equal(dialed.sip.number, '+15551212');
  assert.equal(dialed.sip.room, 'phone:room');
  if (previous === undefined) delete process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID;
  else process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID = previous;
  assert.match(explainPhoneFailure({ message: 'quota exceeded for the free plan', status: 429 }), /plan limit/);
  assert.match(explainPhoneFailure({ message: 'busy', sipStatusCode: 486, sipStatus: 'Busy Here' }), /Number busy.*SIP 486/);
  assert.match(explainPhoneFailure({ message: 'The operation was aborted due to timeout', code: 23, name: 'TimeoutError' }), /Couldn't reach LiveKit/);
  assert.doesNotMatch(explainPhoneFailure({ message: 'The operation was aborted due to timeout', code: 23, name: 'TimeoutError' }), /code 23|aborted/);
});

test('phone leg failure explains why the phone never connected', async () => {
  const { phoneFailureReason, isPhoneRoom } = await import('../workers/ravi/phoneCall.js');
  assert.match(phoneFailureReason({ disconnectReason: 13, attributes: { 'sip.callStatus': 'hangup', 'sip.phoneNumber': '+15550000000' } }), /SIP trunk refused.*sip\.callStatus=hangup/);
  assert.doesNotMatch(phoneFailureReason({ disconnectReason: 13, attributes: { 'sip.phoneNumber': '+15550000000' } }), /5550000000/);
  assert.match(phoneFailureReason({ disconnectReason: 11 }), /not answered/);
  assert.equal(isPhoneRoom({ isTest: true, ctx: { room: { name: 'phone:test:1:x' } } }), false);
  assert.equal(isPhoneRoom({ isTest: false, ctx: { room: { name: 'phone:sales_lead:1:x' } } }), true);
  assert.equal(isPhoneRoom({ isTest: false, ctx: { room: { name: 'call:1' } } }), false);
});

test('twilio trial errors are printed from the error log', async () => {
  const { formatTwilioAlert, recentTwilioErrors } = await import('../services/proChat/twilioErrorLog.js');
  const line = formatTwilioAlert({
    error_code: '32100',
    alert_text: 'SIP: Trial accounts can only call verified caller IDs +15550001111',
  });
  assert.match(line, /Code: 32100/);
  assert.match(line, /verified caller IDs/);
  const { callFailureMessage, uniqueTwilioLines } = await import('../services/proChat/twilioErrorLog.js');
  assert.equal(callFailureMessage(line), 'Twilio 32100. Trial accounts can only call verified caller IDs. Verify the number in the Twilio console, or upgrade the account.');
  assert.deepEqual(uniqueTwilioLines([line, line, line]), [line]);
  assert.doesNotMatch(line, /15550001111/);
  const previousSid = process.env.TWILIO_ACCOUNT_SID;
  const previousToken = process.env.TWILIO_AUTH_TOKEN;
  process.env.TWILIO_ACCOUNT_SID = 'ACtest';
  process.env.TWILIO_AUTH_TOKEN = 'token-secret';
  const seen = new Set();
  const fetched = await recentTwilioErrors({
    since: Date.parse('2026-12-03T14:20:00Z'),
    seen,
    fetchImpl: async (url, options) => {
      assert.match(String(url), /monitor\.twilio\.com\/v1\/Alerts/);
      assert.match(options.headers.Authorization, /^Basic /);
      assert.doesNotMatch(JSON.stringify(options), /token-secret/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          alerts: [
            { sid: 'NO1', error_code: '32100', alert_text: 'Trial', date_created: '2026-12-03T14:21:00Z' },
            { sid: 'NO1', error_code: '32100', alert_text: 'Trial', date_created: '2026-12-03T14:21:00Z' },
            { sid: 'NO0', error_code: '99999', alert_text: 'old', date_created: '2026-12-01T00:00:00Z' },
          ],
        }),
      };
    },
  });
  assert.deepEqual(fetched.lines, [formatTwilioAlert({ error_code: '32100' })]);
  if (previousSid === undefined) delete process.env.TWILIO_ACCOUNT_SID;
  else process.env.TWILIO_ACCOUNT_SID = previousSid;
  if (previousToken === undefined) delete process.env.TWILIO_AUTH_TOKEN;
  else process.env.TWILIO_AUTH_TOKEN = previousToken;
});

test('startup check confirms the livekit trunk points at twilio', async () => {
  const sip = {
    listSipOutboundTrunk: async () => [{
      sipTrunkId: 'ST_test',
      name: 'nesti-livekit',
      address: 'nesti.pstn.twilio.com',
      authUsername: 'livekit',
      authPassword: 'secret-value',
      numbers: ['+15550001111'],
    }],
  };
  const line = await confirmTwilioTrunk({ sip, trunkId: 'ST_test' });
  assert.equal(line, 'LiveKit SIP connected. Trunk: nesti-livekit. Provider: Twilio. Address: nesti.pstn.twilio.com. Authentication: saved. Numbers: 1');
  assert.doesNotMatch(line, /secret-value|15550001111/);
  const missing = await confirmTwilioTrunk({
    sip: { listSipOutboundTrunk: async () => [] },
    trunkId: 'ST_missing',
  });
  assert.equal(missing, 'LiveKit SIP not connected. Trunk: not found');
  assert.equal(await confirmTwilioTrunk({ sip, trunkId: '' }), 'LiveKit SIP not connected. Trunk: missing');
});
