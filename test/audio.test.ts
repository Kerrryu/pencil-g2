import { describe, expect, it } from 'vitest';
import { looksLikeWav } from '../server/stt.ts';
import { pcmToWav, PhraseRecorder, rms, toBase64 } from '../src/audio.ts';

/** One 100 ms frame (1600 samples) of a sine at the given peak level. */
function frame(peak: number): Uint8Array {
  const out = new Uint8Array(3200);
  const v = new DataView(out.buffer);
  for (let i = 0; i < 1600; i++) v.setInt16(i * 2, Math.round(peak * Math.sin(i / 5)), true);
  return out;
}
const QUIET = 40;
const LOUD = 6000;

function feed(rec: PhraseRecorder, peak: number, frames: number) {
  let stop = null;
  for (let i = 0; i < frames && !stop; i++) stop = rec.push(frame(peak));
  return stop;
}

describe('rms', () => {
  it('is zero for silence and about peak/sqrt(2) for a sine', () => {
    expect(rms(new Uint8Array(3200))).toBe(0);
    expect(rms(frame(LOUD))).toBeGreaterThan(LOUD * 0.65);
    expect(rms(frame(LOUD))).toBeLessThan(LOUD * 0.75);
  });
});

describe('PhraseRecorder', () => {
  it('stops on a pause after speech', () => {
    const rec = new PhraseRecorder();
    expect(feed(rec, QUIET, 4)).toBeNull();
    expect(feed(rec, LOUD, 15)).toBeNull();
    expect(feed(rec, QUIET, 10)).toBeNull(); // 1.0 s: not long enough yet
    expect(feed(rec, QUIET, 1)).toBe('pause');
    expect(rec.hasSpeech).toBe(true);
    expect(rec.seconds).toBeCloseTo(3.0, 1);
  });
  it('a short gap between words does not end the phrase', () => {
    const rec = new PhraseRecorder();
    feed(rec, QUIET, 3);
    feed(rec, LOUD, 6);
    expect(feed(rec, QUIET, 6)).toBeNull();
    expect(feed(rec, LOUD, 6)).toBeNull();
  });
  it('gives up when nobody speaks', () => {
    const rec = new PhraseRecorder();
    expect(feed(rec, QUIET, 49)).toBeNull();
    expect(feed(rec, QUIET, 1)).toBe('silence');
    expect(rec.hasSpeech).toBe(false);
  });
  it('never records past the hard limit', () => {
    const rec = new PhraseRecorder();
    feed(rec, QUIET, 3);
    expect(feed(rec, LOUD, 76)).toBeNull();
    expect(feed(rec, LOUD, 1)).toBe('max');
    expect(rec.seconds).toBe(8);
  });
  it('adapts to a noisy room: steady background is not speech', () => {
    const rec = new PhraseRecorder();
    expect(feed(rec, 1500, 50)).toBe('silence');
  });
  it('ignores a single click or cough', () => {
    const rec = new PhraseRecorder();
    feed(rec, QUIET, 3);
    feed(rec, LOUD, 2);
    expect(rec.hasSpeech).toBe(false);
  });
});

describe('WAV', () => {
  it('writes a header the server and speech service accept', () => {
    const rec = new PhraseRecorder();
    feed(rec, LOUD, 5);
    const wav = rec.wav();
    const v = new DataView(wav.buffer);
    expect(wav.length).toBe(44 + 5 * 3200);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(wav.length - 8);
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint16(34, true)).toBe(16);
    expect(v.getUint32(40, true)).toBe(5 * 3200);
    expect(looksLikeWav(Buffer.from(wav))).toBe(true);
  });
  it('base64 round-trips, including large clips', () => {
    const wav = pcmToWav(frame(LOUD).fill(7, 0, 100));
    expect(Buffer.from(toBase64(wav), 'base64').equals(Buffer.from(wav))).toBe(true);
    const big = new Uint8Array(300_000).map((_, i) => i % 251);
    expect(Buffer.from(toBase64(big), 'base64').equals(Buffer.from(big))).toBe(true);
  });
});
