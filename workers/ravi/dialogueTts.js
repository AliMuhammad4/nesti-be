import { APIConnectionError, APIStatusError, AudioByteStream, tts } from '@livekit/agents';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const SAMPLE_RATE = 22050;
const TURN_WAIT_MS = 12000;

// eleven_v4 is refused on the speech socket. Urdu and Punjabi use this dialogue socket.
export function dialogueSocketUrl({ model = 'eleven_v4', language = 'ur' } = {}) {
  const params = new URLSearchParams({
    model_id: model,
    output_format: `pcm_${SAMPLE_RATE}`,
    language_code: language || 'ur',
    enable_logging: 'true',
  });
  return `wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?${params}`;
}

export function dialogueHello(voiceId, stability = 0.5) {
  // The dialogue socket accepts stability, not the speech-socket speed setting.
  return {
    voices: [voiceId],
    voice_settings: { stability },
  };
}

export function dialogueLanguage(language) {
  return language === 'pa' ? 'pa' : 'ur';
}

export function dialogueTurnBody(text, voiceId, sentenceIndex) {
  return {
    inputs: [{ text, voice_id: voiceId, new_turn: sentenceIndex === 0 }],
    flush: true,
  };
}

// Sends every ready sentence immediately. The first starts a turn; the rest
// continue it and are not held for the previous sentence's final audio.
export function beginDialogueSend(state) {
  return { ...state, openSends: state.openSends + 1, sawFinalSinceLastSend: false };
}

// A finished marker while sentences are still going out completes one sentence.
// After the last sentence is out, one marker finishes the whole reply.
export function noteDialogueFinal(state) {
  if (state.sentAll) return { ...state, openSends: 0, sawFinalSinceLastSend: true };
  return { ...state, openSends: Math.max(0, state.openSends - 1), sawFinalSinceLastSend: true };
}

export function finishDialogueSends(state) {
  const sent = { ...state, sentAll: true };
  if (sent.sawFinalSinceLastSend || sent.openSends === 0) return { ...sent, openSends: 0 };
  return { ...sent, openSends: 1 };
}

// A sentence end in Urdu, Punjabi, or English. The rest of the reply stays buffered.
const SENTENCE_END = /^([\s\S]*?[.!?۔؟])(?=\s|$)|^([\s\S]*?\n)/;

export function takeReadySentences(pending) {
  const lines = [];
  let rest = String(pending || '');
  while (rest) {
    const match = rest.match(SENTENCE_END);
    if (!match) break;
    const line = (match[1] || match[2] || '').trim();
    rest = rest.slice(match[0].length);
    if (line) lines.push(line);
  }
  return { lines, rest };
}

export function finishDialogueText(pending) {
  const split = takeReadySentences(pending);
  const tail = split.rest.trim();
  return tail ? [...split.lines, tail] : split.lines;
}

export function stopDialogueTurn(state) {
  return { ...state, openSends: 0, stopped: true };
}

export function queueDialogueSends(lines, voiceId, send) {
  const sent = [];
  for (let index = 0; index < lines.length; index += 1) {
    const body = dialogueTurnBody(lines[index], voiceId, index);
    sent.push(body);
    send(body);
  }
  return sent;
}

class DialogueSocket {
  constructor(opts) {
    this.opts = opts;
    this.ws = null;
    this.opening = null;
    this.listeners = new Set();
    this.keepAlive = null;
  }

  listen(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  fail(message) {
    const error = new APIStatusError({ message, options: { statusCode: 400, retryable: false } });
    for (const listener of this.listeners) listener({ failed: error });
    this.drop();
  }

  drop() {
    this.closing = true;
    clearInterval(this.keepAlive);
    this.keepAlive = null;
    const socket = this.ws;
    this.ws = null;
    this.opening = null;
    socket?.terminate?.();
  }

  send(body) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(body));
    return true;
  }

  open() {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const ws = new WebSocket(dialogueSocketUrl(this.opts), {
        headers: { 'xi-api-key': this.opts.apiKey },
      });
      this.ws = ws;
      const fail = (error) => {
        this.opening = null;
        this.drop();
        reject(error);
      };
      ws.once('open', () => {
        ws.send(JSON.stringify(dialogueHello(this.opts.voiceId, this.opts.stability)));
        this.keepAlive = setInterval(() => this.send({ keep_alive: true }), 10000);
        resolve();
      });
      ws.on('message', (data) => {
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message.error || (message.message && message.code)) {
          this.fail(message.message || message.error);
          return;
        }
        for (const listener of this.listeners) listener(message);
      });
      ws.on('unexpected-response', (_req, res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          let detail = '';
          try {
            detail = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.detail?.message || '';
          } catch {
            detail = '';
          }
          fail(new APIStatusError({
            message: detail || 'ElevenLabs refused the dialogue voice',
            options: { statusCode: res.statusCode || 400, retryable: false },
          }));
        });
      });
      ws.on('error', (error) => {
        if (this.opening) fail(new APIConnectionError({ message: error?.message || 'could not connect to ElevenLabs', options: { retryable: true } }));
      });
      ws.on('close', () => {
        const closing = this.closing;
        this.closing = false;
        this.ws = null;
        this.opening = null;
        clearInterval(this.keepAlive);
        if (!closing) this.opts.onClose?.();
      });
    });
    return this.opening;
  }
}

class DialogueStream extends tts.SynthesizeStream {
  constructor(voice, connOptions) {
    super(voice, connOptions);
    this.voice = voice;
  }

  async run() {
    const socket = this.voice.socket;
    await socket.open();
    const audio = new AudioByteStream(SAMPLE_RATE, 1);
    const requestId = randomUUID();
    let pending = '';
    let lastFrame;
    let failed = null;
    let sentenceIndex = 0;
    let turn = { openSends: 0, sentAll: false, sawFinalSinceLastSend: false };
    let wake = () => {};
    const putFrame = (frame, final) => {
      this.queue.put({ requestId, segmentId: requestId, frame, final });
    };
    const stop = socket.listen((message) => {
      if (this.abortController.signal.aborted) return;
      if (message.failed) {
        failed = message.failed;
        turn = { ...turn, openSends: 0 };
        wake();
        return;
      }
      if (message.audio) {
        const bytes = Buffer.from(message.audio, 'base64');
        for (const frame of audio.write(bytes)) {
          if (lastFrame) putFrame(lastFrame, false);
          lastFrame = frame;
        }
      }
      if (message.is_final_audio_for_turn || message.is_final) {
        turn = noteDialogueFinal(turn);
        wake();
      }
    });
    const aborted = () => this.abortController.signal.aborted;
    const waitFor = (ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    const onAbort = () => {
      turn = stopDialogueTurn(turn);
      wake();
    };
    this.abortController.signal.addEventListener('abort', onAbort);
    const sendLine = (line) => {
      if (!line) return;
      this.markStarted();
      const body = dialogueTurnBody(line, this.voice.voiceId, sentenceIndex);
      sentenceIndex += 1;
      turn = beginDialogueSend(turn);
      if (!socket.send(body)) {
        throw new APIConnectionError({ message: 'could not connect to ElevenLabs', options: { retryable: true } });
      }
    };
    try {
      for await (const piece of this.input) {
        if (aborted()) break;
        if (piece === tts.SynthesizeStream.FLUSH_SENTINEL) {
          for (const line of finishDialogueText(pending)) sendLine(line);
          pending = '';
          continue;
        }
        pending += piece;
        const ready = takeReadySentences(pending);
        pending = ready.rest;
        for (const line of ready.lines) sendLine(line);
      }
      if (aborted()) {
        this.voice.reopenCurrent?.();
        return;
      }
      turn = finishDialogueSends(turn);
      const deadline = Date.now() + TURN_WAIT_MS;
      while (turn.openSends > 0 && !failed && !aborted() && !turn.stopped) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        await waitFor(left);
      }
      if (aborted() || turn.stopped) {
        this.voice.reopenCurrent?.();
        return;
      }
      if (failed) throw failed;
      for (const frame of audio.flush()) {
        if (lastFrame) putFrame(lastFrame, false);
        lastFrame = frame;
      }
      if (lastFrame) putFrame(lastFrame, true);
    } finally {
      this.abortController.signal.removeEventListener('abort', onAbort);
      stop();
    }
  }
}

export class DialogueTts extends tts.TTS {
  label = 'nesti.DialogueTts';

  constructor(options = {}) {
    super(SAMPLE_RATE, 1, { streaming: true });
    this.apiKey = options.apiKey;
    this.voiceId = options.voiceId;
    this.modelId = options.model || 'eleven_v4';
    this.language = options.language || 'ur';
    this.stability = Number(options.voiceSettings?.stability);
    if (!Number.isFinite(this.stability)) this.stability = 0.5;
    this.sockets = new Map();
    this.keepWarm = false;
    this.shut = false;
    this.reopenTries = new Map();
    this.reopenTimers = new Map();
  }

  socketFor(language) {
    const code = dialogueLanguage(language);
    let socket = this.sockets.get(code);
    if (!socket) {
      socket = new DialogueSocket({
        apiKey: this.apiKey,
        voiceId: this.voiceId,
        model: this.modelId,
        language: code,
        stability: this.stability,
        onClose: () => this.#reopenLater(code),
      });
      this.sockets.set(code, socket);
    }
    return socket;
  }

  get socket() {
    return this.socketFor(this.language);
  }

  get model() {
    return this.modelId;
  }

  get provider() {
    return 'elevenlabs';
  }

  updateOptions({ language } = {}) {
    const code = dialogueLanguage(language);
    if (!language || code === this.language) return;
    this.language = code;
  }

  #reopenLater(code) {
    if (!this.keepWarm || this.shut) return;
    const tries = this.reopenTries.get(code) || 0;
    if (tries >= 3) return;
    this.reopenTries.set(code, tries + 1);
    clearTimeout(this.reopenTimers.get(code));
    const timer = setTimeout(() => {
      if (!this.keepWarm || this.shut) return;
      this.socketFor(code).open().then(() => {
        this.reopenTries.set(code, 0);
      }).catch(() => {});
    }, 400 * (tries + 1));
    timer.unref?.();
    this.reopenTimers.set(code, timer);
  }

  warmAll() {
    this.keepWarm = true;
    for (const code of ['ur', 'pa']) this.socketFor(code).open().catch(() => {});
  }

  prewarm() {
    this.warmAll();
  }

  currentConnection() {
    return this.socket.open();
  }

  reopenCurrent() {
    const code = dialogueLanguage(this.language);
    this.sockets.get(code)?.drop();
    this.sockets.delete(code);
    const socket = this.socketFor(code);
    socket.open().catch(() => {});
    return socket;
  }

  dropConnection() {
    for (const socket of this.sockets.values()) socket.drop();
    this.sockets.clear();
  }

  stream(options) {
    return new DialogueStream(this, options?.connOptions);
  }

  async close() {
    this.shut = true;
    this.keepWarm = false;
    for (const timer of this.reopenTimers.values()) clearTimeout(timer);
    this.reopenTimers.clear();
    this.dropConnection();
  }
}
