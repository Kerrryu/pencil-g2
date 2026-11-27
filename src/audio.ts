/**
 * Microphone capture for one short phrase.
 *
 * The glasses deliver 16 kHz, 16-bit, mono PCM in 100 ms frames. We keep the
 * frames in memory only while the wearer is speaking, stop on a pause, and
 * hand back a WAV. Nothing is recorded outside a tap-to-talk window.
 */
export const SAMPLE_RATE = 16_000;
const BYTES_PER_SEC = SAMPLE_RATE * 2;

/** Hard stop, so a missed pause can never leave the mic open. */
export const MAX_SECONDS = 8;
/** Give up if nobody has spoken by now. */
const NO_SPEECH_SECONDS = 5;
/** A pause this long after speech ends the phrase. */
const END_PAUSE_SECONDS = 1.1;
const MIN_SPEECH_SECONDS = 0.3;

export type StopReason = 'pause' | 'max' | 'silence';

/** Root-mean-square level of a little-endian int16 frame, 0..32768. */
export function rms(pcm: Uint8Array): number {
  const n = pcm.length >> 1;
  if (n === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = view.getInt16(i * 2, true);
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

export function pcmToWav(pcm: Uint8Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const v = new DataView(out.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + pcm.length, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true); // PCM header size
  v.setUint16(20, 1, true); // format: PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // bytes per second
  v.setUint16(32, 2, true); // bytes per sample frame
  v.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  v.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

/**
 * Collects frames and decides when the phrase is over.
 * The speech threshold adapts to the room: it sits above the level measured
 * in the first moments, with a floor so a silent room does not trigger on hiss.
 */
export class PhraseRecorder {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private noise: number[] = [];
  private speechBytes = 0;
  private quietBytes = 0;
  private stopped: StopReason | null = null;

  /** Feed one frame. Returns a reason once recording should stop. */
  push(pcm: Uint8Array): StopReason | null {
    if (this.stopped) return this.stopped;
    this.chunks.push(pcm.slice());
    this.bytes += pcm.length;

    const level = rms(pcm);
    if (this.noise.length < 3) this.noise.push(level);
    const floor = Math.min(...this.noise);
    const threshold = Math.max(350, floor * 2.5);

    if (level > threshold) {
      this.speechBytes += pcm.length;
      this.quietBytes = 0;
    } else if (this.hasSpeech) {
      this.quietBytes += pcm.length;
    }

    if (this.hasSpeech && this.quietBytes >= END_PAUSE_SECONDS * BYTES_PER_SEC) this.stopped = 'pause';
    else if (!this.hasSpeech && this.bytes >= NO_SPEECH_SECONDS * BYTES_PER_SEC) this.stopped = 'silence';
    else if (this.bytes >= MAX_SECONDS * BYTES_PER_SEC) this.stopped = 'max';
    return this.stopped;
  }

  get hasSpeech(): boolean {
    return this.speechBytes >= MIN_SPEECH_SECONDS * BYTES_PER_SEC;
  }

  get seconds(): number {
    return this.bytes / BYTES_PER_SEC;
  }

  wav(): Uint8Array {
    const pcm = new Uint8Array(this.bytes);
    let off = 0;
    for (const c of this.chunks) {
      pcm.set(c, off);
      off += c.length;
    }
    return pcmToWav(pcm);
  }
}
