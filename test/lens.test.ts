import { describe, expect, it } from 'vitest';
import type { AskOk } from '../shared/types.ts';
import { fit, lensLines, MAX_COLS, MAX_LINES, renderLens, wrap, type View } from '../src/lens.ts';

const sam = { name: 'Sam Lee', email: 'sam@example.com' };
const opt = (label: string, requested = false) => ({
  start: '2026-12-03T21:00:00.000Z',
  end: '2026-12-03T21:30:00.000Z',
  label,
  ...(requested ? { requested } : {}),
});
const busy: AskOk = {
  ok: true,
  transcript: 'Thursday at three',
  status: 'busy',
  requestedLabel: 'THU DEC 3  3:00 PM',
  conflict: 'Supplier call until 4:00 PM',
  durationMin: 30,
  guest: sam,
  options: [opt('THU DEC 3  4:00 PM'), opt('THU DEC 3  2:30 PM'), opt('FRI DEC 4  3:00 PM')],
  demo: false,
};
const free: AskOk = {
  ...busy,
  status: 'free',
  conflict: undefined,
  options: [opt('THU DEC 3  3:00 PM', true), opt('THU DEC 3  3:30 PM'), opt('FRI DEC 4  3:00 PM')],
};
const longest = { name: 'Bartholomew Featherstonehaugh-Wolfeschlegelstein', email: 'b@example.com' };

const screens: Record<string, View> = {
  loading: { kind: 'loading' },
  connect: { kind: 'connect', code: 'K7M2QX' },
  idle: { kind: 'idle', guest: sam, demo: false, speech: true },
  'idle, sample calendar, no guest, no speech': { kind: 'idle', guest: null, demo: true, speech: false },
  listening: { kind: 'listening' },
  checking: { kind: 'checking' },
  busy: { kind: 'result', ask: busy, index: 0 },
  free: { kind: 'result', ask: free, index: 0 },
  'day only': { kind: 'result', ask: { ...busy, status: 'day', requestedLabel: 'THU DEC 3', conflict: undefined }, index: 1 },
  'just taken': { kind: 'result', ask: busy, index: 0, taken: true },
  'no openings': { kind: 'result', ask: { ...busy, options: [] }, index: 0 },
  'no guest': { kind: 'result', ask: { ...busy, guest: null }, index: 0 },
  'longest names': {
    kind: 'result',
    ask: { ...busy, guest: longest, conflict: 'Quarterly planning.. until 12:00 PM', requestedLabel: 'WED SEP 30  12:30 PM', durationMin: 120 },
    index: 2,
  },
  confirm: { kind: 'confirm', option: busy.options[0], guest: longest, durationMin: 120, secondsLeft: 3 },
  booking: { kind: 'booking' },
  booked: { kind: 'booked', label: 'THU DEC 3  4:00 PM', guest: sam, durationMin: 30, demo: false },
  'booked, sample': { kind: 'booked', label: 'THU DEC 3  4:00 PM', guest: longest, durationMin: 30, demo: true },
  message: { kind: 'message', title: 'NO TIME HEARD', lines: ['Heard: "sounds good to me"', 'No day or time heard. Try', '"Thursday at 3".'] },
};

describe('every screen fits the lens', () => {
  it.each(Object.entries(screens))('%s', (_name, view) => {
    const raw = lensLines(view);
    expect(raw.length, 'nothing is cut off the bottom').toBeLessThanOrEqual(MAX_LINES);
    const text = renderLens(view);
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(MAX_COLS);
    expect(text).toMatch(/^[\x20-\x7e\n]*$/); // ASCII only
    expect(text.length).toBeLessThan(1000); // SDK limit for one text container
  });
});

describe('what the wearer reads', () => {
  it('busy: answer first, then choices, then what a tap does', () => {
    expect(renderLens(screens.busy)).toBe(
      [
        'BUSY  THU DEC 3  3:00 PM',
        'Supplier call until 4:00 PM',
        '> THU DEC 3  4:00 PM',
        '  THU DEC 3  2:30 PM',
        '  FRI DEC 4  3:00 PM',
        'Tap: invite Sam, 30 min',
      ].join('\n'),
    );
  });
  it('free: the asked-for time is the first choice', () => {
    expect(renderLens(screens.free).split('\n').slice(0, 2)).toEqual(['FREE  THU DEC 3  3:00 PM', '> Book this time']);
  });
  it('the cursor follows the selection', () => {
    const lines = renderLens({ kind: 'result', ask: busy, index: 2 }).split('\n');
    expect(lines[2].startsWith(' ')).toBe(true);
    expect(lines[4]).toBe('> FRI DEC 4  3:00 PM');
  });
  it('the countdown names who and when before anything is sent', () => {
    const text = renderLens({ kind: 'confirm', option: busy.options[0], guest: sam, durationMin: 30, secondsLeft: 2 });
    expect(text).toBe(['SENDING INVITE IN 2', 'Sam Lee', 'THU DEC 3  4:00 PM, 30 min', '', 'Tap to cancel.'].join('\n'));
  });
  it('sample mode never claims an email went out', () => {
    expect(renderLens(screens['booked, sample'])).not.toContain('INVITE SENT');
    expect(renderLens(screens['booked, sample'])).toContain('no email');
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
    expect(wrap('No day or time heard. Try "Thursday at 3".')).toEqual(['No day or time heard. Try "Thursday', 'at 3".']);
    expect(wrap('one two three four five six seven eight nine ten eleven twelve thirteen fourteen', 20, 2)).toHaveLength(2);
  });
});
