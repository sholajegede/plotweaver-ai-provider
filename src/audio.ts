/** Splits a byte stream into equal frames, keeping the remainder for the next push. */
export class Framer {
  readonly #size: number;
  #pending = new Uint8Array(0);

  constructor(frameBytes: number) {
    this.#size = frameBytes;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    const data = concat([this.#pending, chunk]);
    const frames: Uint8Array[] = [];
    let at = 0;
    for (; at + this.#size <= data.length; at += this.#size) {
      frames.push(data.slice(at, at + this.#size));
    }
    this.#pending = data.slice(at);
    return frames;
  }

  /** The bytes left over, padded with silence up to `minBytes`. */
  flush(minBytes: number, silence: number): Uint8Array | undefined {
    const rest = this.#pending;
    this.#pending = new Uint8Array(0);
    if (!rest.length) return undefined;
    if (rest.length >= minBytes) return rest;
    const padded = new Uint8Array(minBytes).fill(silence);
    padded.set(rest);
    return padded;
  }
}

export function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

const ZERO_CROSSINGS = 16;
const KAISER_BETA = 8.6;

/**
 * Streaming resampler for mono 16-bit little-endian PCM: a polyphase windowed-sinc filter that
 * low-passes below the lower Nyquist frequency, so 24 kHz speech can go to 8 kHz cleanly.
 */
export class Resampler {
  readonly #up: number;
  readonly #down: number;
  readonly #radius: number;
  readonly #phases: Float32Array[];
  #buf: Float32Array;
  #bufStart: number;
  #next = 0;
  #received = 0;
  #odd: number | undefined;

  constructor(inputRate: number, outputRate: number) {
    const g = gcd(inputRate, outputRate);
    this.#up = outputRate / g;
    this.#down = inputRate / g;
    const cutoff = 0.92 * Math.min(1, outputRate / inputRate);
    this.#radius = Math.ceil(ZERO_CROSSINGS / cutoff);
    this.#phases = [];
    const norm = besselI0(KAISER_BETA);
    for (let p = 0; p < this.#up; p++) {
      const taps = new Float32Array(2 * this.#radius);
      let sum = 0;
      for (let k = 0; k < taps.length; k++) {
        const d = k - this.#radius + 1 - p / this.#up;
        const x = d / this.#radius;
        const window = Math.abs(x) >= 1 ? 0 : besselI0(KAISER_BETA * Math.sqrt(1 - x * x)) / norm;
        const sinc = d === 0 ? 1 : Math.sin(Math.PI * cutoff * d) / (Math.PI * cutoff * d);
        taps[k] = sinc * window;
        sum += taps[k]!;
      }
      for (let k = 0; k < taps.length; k++) taps[k]! /= sum;
      this.#phases.push(taps);
    }
    this.#buf = new Float32Array(this.#radius);
    this.#bufStart = -this.#radius;
  }

  get passthrough(): boolean {
    return this.#up === this.#down;
  }

  /** Accepts any byte count; an odd trailing byte waits for the next push. */
  push(pcm: Uint8Array): Uint8Array {
    let bytes = pcm;
    if (this.#odd !== undefined) {
      bytes = concat([Uint8Array.of(this.#odd), pcm]);
      this.#odd = undefined;
    }
    if (bytes.length % 2) {
      this.#odd = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (this.passthrough) return bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = bytes.length / 2;
    const grown = new Float32Array(this.#buf.length + samples);
    grown.set(this.#buf);
    for (let i = 0; i < samples; i++) grown[this.#buf.length + i] = view.getInt16(i * 2, true);
    this.#buf = grown;
    this.#received += samples;
    return this.#drain(Infinity);
  }

  /** Emit the tail held back for the filter. */
  flush(): Uint8Array {
    this.#odd = undefined;
    if (this.passthrough) return new Uint8Array(0);
    const total = Math.ceil((this.#received * this.#up) / this.#down);
    const padded = new Float32Array(this.#buf.length + this.#radius);
    padded.set(this.#buf);
    this.#buf = padded;
    const out = this.#drain(total);
    this.#buf = new Float32Array(this.#radius);
    this.#bufStart = -this.#radius;
    this.#next = 0;
    this.#received = 0;
    return out;
  }

  #drain(limit: number): Uint8Array {
    const end = this.#bufStart + this.#buf.length;
    const values: number[] = [];
    for (; this.#next < limit; this.#next++) {
      const pos = this.#next * this.#down;
      const i = Math.floor(pos / this.#up);
      if (i + this.#radius >= end) break;
      const taps = this.#phases[pos % this.#up]!;
      const base = i - this.#radius + 1 - this.#bufStart;
      let acc = 0;
      for (let k = 0; k < taps.length; k++) acc += taps[k]! * this.#buf[base + k]!;
      values.push(acc);
    }
    const keepFrom = Math.floor((this.#next * this.#down) / this.#up) - this.#radius + 1;
    const drop = Math.max(0, Math.min(keepFrom - this.#bufStart, this.#buf.length));
    if (drop > 0) {
      this.#buf = this.#buf.slice(drop);
      this.#bufStart += drop;
    }
    const out = new Uint8Array(values.length * 2);
    const view = new DataView(out.buffer);
    for (let i = 0; i < values.length; i++) {
      view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(values[i]!))), true);
    }
    return out;
  }
}

export interface DecodedWav {
  sampleRate: number;
  /** Mono 16-bit PCM; multi-channel files keep their first channel. */
  pcm: Uint8Array;
}

/** Decode a 16-bit PCM WAV file, walking its chunks to find `fmt ` and `data`. */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('Plotweaver returned audio that is not a WAV file');
  }
  let sampleRate = 0;
  let channels = 1;
  let bits = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      if (bits !== 16) throw new Error(`Plotweaver returned ${bits}-bit WAV; expected 16-bit`);
      const data = bytes.subarray(body, Math.min(body + size, bytes.length));
      if (channels === 1) return { sampleRate, pcm: data.slice() };
      const frames = Math.floor(data.length / (channels * 2));
      const pcm = new Uint8Array(frames * 2);
      for (let i = 0; i < frames; i++)
        pcm.set(data.subarray(i * channels * 2, i * channels * 2 + 2), i * 2);
      return { sampleRate, pcm };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('Plotweaver returned a WAV file without audio data');
}
