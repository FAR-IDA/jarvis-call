// AudioWorklet 'mic-tap': collects the microphone's 128-sample blocks into ~20 ms Float32 chunks
// and posts each chunk to the main thread (call.js downsamples and sends it to Gemini).
class MicTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate / 50);   // 20 ms at the device rate (960 at 48 kHz, 882 at 44.1 kHz)
    this.buf = new Float32Array(this.size);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let i = 0;
    while (i < ch.length) {
      const take = Math.min(ch.length - i, this.size - this.n);
      this.buf.set(ch.subarray(i, i + take), this.n);
      this.n += take; i += take;
      if (this.n === this.size) {
        const chunk = this.buf;
        this.port.postMessage(chunk, [chunk.buffer]);
        this.buf = new Float32Array(this.size);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor('mic-tap', MicTap);
