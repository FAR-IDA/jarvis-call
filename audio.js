// Audio helpers for the Jarvis call page. Pure functions + a small player. Imports cleanly in Node (tests).
// Mic up:  Float32 at the device rate → 16 kHz PCM16 little-endian → base64 (what Gemini Live expects).
// Voice down: base64 PCM16 at 24 kHz → Float32 → AudioBuffers played back to back.

const OUT_RATE = 16000;   // what we send to Gemini
const IN_RATE = 24000;    // what Gemini sends back

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64) {
  const s = atob(b64), bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

/** Downsample to 16 kHz by averaging each window of input samples, clamp to [-1, 1], encode Int16 LE, base64. */
export function floatTo16kPcmBase64(float32, inRate) {
  const ratio = inRate / OUT_RATE;
  const outLen = Math.floor(float32.length / ratio + 1e-6);
  const view = new DataView(new ArrayBuffer(outLen * 2));
  for (let i = 0; i < outLen; i++) {
    const from = Math.floor(i * ratio), to = Math.max(from + 1, Math.min(float32.length, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = from; j < to; j++) sum += float32[j];
    const v = Math.max(-1, Math.min(1, sum / (to - from)));
    view.setInt16(i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return toBase64(new Uint8Array(view.buffer));
}

/** base64 PCM16 LE → Float32 in [-1, 1]. */
export function pcm16Base64ToFloat32(b64) {
  const bytes = fromBase64(b64), n = bytes.length >> 1, out = new Float32Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

/** Root mean square: how loud a chunk is (0 = silence, ~0.7 = a full-scale sine). */
export function rms(float32) {
  if (!float32 || !float32.length) return 0;
  let s = 0;
  for (let i = 0; i < float32.length; i++) s += float32[i] * float32[i];
  return Math.sqrt(s / float32.length);
}

/** Plays Gemini's 24 kHz chunks gaplessly; stop() cuts everything instantly (interruptions, hang up). */
export class Player {
  constructor(ctx) {
    this.ctx = ctx;
    this.sources = new Set();
    this.nextTime = 0;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.connect(ctx.destination);
    this.buf = new Float32Array(512);
  }

  play(float32At24k) {
    if (!float32At24k || !float32At24k.length) return;
    const ctx = this.ctx;
    const buffer = ctx.createBuffer(1, float32At24k.length, IN_RATE);
    buffer.copyToChannel(float32At24k, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.analyser);
    const at = Math.max(this.nextTime, ctx.currentTime + 0.05);   // small lead so the first chunk never clicks
    src.onended = () => this.sources.delete(src);
    this.sources.add(src);
    src.start(at);
    this.nextTime = at + buffer.duration;
  }

  stop() {
    for (const src of [...this.sources]) {
      src.onended = null;
      try { src.stop(); } catch (e) { /* already stopped */ }
    }
    this.sources.clear();
    this.nextTime = 0;
  }

  /** Output loudness right now (for the orb); 0 when silent. */
  level() {
    if (!this.busy) return 0;
    this.analyser.getFloatTimeDomainData(this.buf);
    return rms(this.buf);
  }

  get busy() { return this.sources.size > 0; }
}
