import { DateTime } from 'luxon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoCalendar } from '../server/calendar.ts';
import { ask, book } from '../server/pencil.ts';
import { DEFAULT_HOURS } from '../server/slots.ts';
import type { ApiError, SessionInfo } from '../shared/types.ts';
import { CONFIRM_SECONDS, Controller, type Backend, type Settings } from '../src/controller.ts';
import type { Glasses, Input } from '../src/glasses.ts';
import { screenLines, type Screen } from '../src/lens.ts';

const TZ = 'America/New_York';
const NOW = DateTime.fromObject({ year: 2026, month: 12, day: 2, hour: 10, minute: 15 }, { zone: TZ }).toJSDate();
const sam = { name: 'Sam Lee', email: 'sam@example.com' };
const alex = { name: 'Alex Chen', email: 'alex@example.com' };

class FakeGlasses implements Glasses {
  readonly kind = 'even' as const;
  screens: string[] = [];
  micLog: boolean[] = [];
  micWorks = true;
  exits = 0;
  private inputCb: (i: Input) => void = () => {};
  private audioCb: (pcm: Uint8Array) => void = () => {};
  last: Screen | null = null;
  async show(screen: Screen) {
    this.last = screen;
    const text = screenLines(screen).join('\n');
    if (this.screens.at(-1) !== text) this.screens.push(text);
  }
  onInput(cb: (i: Input) => void) {
    this.inputCb = cb;
  }
  onAudio(cb: (pcm: Uint8Array) => void) {
    this.audioCb = cb;
  }
  async mic(on: boolean) {
    this.micLog.push(on);
    return this.micWorks;
  }
  async exit() {
    this.exits++;
  }
  async getItem() {
    return null;
  }
  async setItem() {}
  get screen() {
    return this.screens.at(-1) ?? '';
  }
  get micOpen() {
    return this.micLog.at(-1) === true;
  }
  /** A tap or swipe on the temple, then let the app react. */
  async do(input: Input) {
    this.inputCb(input);
    await vi.advanceTimersByTimeAsync(0);
  }
  /** Speak for `loud` frames then go quiet for `quiet` frames (100 ms each). */
  async say(loud: number, quiet: number) {
    const frame = (peak: number) => {
      const out = new Uint8Array(3200);
      const v = new DataView(out.buffer);
      for (let i = 0; i < 1600; i++) v.setInt16(i * 2, Math.round(peak * Math.sin(i / 5)), true);
      return out;
    };
    for (let i = 0; i < 3; i++) this.audioCb(frame(40));
    for (let i = 0; i < loud; i++) this.audioCb(frame(6000));
    for (let i = 0; i < quiet; i++) this.audioCb(frame(40));
    await vi.advanceTimersByTimeAsync(0);
  }
}

/** The real ask/book logic over the sample calendar, with speech replaced by a fixed transcript. */
function makeBackend(heard: string) {
  const cal = new DemoCalendar(TZ);
  const state = {
    heard,
    session: { ok: true, calendarMode: 'google', connected: true, speech: true, email: 'me@example.com' } as SessionInfo | ApiError,
    asks: [] as Array<{ audio: boolean; text?: string }>,
    books: 0,
    cal,
  };
  const backend: Backend = {
    session: async () => state.session,
    ask: async (req) => {
      state.asks.push({ audio: Boolean(req.audioBase64), text: req.text });
      return ask(cal, { text: req.text ?? state.heard, tz: req.tz, contacts: req.contacts, defaultGuest: req.defaultGuest }, NOW, DEFAULT_HOURS);
    },
    book: async (req) => {
      state.books++;
      return book(cal, req, 'session-1', NOW, DEFAULT_HOURS);
    },
  };
  return { backend, state };
}

async function setup(heard = 'Thursday at three', settings: Settings = { contacts: [sam, alex], guestIndex: 0, hostName: '' }) {
  const glasses = new FakeGlasses();
  const { backend, state } = makeBackend(heard);
  const log: string[] = [];
  const c = new Controller(glasses, backend, () => settings, { onLog: (l) => log.push(l) }, TZ);
  await c.start();
  return { glasses, state, c, log, settings };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('the main loop', () => {
  it('tap, speak, see busy, swipe, tap, invite sent', async () => {
    const { glasses, state, c } = await setup();
    expect(glasses.screen).toContain('Tap, then say a day and time.');
    expect(glasses.screen).toContain('Guest: Sam Lee');

    await glasses.do('tap');
    expect(glasses.screen).toContain('LISTENING');
    expect(glasses.micOpen).toBe(true);

    await glasses.say(12, 12); // ends by itself on the pause
    expect(glasses.micOpen).toBe(false);
    expect(state.asks).toEqual([{ audio: true, text: undefined }]);
    expect(glasses.screen.split('\n')).toEqual([
      'BUSY  Tomorrow, 3:00 PM',
      'Supplier call until 4:00 PM',
      '> 4:00 PM   1 hr later',
      '  2:30 PM   30 min earlier',
      '  Fri 3:00 PM   next day',
      'Tap: invite Sam, 30 min',
    ]);
    // The day strip marks the asked-for time and the choice under the cursor.
    expect(glasses.last?.strip?.asked).not.toBeNull();
    expect(glasses.last?.strip?.pick).not.toBeNull();

    await glasses.do('down');
    expect(glasses.screen).toContain('> 2:30 PM');
    await glasses.do('down');
    await glasses.do('down'); // stops at the last item
    expect(glasses.screen).toContain('> Fri 3:00 PM');
    expect(glasses.last?.strip?.pick, 'a choice on another day is not on this strip').toBeNull();
    await glasses.do('up');
    expect(glasses.screen).toContain('> 2:30 PM');

    await glasses.do('tap');
    expect(glasses.screen).toContain(`SENDING IN ${CONFIRM_SECONDS}`);
    expect(glasses.screen).toContain('Tomorrow, 2:30 PM   30 min');
    expect(state.books).toBe(0); // nothing is written during the countdown

    await vi.advanceTimersByTimeAsync(1000);
    expect(glasses.screen).toContain('SENDING IN 2');
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.books).toBe(1);
    expect(glasses.screen.split('\n').slice(0, 4)).toEqual(['BOOKED', 'Sample calendar: no email was sent.', 'Sam Lee', 'Tomorrow, 2:30 PM   30 min']);

    await glasses.do('tap');
    expect(c.current.kind).toBe('idle');
  });

  it('a tap during the countdown cancels and nothing is sent', async () => {
    const { glasses, state, c, log } = await setup();
    await glasses.do('tap');
    await glasses.say(12, 12);
    await glasses.do('tap');
    await vi.advanceTimersByTimeAsync(2500);
    expect(c.current.kind).toBe('confirm');
    await glasses.do('tap');
    // Back on the list of times, so a different one can be picked straight away.
    expect(c.current.kind).toBe('result');
    expect(glasses.screen).toContain('> 4:00 PM');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.books).toBe(0);
    expect(log).toContain('Cancelled before sending.');
    await glasses.do('down');
    await glasses.do('tap');
    await vi.advanceTimersByTimeAsync(CONFIRM_SECONDS * 1000);
    expect(state.books).toBe(1);
    expect(glasses.screen).toContain('Tomorrow, 2:30 PM   30 min');
  });

  it('a second tap ends listening early', async () => {
    const { glasses, state } = await setup();
    await glasses.do('tap');
    await glasses.say(8, 2);
    expect(glasses.micOpen).toBe(true);
    await glasses.do('tap');
    expect(glasses.micOpen).toBe(false);
    expect(state.asks).toHaveLength(1);
  });

  it('a spoken name picks that guest', async () => {
    const { glasses } = await setup('Thursday at two with Alex');
    await glasses.do('tap');
    await glasses.say(12, 12);
    expect(glasses.screen.split('\n')[0]).toBe('FREE  Tomorrow, 2:00 PM');
    expect(glasses.screen).toContain('Tap: invite Alex, 30 min');
  });

  it('typed text on the phone gives the same result without the mic', async () => {
    const { glasses, c, state } = await setup();
    await c.askText('Friday at 11');
    expect(state.asks).toEqual([{ audio: false, text: 'Friday at 11' }]);
    expect(glasses.screen.split('\n')[0]).toBe('BUSY  Fri Dec 4, 11:00 AM');
    expect(glasses.micLog).toEqual([]);
  });
});

describe('when things go wrong', () => {
  it('silence: closes the mic and says so, without calling the backend', async () => {
    const { glasses, state } = await setup();
    await glasses.do('tap');
    await glasses.say(0, 50);
    expect(glasses.micOpen).toBe(false);
    expect(glasses.screen).toContain('DID NOT CATCH THAT');
    expect(state.asks).toHaveLength(0);
  });

  it('no time in what was said: shows what it heard', async () => {
    const { glasses } = await setup('sounds good to me');
    await glasses.do('tap');
    await glasses.say(12, 12);
    expect(glasses.screen).toContain('NO TIME HEARD');
    expect(glasses.screen).toContain('Heard: "sounds good to me"');
    await glasses.do('tap');
    expect(glasses.screen).toContain('Tap, then say a day and time.');
  });

  it('the slot fills up during the countdown: offers new times instead of double-booking', async () => {
    const { glasses, state } = await setup('Thursday at two');
    await glasses.do('tap');
    await glasses.say(12, 12);
    expect(glasses.screen).toContain('FREE  Tomorrow, 2:00 PM');
    // Someone else books 2:00 PM before the wearer taps.
    const two = DateTime.fromObject({ year: 2026, month: 12, day: 3, hour: 14 }, { zone: TZ });
    await state.cal.createEvent({ id: 'other', title: 'Walk-in', description: '', start: two, end: two.plus({ minutes: 30 }), tz: TZ, guest: alex });
    await glasses.do('tap');
    await vi.advanceTimersByTimeAsync(CONFIRM_SECONDS * 1000);
    const lines = glasses.screen.split('\n');
    expect(lines[0]).toBe('JUST TAKEN');
    expect(lines[1]).toBe('Walk-in until 2:30 PM');
    expect(lines[2]).toBe('> 2:30 PM   30 min later');
  });

  it('no microphone: points to the phone and closes the mic', async () => {
    const { glasses, state } = await setup();
    glasses.micWorks = false;
    await glasses.do('tap');
    await vi.advanceTimersByTimeAsync(1300);
    expect(glasses.screen).toContain('MIC NOT AVAILABLE');
    expect(glasses.micOpen).toBe(false);
    expect(state.asks).toHaveLength(0);
  });

  it('a mic that opens but stays silent of frames is reported too', async () => {
    const { glasses } = await setup();
    await glasses.do('tap');
    await vi.advanceTimersByTimeAsync(2000);
    expect(glasses.screen).toContain('LISTENING');
    await vi.advanceTimersByTimeAsync(600);
    expect(glasses.screen).toContain('MIC NOT AVAILABLE');
  });

  it('audio arriving counts as an open mic even if the host said otherwise', async () => {
    const { glasses, state } = await setup();
    glasses.micWorks = false;
    await glasses.do('tap');
    await glasses.say(12, 12);
    expect(state.asks).toHaveLength(1);
    expect(glasses.screen).toContain('BUSY  Tomorrow, 3:00 PM');
    await vi.advanceTimersByTimeAsync(3000);
    expect(glasses.screen).toContain('BUSY  Tomorrow, 3:00 PM'); // the mic watchdog does not fire later
  });

  it('no guest: will not start a countdown', async () => {
    const { glasses, state } = await setup('Thursday at two', { contacts: [], guestIndex: 0, hostName: '' });
    expect(glasses.screen).toContain('No guest set. Pick one on phone.');
    await glasses.do('tap');
    await glasses.say(12, 12);
    await glasses.do('tap');
    expect(glasses.screen).toContain('NO GUEST SET');
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.books).toBe(0);
  });

  it('leaving the app closes the mic and cancels a pending invite', async () => {
    const a = await setup();
    await a.glasses.do('tap');
    await a.glasses.do('background');
    expect(a.glasses.micOpen).toBe(false);
    expect(a.c.current.kind).toBe('idle');

    const b = await setup();
    await b.glasses.do('tap');
    await b.glasses.say(12, 12);
    await b.glasses.do('tap');
    await b.glasses.do('background');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.state.books).toBe(0);
  });

  it('double tap: back to start from a result, hand back to the system from the start', async () => {
    const { glasses, c } = await setup();
    await glasses.do('tap');
    await glasses.say(12, 12);
    await glasses.do('double');
    expect(c.current.kind).toBe('idle');
    expect(glasses.exits).toBe(0);
    await glasses.do('double');
    expect(glasses.exits).toBe(1);
  });

  it('a result left on screen goes away by itself', async () => {
    const { glasses, c } = await setup();
    await glasses.do('tap');
    await glasses.say(12, 12);
    await vi.advanceTimersByTimeAsync(91_000);
    expect(c.current.kind).toBe('idle');
  });
});

describe('connecting', () => {
  it('shows the pairing code, then moves on once signed in', async () => {
    const glasses = new FakeGlasses();
    const { backend, state } = makeBackend('');
    state.session = { ok: true, calendarMode: 'google', connected: false, speech: true, pairCode: 'K7M2QX', pairUrl: 'http://localhost:8787/pair' };
    const c = new Controller(glasses, backend, () => ({ contacts: [sam], guestIndex: 0, hostName: '' }), {}, TZ);
    await c.start();
    expect(glasses.screen).toContain('Code:  K7M2QX');
    await glasses.do('tap'); // nothing to do yet
    expect(c.current.kind).toBe('connect');

    state.session = { ok: true, calendarMode: 'google', connected: true, speech: true };
    await vi.advanceTimersByTimeAsync(3100);
    expect(c.current.kind).toBe('idle');
    c.stop();
  });

  it('says when the backend is unreachable and recovers when it returns', async () => {
    const glasses = new FakeGlasses();
    const { backend, state } = makeBackend('');
    const ok = state.session;
    state.session = { ok: false, error: 'calendar_failed', message: 'offline' };
    const c = new Controller(glasses, backend, () => ({ contacts: [sam], guestIndex: 0, hostName: '' }), {}, TZ);
    await c.start();
    expect(glasses.screen).toContain('CANNOT REACH PENCIL');
    state.session = ok;
    await vi.advanceTimersByTimeAsync(3100);
    expect(c.current.kind).toBe('idle');
    c.stop();
  });
});
