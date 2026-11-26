/*
 * AudioWorklet: convierte el audio del micrófono (Float32 a la frecuencia del
 * dispositivo, normalmente 44.1/48 kHz) a PCM lineal de 16 bits, mono, 16 kHz,
 * en bloques de 250 ms. Se usa para el streaming en vivo cuando el navegador
 * no puede grabar en WebM/Ogg (p. ej. Safari en iPhone, que graba MP4).
 */
class PcmDownsampler extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const target = (options && options.processorOptions && options.processorOptions.targetRate) || 16000;
    this.ratio = sampleRate / target;
    this.chunk = Math.round(target / 4);
    this.buf = new Int16Array(this.chunk);
    this.len = 0;
    this.acc = 0;
    this.n = 0;
    this.pos = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        this.emit(true);
        this.port.postMessage({ flushed: true });
      }
    };
  }

  emit(partial) {
    if (!this.len) return;
    const out = partial ? this.buf.slice(0, this.len) : this.buf;
    this.port.postMessage(out.buffer, [out.buffer]);
    this.buf = new Int16Array(this.chunk);
    this.len = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.n++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let v = this.acc / this.n;
        this.acc = 0;
        this.n = 0;
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        this.buf[this.len++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.len === this.chunk) this.emit(false);
      }
    }
    return true;
  }
}

registerProcessor('pcm-downsampler', PcmDownsampler);
