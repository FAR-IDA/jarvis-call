// Jarvis call page: talks to Apps Script (call code → session, token, tools) and to Gemini Live (voice).
// Pure helpers are exported for Node tests; browser-only code runs only inside LiveCall / boot().
import { floatTo16kPcmBase64, pcm16Base64ToFloat32, rms, Player } from './audio.js';
import { createOrb } from './orb.js';

const LIVE_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=';
const LOG_MAX = 1800;          // callend log, before URL encoding (keeps the GET under ~6000 chars)
const CUT_IN_RMS = 0.04;       // her voice this loud while Jarvis talks …
const CUT_IN_MS = 150;         // … for this long cuts Jarvis off locally
const MAX_RETRIES = 3;         // reconnects in a row without hearing anything back
export const HIDDEN_HANGUP_MS = 10 * 60 * 1000;   // she may switch to Telegram to tap Yes/No buttons
const UNAVAILABLE = 'Live voice is unavailable right now. Use voice notes in Telegram.';
const ENDED = 'Call ended. Notes saved to our chat.';

// ---------- pure helpers ----------

/** '#c=…&x=…' → { c, x } (x is URL-decoded). */
export function parseHash(hash) {
  const p = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  return { c: p.get('c') || '', x: p.get('x') || '' };
}

/** Only a real Apps Script web-app URL may receive the call code and her transcript. */
export function validExecUrl(x) {
  return /^https:\/\/script\.google\.com\/(?:a\/macros\/[^/?#]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/.test(String(x || ''));
}

/** GET x?params → JSON. Plain GET, no custom headers: no CORS preflight; the 302 to googleusercontent is followed. */
export function api(x, params) {
  return fetch(x + '?' + new URLSearchParams(params).toString()).then(r => r.json());
}

export function liveUrl(token) { return LIVE_WS + encodeURIComponent(token); }

/** The first message on the Live socket. Persona, tools, voice and generation settings are locked in the token on
 *  Google's side, so the page sends only the model, the resumption handle and the caption switches. */
export function buildSetup(info, handle) {
  const model = String(info.model || '');
  return { setup: {
    model: model.startsWith('models/') ? model : 'models/' + model,
    sessionResumption: handle ? { handle } : {},
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  } };
}

/** Captions → 'Farida: … / Jarvis: …', keeping only the last LOG_MAX characters. */
export function buildLog(entries, max = LOG_MAX) {
  const s = (entries || []).map(e => ({ who: e.who, text: String(e.text || '').replace(/\s+/g, ' ').trim() }))
    .filter(e => e.text).map(e => (e.who === 'you' ? 'Farida: ' : 'Jarvis: ') + e.text).join(' / ');
  let out = s.length <= max ? s : '…' + tail(s, max - 1);
  // Arabic or emoji triple in size once URL-encoded: keep the encoded log under ~5400 chars too.
  while (encodeURIComponent(out).length > max * 3) out = '…' + tail(out, out.length - Math.ceil(out.length / 10));
  return out;
}

/** How loud her voice must be to cut Jarvis off: clearly above his own playback, so speaker echo alone can't trip it. */
export function cutInThreshold(playLevel) { return Math.max(CUT_IN_RMS, 1.5 * (playLevel || 0)); }

/** Last `max` characters of s without splitting an emoji (a UTF-16 surrogate pair). */
function tail(s, max) {
  let i = s.length - max;
  if (i <= 0) return s;
  const c = s.charCodeAt(i);
  if (c >= 0xdc00 && c <= 0xdfff) i++;   // low surrogate: skip the half character
  return s.slice(i);
}

/** Backend error codes → words for her. */
export function friendlyError(code) {
  const c = String(code || '');
  if (/link expired/.test(c)) return 'This call link has expired or was already used. Send /call in Telegram for a new one.';
  if (/busy/.test(c)) return 'Jarvis is busy for a moment. Tap again in a few seconds.';
  if (/call expired/.test(c)) return 'This call has ended (it lasts two hours). Send /call in Telegram to call again.';
  return 'Something went wrong. Send /call in Telegram to try again.';
}

/** One Live server message → side effects. Unknown fields are ignored. Order matters: interrupted stops audio first. */
export function handleServerMessage(msg, side) {
  if (!msg || typeof msg !== 'object') return;
  const s = side || {};
  if (msg.setupComplete && s.setupComplete) s.setupComplete();
  const sc = msg.serverContent;
  if (sc) {
    if (sc.interrupted && s.stopAudio) s.stopAudio();
    const parts = (sc.modelTurn && sc.modelTurn.parts) || [];
    for (const p of parts) if (p && p.inlineData && p.inlineData.data && s.playAudio) s.playAudio(p.inlineData.data);
    if (sc.outputTranscription && sc.outputTranscription.text && s.caption) s.caption('jarvis', sc.outputTranscription.text, false);
    if (sc.inputTranscription && sc.inputTranscription.text && s.caption) s.caption('you', sc.inputTranscription.text, false);
    if (sc.turnComplete && s.turnComplete) s.turnComplete();
  }
  const calls = msg.toolCall && msg.toolCall.functionCalls;
  if (calls && calls.length && s.toolCalls) s.toolCalls(calls);
  const ru = msg.sessionResumptionUpdate;
  if (ru && ru.newHandle && ru.resumable !== false && s.setHandle) s.setHandle(ru.newHandle);
  if (msg.goAway && s.goAway) s.goAway(msg.goAway);
}

function decodeData(data) {
  if (typeof data === 'string') return data;
  return new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
}

// ---------- the call ----------

export class LiveCall {
  /** link = { c, x }. Hooks (set as properties): onState(state, text), onCaption(who, text, done), onLevel(n). */
  constructor(link) {
    this.c = link.c; this.x = link.x;
    this.onState = () => {}; this.onCaption = () => {}; this.onLevel = () => {};
    this.state = 'idle'; this.muted = false; this.ended = false;
    this.entries = [];            // transcript lines { who, text, open }
    this.handle = null; this.ws = null; this.ready = false;
    this.retries = 0; this.setupFails = 0; this.loudMs = 0; this.micLevel = 0; this.busyTools = false;
    this.cutIn = false;           // true after she cut Jarvis off locally: drop the rest of his reply
  }

  setState(s, text) {
    if (this.state === s && !text) return;
    this.state = s;
    this.onState(s, text || '');
  }

  // ----- captions / transcript -----
  caption(who, fragment, done) {
    let e = this.entries[this.entries.length - 1];
    if (!e || e.who !== who || !e.open) {
      // a new speaker closes the other speaker's open line
      for (const o of this.entries) if (o.open && o.who !== who) { o.open = false; this.onCaption(o.who, o.text, true); }
      e = { who, text: '', open: true };
      this.entries.push(e);
      if (this.entries.length > 400) this.entries.splice(0, this.entries.length - 400);
    }
    e.text += fragment;
    if (done) e.open = false;
    this.onCaption(who, e.text, !!done);
  }

  closeCaptions() {
    for (const e of this.entries) if (e.open) { e.open = false; this.onCaption(e.who, e.text, true); }
  }

  // ----- start -----
  /** Must be called from the "Tap to start" click (phones need a gesture for audio + mic). Returns false if she can tap again. */
  async start() {
    if (!validExecUrl(this.x) || !this.c) { this.fail('This page needs a fresh call link. Send /call in Telegram.'); return true; }
    this.setState('connecting');
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC({ latencyHint: 'interactive' });   // device rate: some phones ignore a forced 16 kHz
      this.ctx.resume().catch(() => {});                     // inside the gesture
    } catch (e) { this.fail(UNAVAILABLE); return true; }

    // Ask for the mic before spending the one-use call code, so a "Block" tap can be fixed and retried.
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      this.closeCtx();
      this.setState('error', 'I need your microphone. Allow it for this page, then tap again.');
      return false;
    }

    let r;
    try { r = await api(this.x, { a: 'callstart', code: this.c }); }
    catch (e) { this.stopMic(); this.closeCtx(); this.setState('error', 'I can\'t reach Jarvis. Check your internet, then tap again.'); return false; }
    if (!r || !r.ok) {
      this.stopMic(); this.closeCtx();
      const busy = r && /busy/.test(r.error);
      this.setState('error', friendlyError(r && r.error));
      return busy ? false : true;
    }
    this.sid = r.sid; this.info = r;
    this.watchVisibility();
    if (!r.token) { this.enterClassic(); return true; }   // Google refused the token: classic voice straight away

    try {
      await this.ctx.resume();
      await this.ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url).href);
      this.player = new Player(this.ctx);
      this.src = this.ctx.createMediaStreamSource(this.stream);
      this.tap = new AudioWorkletNode(this.ctx, 'mic-tap');
      this.sink = this.ctx.createGain(); this.sink.gain.value = 0;   // keeps the worklet pulled, plays nothing
      this.src.connect(this.tap); this.tap.connect(this.sink); this.sink.connect(this.ctx.destination);
      this.tap.port.onmessage = e => this.onMic(e.data);
    } catch (e) {
      this.enterClassic();   // no AudioWorklet here: the classic voice loop still works
      return true;
    }
    this.loop();
    this.connect(r.token);
    return true;
  }

  // ----- Live socket -----
  connect(token) {
    const ws = new WebSocket(liveUrl(token));
    ws.binaryType = 'arraybuffer';      // decode synchronously so audio chunks keep their order
    this.ws = ws; this.ready = false;
    let gotSetup = false;
    ws.onopen = () => { if (ws === this.ws) ws.send(JSON.stringify(buildSetup(this.info, this.handle))); };
    ws.onmessage = ev => {
      if (ws !== this.ws) return;
      let msg;
      try { msg = JSON.parse(decodeData(ev.data)); } catch (e) { return; }
      this.retries = 0;
      handleServerMessage(msg, this.sideEffects(ws, () => { gotSetup = true; }));
    };
    ws.onclose = ev => {
      if (ws !== this.ws || this.ended || this.classic) return;
      this.ready = false;
      const reason = String(ev.reason || '');
      if (ev.code === 1011 || /quota|RESOURCE_EXHAUSTED/i.test(reason)) return this.enterClassic();
      if (!gotSetup && ++this.setupFails >= 2) return this.enterClassic();
      this.reconnect();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  /** What each kind of server message does (a method so Node tests can drive it). */
  sideEffects(ws, onSetup) {
    return {
      setupComplete: () => { if (onSetup) onSetup(); this.ready = true; this.setupFails = 0; if (!this.busyTools) this.setState('listening'); },
      // After a local cut-in the rest of the interrupted reply is still arriving: drop it instead of resuming mid-word.
      playAudio: b64 => { if (!this.ended && !this.cutIn) this.player.play(pcm16Base64ToFloat32(b64)); },
      stopAudio: () => { this.player.stop(); this.cutIn = false; },          // server confirmed the interruption
      caption: (who, text) => this.caption(who, text, false),
      turnComplete: () => { this.closeCaptions(); this.cutIn = false; },     // the cut reply is over; the next one plays
      toolCalls: calls => this.runTools(ws, calls),
      setHandle: h => { this.handle = h; },
      goAway: () => this.reconnect(),
    };
  }

  /** New token from Apps Script, new socket, same conversation (resumption handle). */
  async reconnect() {
    if (this.ended || this.classic) return;
    const old = this.ws;
    this.ws = null; this.ready = false;
    if (old) { try { old.close(); } catch (e) { /* ignore */ } }
    if (++this.retries > MAX_RETRIES) return this.enterClassic();
    this.setState('connecting', 'Reconnecting…');
    let r;
    try { r = await api(this.x, { a: 'callrenew', s: this.sid }); } catch (e) { r = null; }
    if (this.ended || this.classic) return;
    if (r && r.ok && r.token) return this.connect(r.token);
    if (r && /live voice unavailable/.test(r.error)) return this.enterClassic();
    if (r && /call expired/.test(r.error)) return this.fail(friendlyError(r.error));
    setTimeout(() => this.reconnect(), 1500 * this.retries);   // network blip: try again
  }

  async runTools(ws, calls) {
    this.busyTools = true;
    this.setState('thinking');
    const responses = [];
    for (const c of calls) {   // one by one: Apps Script runs them in order, like in Telegram
      let response;
      try {
        const r = await api(this.x, { a: 'calltool', s: this.sid, name: c.name, args: JSON.stringify(c.args || {}) });
        response = r && r.ok ? { result: r.result } : { error: 'tool failed' };
      } catch (e) { response = { error: 'tool failed' }; }
      responses.push({ id: c.id, name: c.name, response });
    }
    this.busyTools = false;
    if (ws === this.ws && ws.readyState === 1) ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
    if (!this.ended && !this.classic) this.setState('listening');
  }

  // ----- mic -----
  onMic(chunk) {
    this.micLevel = rms(chunk);
    const ms = chunk.length / this.ctx.sampleRate * 1000;
    if (this.player && this.player.busy && !this.muted && this.micLevel > cutInThreshold(this.player.level())) {
      this.loudMs += ms;
      if (this.loudMs >= CUT_IN_MS) { this.player.stop(); this.cutIn = true; this.loudMs = 0; }
    } else this.loudMs = 0;
    if (this.muted || !this.ready || !this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: floatTo16kPcmBase64(chunk, this.ctx.sampleRate), mimeType: 'audio/pcm;rate=16000' } } }));
  }

  closeCtx() {
    const ctx = this.ctx; this.ctx = null;
    if (ctx) { try { ctx.close().catch(() => {}); } catch (e) { /* ignore */ } }
  }

  stopMic() {
    if (this.tap) { this.tap.port.onmessage = null; try { this.src.disconnect(); this.tap.disconnect(); } catch (e) { /* ignore */ } }
    if (this.stream) for (const tr of this.stream.getTracks()) tr.stop();
    this.stream = null; this.micLevel = 0;
  }

  mute(on) {
    this.muted = !!on;
    if (this.classic) { if (this.muted) this.stopRecognition(); else if (!this.speaking && !this.saying) this.listen(); }
  }

  /** Animation + state tick: speaking while Jarvis's audio plays, else listening. */
  loop() {
    const tick = () => {
      if (this.ended) return;
      if (!this.classic && this.ready && !this.busyTools && (this.state === 'listening' || this.state === 'speaking'))
        this.setState(this.player.busy ? 'speaking' : 'listening');
      const lvl = this.player && this.player.busy ? this.player.level() : (this.muted ? 0 : this.micLevel);
      this.onLevel(lvl);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  watchVisibility() {
    this.onVis = () => {
      clearTimeout(this.hiddenTimer);
      if (document.visibilityState === 'hidden') this.hiddenTimer = setTimeout(() => this.hangUp(), HIDDEN_HANGUP_MS);
    };
    document.addEventListener('visibilitychange', this.onVis);
    // Closing the tab: best effort so the notes still reach Telegram.
    this.onHide = () => {
      if (this.ended || !this.sid) return;
      try { fetch(this.x + '?' + new URLSearchParams({ a: 'callend', s: this.sid, log: buildLog(this.entries) }), { keepalive: true }); } catch (e) { /* ignore */ }
      this.endedByUnload = true;
    };
    window.addEventListener('pagehide', this.onHide);
  }

  // ----- classic fallback: browser speech in, Apps Script turn, browser speech out -----
  enterClassic() {
    if (this.classic || this.ended) return;
    this.classic = true; this.ready = false;
    const ws = this.ws; this.ws = null;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
    if (this.player) this.player.stop();
    this.stopMic();   // free the mic for the browser's speech recognition
    this.closeCaptions();
    const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SR || !window.speechSynthesis || !this.sid) { this.hangUp(UNAVAILABLE); return; }
    this.SR = SR;
    this.setState('classic', 'Live voice is busy, so I switched to classic mode. Talk after I finish speaking.');
    this.listen();
  }

  listen() {
    if (this.ended || this.muted || this.saying || this.speaking) return;
    this.stopRecognition();
    const rec = new this.SR();
    rec.lang = 'en-US'; rec.continuous = false; rec.interimResults = true;
    let finalText = '';
    rec.onresult = ev => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        if (res.isFinal) finalText += res[0].transcript; else interim += res[0].transcript;
      }
      if (interim) this.onCaption('you', finalText + interim, false);
    };
    rec.onerror = ev => {
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') { this.recBlocked = true; this.hangUp(UNAVAILABLE); }
    };
    rec.onend = () => {
      if (this.rec !== rec) return;
      this.rec = null;
      if (this.ended || this.recBlocked) return;
      if (finalText.trim()) this.say(finalText.trim());
      else setTimeout(() => this.listen(), 300);   // silence: listen again
    };
    this.rec = rec;
    try { rec.start(); } catch (e) { this.rec = null; }
  }

  stopRecognition() {
    const rec = this.rec; this.rec = null;
    if (rec) { rec.onend = null; try { rec.abort(); } catch (e) { /* ignore */ } }
  }

  async say(text) {
    this.saying = true;
    this.caption('you', text, true);
    this.setState('thinking');
    let reply = '';
    try {
      const r = await api(this.x, { a: 'callsay', s: this.sid, text: text.slice(0, 1500) });
      if (r && r.ok) reply = String(r.reply || '');
      else if (r && /call expired/.test(r.error)) { this.saying = false; return this.fail(friendlyError(r.error)); }
      else reply = 'Sorry, something went wrong on my side. Say that again?';
    } catch (e) { reply = 'I lost the connection for a moment. Say that again?'; }
    this.saying = false;
    if (this.ended) return;
    this.caption('jarvis', reply, true);
    this.speak(reply);
  }

  speak(text) {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US';
    this.speaking = true;
    this.setState('classic', 'Jarvis is speaking');
    const done = () => {
      if (!this.speaking) return;
      this.speaking = false;
      if (!this.ended) { this.setState('classic', 'Listening (classic mode)'); this.listen(); }
    };
    u.onend = done; u.onerror = done;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  // ----- end -----
  fail(text) {
    this.setState('error', text);
    this.teardown();
  }

  teardown() {
    this.ended = true; this.ready = false;
    const ws = this.ws; this.ws = null;
    if (ws) { try { ws.close(1000); } catch (e) { /* ignore */ } }
    this.stopMic();
    if (this.player) this.player.stop();
    this.stopRecognition();
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    clearTimeout(this.hiddenTimer);
    if (this.onVis) document.removeEventListener('visibilitychange', this.onVis);
    if (this.onHide) window.removeEventListener('pagehide', this.onHide);
    this.closeCtx();
  }

  /** reason: set when the call ends because live voice can't go on; shown instead of the normal goodbye. */
  async hangUp(reason) {
    if (this.ended) return;
    this.closeCaptions();
    this.teardown();
    this.setState('ended', 'Saving the call notes…');
    if (!this.sid || this.endedByUnload) { if (reason) this.setState('error', reason); else this.setState('ended', 'Call ended.'); return; }
    let ok = false;
    try { const r = await api(this.x, { a: 'callend', s: this.sid, log: buildLog(this.entries) }); ok = !!(r && r.ok); } catch (e) { ok = false; }
    if (reason) return this.setState('error', reason);
    this.setState('ended', ok ? ENDED : 'Call ended. I couldn\'t save the notes this time.');
  }
}

// ---------- page wiring (browser only; Task 3 styles this and draws the orb from the hooks) ----------

const STATUS = {
  connecting: 'Connecting…', listening: 'Listening…', thinking: 'Thinking…',
  speaking: 'Jarvis is speaking', classic: 'Classic voice (Live quota used up)', ended: ENDED, error: 'Something went wrong.',
};
const CLASSIC_NOTICE = /^Live voice is busy/;   // call.js's first classic message, shown as the shorter line above

function boot() {
  const link = parseHash(location.hash);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);   // the code never stays in the address bar
  const $ = id => document.getElementById(id);
  const startBtn = $('start'), status = $('status'), captions = $('captions'), muteBtn = $('mute'), hangBtn = $('hangup');
  const muteWrap = $('muteWrap'), hangWrap = $('hangWrap'), muteLabel = $('muteLabel'), tag = $('tag'), canvas = $('orb');
  let orb = null;
  try { orb = createOrb(canvas); } catch (e) { /* no canvas: the call still works */ }
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent('jarvis:' + name, { detail }));

  if (!link.c || !validExecUrl(link.x)) {
    status.textContent = 'This page needs a fresh call link. Send /call in Telegram.';
    startBtn.hidden = true;
    if (orb) orb.setState('error');
    return;
  }

  const call = new LiveCall(link);
  window.jarvisCall = call;   // Task 3 (orb) can also listen to the jarvis:state / jarvis:caption / jarvis:level events
  let line = null, lineWho = null;
  call.onState = (s, text) => {
    status.textContent = (s === 'classic' && CLASSIC_NOTICE.test(text || '')) ? STATUS.classic : (text || STATUS[s] || '');
    document.body.dataset.state = s;
    const live = s !== 'ended' && s !== 'error' && s !== 'idle';
    muteWrap.hidden = hangWrap.hidden = !live;
    tag.hidden = s !== 'classic';
    if (orb) orb.setState(s, text);
    emit('state', { state: s, text });
  };
  call.onCaption = (who, text, done) => {
    if (!line || lineWho !== who || line.dataset.done) {
      line = document.createElement('p');
      line.className = 'cap ' + who;
      line.setAttribute('aria-label', (who === 'you' ? 'You: ' : 'Jarvis: '));
      lineWho = who;
      captions.appendChild(line);
      while (captions.children.length > 3) captions.removeChild(captions.firstChild);
    }
    line.textContent = text.trim();
    if (done) line.dataset.done = '1';
    emit('caption', { who, text, done });
  };
  call.onLevel = n => { if (orb) orb.setLevel(Math.min(1, Math.sqrt(Math.max(0, n)) * 1.6)); emit('level', n); };   // rms is small: lift it to 0..1

  startBtn.addEventListener('click', async () => {
    startBtn.hidden = true;
    const final = await call.start();
    if (!final) startBtn.hidden = false;   // mic blocked / busy / offline: she can tap again
  });
  muteBtn.addEventListener('click', () => {
    const on = !call.muted;
    call.mute(on);
    muteLabel.textContent = on ? 'Unmute' : 'Mute';
    muteBtn.setAttribute('aria-label', on ? 'Unmute microphone' : 'Mute microphone');
    muteBtn.setAttribute('aria-pressed', String(on));
  });
  hangBtn.addEventListener('click', () => call.hangUp());
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById('start')) boot();
