import { describe, expect, it } from 'vitest';
import type { AskOk } from '../shared/types.ts';
import { bookedStrip, fit, HEAD_COLS, MAX_COLS, MAX_ROWS, renderScreen, screenLines, stripFor, TAG_COLS, wrap, type View } from '../src/lens.ts';

const TZ = 'America/New_York';
/** Sunday November 29, 2026, 10:00 in New York. */
const NOW = new Date('2026-11-29T15:00:00.000Z');
const sam = { name: 'Sam Lee', email: 'sam@example.com' };
/** A half-hour slot on Thursday December 3 (or another day), New York time. */
const opt = (hour: number, minute = 0, requested = false, day = 3) => {
  const start = Date.UTC(2026, 11, day, hour + 5, minute);
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + 30 * 60_000).toISOString(),
    label: 'server label',
    ...(requested ? { requested } : {}),
  };
};
const busy: AskOk = {
  ok: true,
  transcript: 'Thursday at three',
  status: 'busy',
  requestedLabel: 'THU DEC 3  3:00 PM',
  requestedStart: opt(15).start,
  day: {
    start: '2026-12-03T14:00:00.000Z',
    end: '2026-12-03T23:00:00.000Z',
    busy: [
      { start: '2026-12-03T14:00:00.000Z', end: '2026-12-03T14:30:00.000Z' },
      { start: '2026-12-03T17:00:00.000Z', end: '2026-12-03T18:00:00.000Z' },
      { start: '2026-12-03T20:00:00.000Z', end: '2026-12-03T21:00:00.000Z' },
    ],
  },
  conflict: 'Supplier call until 4:00 PM',
  durationMin: 30,
  guest: sam,
  options: [opt(16), opt(14, 30), opt(15, 0, false, 4)],
  demo: false,
};
const free: AskOk = {
  ...busy,
  status: 'free',
  conflict: undefined,
  requestedStart: opt(13).start,
  options: [opt(13, 0, true), opt(13, 30), opt(13, 0, false, 4)],
};
const longest = { name: 'Bartholomew Featherstonehaugh-Wolfeschlegelstein', email: 'b@example.com' };

const screens: Record<string, View> = {
  loading: { kind: 'loading' },
  connect: { kind: 'connect', code: 'K7M2QX' },
  idle: { kind: 'idle', guest: sam, demo: false, speech: true },
  'idle, sample calendar, no guest, no speech': { kind: 'idle', guest: null, demo: true, speech: false },
  'idle, longest guest': { kind: 'idle', guest: longest, demo: true, speech: true },
  listening: { kind: 'listening' },
  checking: { kind: 'checking' },
  busy: { kind: 'result', ask: busy, index: 0 },
  free: { kind: 'result', ask: free, index: 0 },
  'day only': { kind: 'result', ask: { ...busy, status: 'day', requestedLabel: 'THU DEC 3', conflict: undefined }, index: 1 },
  'just taken': { kind: 'result', ask: { ...busy, day: undefined }, index: 0, taken: true },
  'no openings': { kind: 'result', ask: { ...busy, options: [] }, index: 0 },
  'no guest': { kind: 'result', ask: { ...busy, guest: null }, index: 0 },
  'longest names': {
    kind: 'result',
    ask: {
      ...busy,
      guest: longest,
      demo: true,
      conflict: 'Quarterly planning.. until 12:00 PM',
      durationMin: 120,
      requestedStart: '2026-09-30T16:30:00.000Z',
      options: [opt(10, 30, false, 23), opt(12, 30, false, 24), opt(11, 30, false, 31)],
    },
    index: 2,
  },
  'a long thing said': { kind: 'result', ask: { ...free, transcript: 'could we maybe do some time on thursday at around three in the afternoon' }, index: 0 },
  confirm: { kind: 'confirm', option: busy.options[0], guest: longest, durationMin: 120, secondsLeft: 3, left: 1 },
  booking: { kind: 'booking' },
  booked: { kind: 'booked', start: busy.options[0].start, guest: sam, durationMin: 30, demo: false },
  'booked, sample': { kind: 'booked', start: busy.options[0].start, guest: longest, durationMin: 90, demo: true },
  message: { kind: 'message', title: 'NO TIME HEARD', lines: ['Heard: "sounds good to me"', 'No day or time heard. Try', '"Thursday at 3".'] },
  'longest title': { kind: 'message', title: 'CALENDAR NOT CONNECTED', lines: ['Pair again on the phone.'] },
};

const show = (v: View) => renderScreen(v, TZ, NOW);
const lines = (v: View) => screenLines(show(v));

describe('every screen fits its zones', () => {
  it.each(Object.entries(screens))('%s', (_name, view) => {
    const s = show(view);
    expect(s.head.length).toBeLessThanOrEqual(HEAD_COLS);
    expect(s.head.endsWith('..'), 'the headline is never cut short').toBe(false);
    expect(s.tag.length).toBeLessThanOrEqual(TAG_COLS);
    expect(s.rows.length).toBeLessThanOrEqual(MAX_ROWS);
    for (const text of [s.detail, s.foot, ...s.rows.map((r) => r.text)]) expect(text.length).toBeLessThanOrEqual(MAX_COLS);
    for (const text of [s.head, s.tag, s.detail, s.foot, ...s.rows.map((r) => r.text)]) expect(text).toMatch(/^[\x20-\x7e]*$/); // ASCII only
  });
});

describe('what the wearer reads', () => {
  it('busy: the answer, what is in the way, the choices, then what a tap does', () => {
    expect(lines(screens.busy)).toEqual([
      'BUSY  Thu Dec 3, 3:00 PM',
      'Supplier call until 4:00 PM',
      '> 4:00 PM   1 hr later',
      '  2:30 PM   30 min earlier',
      '  Fri 3:00 PM   next day',
      'Tap: invite Sam, 30 min',
    ]);
  });
  it('free: the asked-for time is the first choice, and what was heard is shown', () => {
    expect(lines(screens.free).slice(0, 4)).toEqual([
      'FREE  Thu Dec 3, 1:00 PM',
      'Heard "Thursday at three"',
      '> 1:00 PM   as asked',
      '  1:30 PM   30 min later',
    ]);
  });
  it('a long phrase is shortened inside its quotes, and an hour is called an hour', () => {
    const s = show({ kind: 'result', ask: { ...free, durationMin: 60, transcript: 'Friday at 10 for an hour with Alex please' }, index: 0 });
    expect(s.detail).toBe('Heard "Friday at 10 for an hour with.."');
    expect(s.foot).toBe('Tap: invite Sam, 1 hr');
  });
  it('only the selected choice is bright, and the cursor follows it', () => {
    const s = show({ kind: 'result', ask: busy, index: 2 });
    expect(s.rows.map((r) => r.on)).toEqual([false, false, true]);
    expect(s.rows[0].text.startsWith(' ')).toBe(true);
    expect(s.rows[2].text).toBe('> Fri 3:00 PM   next day');
  });
  it('today and tomorrow are named', () => {
    const on = (requestedStart: string) => show({ kind: 'result', ask: { ...busy, requestedStart }, index: 0 }).head;
    expect(on('2026-11-30T20:00:00.000Z')).toBe('BUSY  Tomorrow, 3:00 PM');
    expect(on('2026-11-29T20:00:00.000Z')).toBe('BUSY  Today, 3:00 PM');
  });
  it('a day-only request lists times without comparisons', () => {
    const s = show(screens['day only']);
    expect(s.head).toBe('OPEN  Thu Dec 3');
    expect(s.rows.map((r) => r.text)).toEqual(['  4:00 PM', '> 2:30 PM', '  Fri 3:00 PM']);
  });
  it('the countdown names who and when, and its bar shrinks', () => {
    const at = (left: number) => show({ kind: 'confirm', option: busy.options[0], guest: sam, durationMin: 30, secondsLeft: Math.ceil(left * 3), left });
    expect(screenLines(at(2 / 3))).toEqual([
      'SENDING IN 2',
      'Nothing is sent until this runs out.',
      'Sam Lee',
      'Thu Dec 3, 4:00 PM   30 min',
      '='.repeat(20),
      'Tap to cancel.',
    ]);
    expect(at(1).rows[2].text.length).toBeGreaterThan(at(0.5).rows[2].text.length);
    expect(at(1 / 6).rows[2].text.length).toBeGreaterThan(0);
  });
  it('sample mode never claims an email went out', () => {
    const text = lines(screens['booked, sample']).join('\n');
    expect(text).not.toContain('INVITE SENT');
    expect(text).toContain('no email');
    expect(show(screens['booked, sample']).tag).toBe('sample data');
  });
  it('a real booking says where the invite went', () => {
    expect(lines(screens.booked)).toEqual(['INVITE SENT', 'Emailed to sam@example.com', 'Sam Lee', 'Thu Dec 3, 4:00 PM   30 min', 'Tap for another.']);
  });
});

describe('the day strip', () => {
  it('places busy blocks, the asked time and the cursor within working hours', () => {
    const s = stripFor(busy, 0, TZ)!;
    const near = (a: [number, number] | null, b: [number, number]) => {
      expect(a![0]).toBeCloseTo(b[0], 5);
      expect(a![1]).toBeCloseTo(b[1], 5);
    };
    expect(s.busy).toHaveLength(3);
    near(s.busy[2], [6 / 9, 7 / 9]); // 3 to 4 PM in a 9-to-6 day
    near(s.asked, [6 / 9, 6.5 / 9]);
    near(s.pick, [7 / 9, 7.5 / 9]); // the 4:00 PM choice
    expect(s.labels.map((l) => l.text)).toEqual(['9a', '12p', '3p', '6p']);
  });
  it('shows no cursor for a choice on another day, and no asked time for a day-only request', () => {
    expect(stripFor(busy, 2, TZ)!.pick).toBeNull();
    expect(stripFor({ ...busy, status: 'day' }, 0, TZ)!.asked).toBeNull();
  });
  it('after a booking, fills in the new meeting and marks it', () => {
    const s = bookedStrip(busy, busy.options[0], TZ)!;
    expect(s.busy).toHaveLength(4);
    expect(s.asked![0]).toBeCloseTo(7 / 9, 5);
    expect(s.pick).toBeNull();
    expect(bookedStrip(busy, busy.options[2], TZ), 'a meeting on another day').toBeNull();
  });
  it('is left out when the day is not known', () => {
    expect(stripFor({ ...busy, day: undefined }, 0, TZ)).toBeNull();
    expect(show(screens['just taken']).strip).toBeNull();
  });
});

describe('text helpers', () => {
  it('fit strips what the lens font may lack', () => {
    expect(fit('Café “déjà vu” — 3 PM ✓')).toBe('Cafe "deja vu" - 3 PM');
  });
  it('fit shortens with two dots', () => {
    const out = fit('x'.repeat(80));
    expect(out).toHaveLength(MAX_COLS);
    expect(out.endsWith('..')).toBe(true);
  });
  it('wrap breaks at words and caps the line count', () => {
    expect(wrap('No day or time heard. Try "Thursday at 3".', 36)).toEqual(['No day or time heard. Try "Thursday', 'at 3".']);
    expect(wrap('one two three four five six seven eight nine ten eleven twelve thirteen fourteen', 20, 2)).toHaveLength(2);
  });
});
