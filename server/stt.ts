/**
 * Speech to text. Sends one short WAV clip to an OpenAI-compatible
 * `/audio/transcriptions` endpoint. OpenAI and OpenRouter both accept this
 * exact multipart request, so the provider is just a base URL and a model id.
 */
import type { Contact } from '../shared/types.ts';
import type { FetchLike } from './google.ts';

export interface SttConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export class SttError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type Transcriber = (wav: Buffer, contacts: Contact[]) => Promise<string>;

export function makeTranscriber(cfg: SttConfig, f: FetchLike = fetch): Transcriber {
  return async (wav, contacts) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'clip.wav');
    form.append('model', cfg.model);
    form.append('language', 'en');
    // A hint with the expected vocabulary keeps names and times from being misheard.
    const names = contacts.map((c) => c.name).filter(Boolean).slice(0, 12).join(', ');
    form.append(
      'prompt',
      `Someone proposing a meeting time. Examples: Thursday at 3, tomorrow at 10:30, next Tuesday at 2 PM for an hour.${
        names ? ` Names: ${names}.` : ''
      }`,
    );

    let res: Response;
    try {
      res = await f(`${cfg.baseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new SttError(`Speech service unreachable: ${(e as Error).message}`, 0);
    }
    const text = await res.text();
    if (!res.ok) throw new SttError(`Speech service error ${res.status}: ${text.slice(0, 200)}`, res.status);
    try {
      const j = JSON.parse(text);
      return typeof j.text === 'string' ? j.text.trim() : '';
    } catch {
      return text.trim();
    }
  };
}

/** True when the buffer looks like a RIFF/WAVE file with some audio in it. */
export function looksLikeWav(buf: Buffer): boolean {
  return buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}
