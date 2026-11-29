/**
 * The app's state machine: what each tap and swipe does in each state.
 * It knows nothing about the DOM, so it is driven the same way by real
 * glasses, the simulator, the browser preview and the tests.
 *
 *   idle -tap-> listening -pause/tap-> checking -> result
 *   result -swipe-> move selection      result -tap-> confirm (3 s; a tap cancels, back to result)
 *   confirm -timeout-> booking -> booked | result (slot just taken)
 */
import type { ApiError, AskOk, AskResponse, BookResponse, Contact, SessionInfo } from '../shared/types.ts';
import { PhraseRecorder, toBase64 } from './audio.ts';
import type { Glasses, Input } from './glasses.ts';
import { bookedStrip, renderScreen, screenLines, wrap, type Screen, type View } from './lens.ts';

export interface Settings {
  contacts: Contact[];
  /** Index into contacts of the guest used when no name is spoken. */
  guestIndex: number;
  hostName: string;
}

export interface Backend {
  session(): Promise<SessionInfo | ApiError>;
  ask(req: { audioBase64?: string; text?: string; tz: string; contacts: Contact[]; defaultGuest: Contact | null }): Promise<AskResponse>;
  book(req: { start: string; durationMin: number; guest: Contact; tz: string; hostName?: string }): Promise<BookResponse>;
}

export interface ControllerHooks {
  /** Called with exactly what is now on the lens. */
  onLens?(screen: Screen): void;
  onLog?(line: string): void;
  onSession?(info: SessionInfo | null): void;
}

/** Seconds the wearer has to cancel before the invite goes out. */
export const CONFIRM_SECONDS = 3;
const RESULT_TIMEOUT_MS = 90_000;
const NOTICE_TIMEOUT_MS = 12_000;
const SESSION_POLL_MS = 3000;
/** How long to wait for the first audio frame after opening the mic. */
const MIC_START_MS = 2500;

export class Controller {
  private view: View = { kind: 'loading' };
  private session: SessionInfo | null = null;
  private recorder: PhraseRecorder | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private countdown: ReturnType<typeof setInterval> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  /** The result screen a countdown was started from. */
  private pending: { ask: AskOk; index: number } | null = null;
  /** Bumped on every state change so a slow reply cannot overwrite a newer screen. */
  private epoch = 0;

  constructor(
    private glasses: Glasses,
    private api: Backend,
    private settings: () => Settings,
    private hooks: ControllerHooks = {},
    private tz: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {
    glasses.onInput((i) => void this.input(i));
    glasses.onAudio((pcm) => this.audio(pcm));
  }

  get current(): View {
    return this.view;
  }

  private get guest(): Contact | null {
    const s = this.settings();
    return s.contacts[s.guestIndex] ?? s.contacts[0] ?? null;
  }

  private log(line: string): void {
    this.hooks.onLog?.(line);
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.countdown) clearInterval(this.countdown);
    this.timer = this.countdown = null;
  }

  private async set(view: View, autoIdleMs?: number): Promise<void> {
    this.clearTimers();
    this.epoch++;
    this.view = view;
    if (autoIdleMs) this.timer = setTimeout(() => void this.home(), autoIdleMs);
    await this.paint();
  }

  private async paint(): Promise<void> {
    const screen = renderScreen(this.view, this.tz);
    this.hooks.onLens?.(screen);
    // Visible in the simulator's console log, so a script can read the lens as text.
    if (import.meta.env?.DEV) console.debug(`[lens:${this.view.kind}] ${screenLines(screen).join(' | ')}`);
    try {
      await this.glasses.show(screen);
    } catch (e) {
      this.log(`Lens update failed: ${(e as Error).message}`);
    }
  }

  private notice(title: string, lines: string[] = []): Promise<void> {
    return this.set({ kind: 'message', title, lines }, NOTICE_TIMEOUT_MS);
  }

  /** Back to the starting screen for the current connection state. */
  async home(): Promise<void> {
    await this.stopMic();
    const s = this.session;
    if (!s) return this.set({ kind: 'message', title: 'CANNOT REACH PENCIL', lines: ['Is the backend running?'] });
    if (!s.connected) return this.set({ kind: 'connect', code: s.pairCode });
    return this.set({ kind: 'idle', guest: this.guest, demo: s.calendarMode === 'demo', speech: s.speech });
  }

  /** Call when contacts or the default guest change on the phone. */
  async settingsChanged(): Promise<void> {
    if (this.view.kind === 'idle') await this.home();
  }

  async start(): Promise<void> {
    await this.paint();
    await this.refreshSession();
    await this.home();
    // While waiting for sign-in, notice the moment it completes.
    this.poll = setInterval(() => {
      if (this.view.kind === 'connect' || (this.view.kind === 'message' && !this.session)) {
        void this.refreshSession().then(() => {
          const connected = this.session?.connected;
          if ((this.view.kind === 'connect' && connected) || (this.view.kind === 'message' && this.session)) void this.home();
          else if (this.view.kind === 'connect' && this.session?.pairCode !== this.view.code) void this.home();
        });
      }
    }, SESSION_POLL_MS);
  }

  stop(): void {
    this.clearTimers();
    if (this.poll) clearInterval(this.poll);
  }

  async refreshSession(): Promise<SessionInfo | null> {
    const r = await this.api.session();
    this.session = r.ok ? r : null;
    this.hooks.onSession?.(this.session);
    return this.session;
  }

  async input(input: Input): Promise<void> {
    const v = this.view;
    if (input === 'background') {
      // Leaving the app must never leave a mic open or an invite half-sent.
      if (v.kind === 'listening' || v.kind === 'confirm') await this.home();
      return;
    }
    if (input === 'double') {
      if (v.kind === 'idle' || v.kind === 'connect' || v.kind === 'loading') await this.glasses.exit();
      else if (v.kind !== 'booking') await this.home();
      return;
    }
    switch (v.kind) {
      case 'idle':
        if (input === 'tap') await this.listen();
        return;
      case 'listening':
        if (input === 'tap') await this.finishListening('tap');
        return;
      case 'result':
        if (input === 'tap') await this.confirm(v.ask, v.index);
        else if (v.ask.options.length > 0) {
          const n = v.ask.options.length;
          const index = Math.max(0, Math.min(n - 1, v.index + (input === 'down' ? 1 : -1)));
          if (index !== v.index) await this.set({ ...v, index }, RESULT_TIMEOUT_MS);
        }
        return;
      case 'confirm':
        if (input === 'tap') {
          // Back to the list, so another time can be picked without asking again.
          this.log('Cancelled before sending.');
          if (this.pending) await this.set({ kind: 'result', ...this.pending }, RESULT_TIMEOUT_MS);
          else await this.home();
        }
        return;
      case 'booked':
      case 'message':
        if (input === 'tap') await this.home();
        return;
      default:
        return; // loading, connect, checking, booking: nothing to do
    }
  }

  // ---- read: hear a time, check the calendar -----------------------------

  private async listen(): Promise<void> {
    if (!this.session?.speech) {
      return this.notice('SPEECH IS OFF', ['Type the time on the phone.']);
    }
    this.recorder = new PhraseRecorder();
    await this.set({ kind: 'listening' });
    const mine = this.epoch;
    const opened = await this.glasses.mic(true);
    if (mine !== this.epoch) return;
    // Arriving audio is the proof that the mic is open, whatever the host
    // answered. If no frame shows up shortly, say so instead of listening to nothing.
    this.timer = setTimeout(
      () => {
        if (mine !== this.epoch || !this.recorder || this.recorder.seconds > 0) return;
        this.log('No audio arrived from the microphone.');
        void this.stopMic().then(() => this.notice('MIC NOT AVAILABLE', ['Type the time on the phone.']));
      },
      opened ? MIC_START_MS : MIC_START_MS / 2,
    );
  }

  private audio(pcm: Uint8Array): void {
    if (this.view.kind !== 'listening' || !this.recorder) return;
    const stop = this.recorder.push(pcm);
    if (stop) void this.finishListening(stop);
  }

  private async stopMic(): Promise<void> {
    if (this.recorder) {
      this.recorder = null;
      await this.glasses.mic(false);
    }
  }

  private async finishListening(why: string): Promise<void> {
    const rec = this.recorder;
    if (!rec || this.view.kind !== 'listening') return;
    await this.stopMic();
    if (!rec.hasSpeech) {
      this.log(`Heard nothing (${rec.seconds.toFixed(1)} s, stopped by ${why}).`);
      return this.notice('DID NOT CATCH THAT', ['Tap and say the day and time.']);
    }
    this.log(`Captured ${rec.seconds.toFixed(1)} s of audio (stopped by ${why}).`);
    await this.query({ audioBase64: toBase64(rec.wav()) });
  }

  /** Typed fallback from the phone page. */
  async askText(text: string): Promise<void> {
    if (!this.session?.connected || !text.trim()) return;
    // Never interrupt an invite that is counting down or being sent.
    if (this.view.kind === 'confirm' || this.view.kind === 'booking') return;
    await this.stopMic();
    await this.query({ text });
  }

  private async query(input: { audioBase64?: string; text?: string }): Promise<void> {
    await this.set({ kind: 'checking' });
    const mine = this.epoch;
    const s = this.settings();
    const t0 = Date.now();
    const r = await this.api.ask({ ...input, tz: this.tz, contacts: s.contacts, defaultGuest: this.guest });
    if (mine !== this.epoch) return; // the wearer moved on
    if (!r.ok) return this.fail(r);
    this.log(`Heard "${r.transcript}" -> ${r.status.toUpperCase()} ${r.requestedLabel} (${Date.now() - t0} ms)`);
    await this.set({ kind: 'result', ask: r, index: 0 }, RESULT_TIMEOUT_MS);
  }

  private async fail(e: ApiError): Promise<void> {
    this.log(`${e.error}: ${e.message}${e.transcript ? ` (heard "${e.transcript}")` : ''}`);
    if (e.error === 'not_connected' || e.error === 'unauthorized') {
      await this.refreshSession();
      if (this.session && !this.session.connected) return this.home();
    }
    const heard = e.transcript ? wrap(`Heard: "${e.transcript}"`, undefined, 1) : [];
    const titles: Partial<Record<ApiError['error'], string>> = {
      no_time: 'NO TIME HEARD',
      no_speech: 'DID NOT CATCH THAT',
      past: 'ALREADY PASSED',
      no_guest: 'NO GUEST SET',
      stt_failed: 'SPEECH FAILED',
      stt_not_configured: 'SPEECH IS OFF',
      not_connected: 'CALENDAR NOT CONNECTED',
    };
    return this.notice(titles[e.error] ?? 'SOMETHING WENT WRONG', [...heard, ...wrap(e.message)]);
  }

  // ---- write: confirm, then create the event and send the invite ----------

  private async confirm(ask: AskOk, index: number): Promise<void> {
    const option = ask.options[index];
    if (!option) return this.home();
    const guest = ask.guest;
    if (!guest) return this.notice('NO GUEST SET', ['Pick a guest on the phone.']);

    // One tap books, but the wearer gets a short window to take it back
    // before anything is written or emailed.
    this.pending = { ask, index };
    // The bar shrinks twice a second; the number changes once a second.
    const steps = CONFIRM_SECONDS * 2;
    let left = steps;
    const view = (): View => ({
      kind: 'confirm',
      option,
      guest,
      durationMin: ask.durationMin,
      secondsLeft: Math.ceil(left / 2),
      left: left / steps,
    });
    await this.set(view());
    const mine = this.epoch;
    this.countdown = setInterval(() => {
      if (mine !== this.epoch) return;
      left--;
      if (left > 0) {
        this.view = view();
        void this.paint();
      } else {
        void this.send(ask, index);
      }
    }, 500);
  }

  private async send(ask: AskOk, index: number): Promise<void> {
    const option = ask.options[index];
    const guest = ask.guest!;
    await this.set({ kind: 'booking' });
    const mine = this.epoch;
    const r = await this.api.book({
      start: option.start,
      durationMin: ask.durationMin,
      guest,
      tz: this.tz,
      hostName: this.settings().hostName || undefined,
    });
    if (mine !== this.epoch) return;
    if (!r.ok) return this.fail(r);
    if (r.status === 'taken') {
      this.log(`${option.label} was taken since it was shown. Offering new times.`);
      // The day outline is from before the slot filled up, so it is dropped.
      const next: AskOk = { ...ask, status: 'busy', conflict: r.conflict, options: r.options, day: undefined };
      return this.set({ kind: 'result', ask: next, index: 0, taken: true }, RESULT_TIMEOUT_MS);
    }
    this.log(
      r.demo
        ? `Booked ${r.label} with ${guest.name} in the sample calendar (no email sent).`
        : `Invite sent to ${guest.email} for ${r.label}${r.alreadyExisted ? ' (already existed)' : ''}.`,
    );
    await this.set(
      { kind: 'booked', start: option.start, guest, durationMin: ask.durationMin, demo: r.demo, strip: bookedStrip(ask, option, this.tz) },
      NOTICE_TIMEOUT_MS,
    );
  }
}
