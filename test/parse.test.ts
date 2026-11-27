import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { extractDuration, findGuest, normalize, parseUtterance } from '../server/parse.ts';

const TZ = 'America/New_York';
/** Wednesday 2 Dec 2026, 10:15 in New York. */
const NOW = DateTime.fromObject({ year: 2026, month: 12, day: 2, hour: 10, minute: 15 }, { zone: TZ }).toJSDate();
const sam = { name: 'Sam Lee', email: 'sam@example.com' };
const alex = { name: 'Alex Chen', email: 'alex@example.com' };

function at(text: string, now: Date = NOW, tz = TZ): string {
  const r = parseUtterance(text, now, tz, [sam, alex], sam);
  if (!r.ok) return `FAIL:${r.reason}`;
  return `${r.kind} ${r.start.toFormat('ccc yyyy-LL-dd HH:mm')} ${r.durationMin}`;
}

describe('spoken times', () => {
  it.each([
    ['Thursday at three', 'time Thu 2026-12-03 15:00 30'],
    ['Thursday at 3', 'time Thu 2026-12-03 15:00 30'],
    ['Can you do Thursday at three?', 'time Thu 2026-12-03 15:00 30'],
    ['How about Thursday at 3 p.m.', 'time Thu 2026-12-03 15:00 30'],
    ['thursday at three thirty', 'time Thu 2026-12-03 15:30 30'],
    ['Thursday at 3:30 PM', 'time Thu 2026-12-03 15:30 30'],
    ['Thursday, half past three', 'time Thu 2026-12-03 15:30 30'],
    ['Thursday at quarter to four', 'time Thu 2026-12-03 15:45 30'],
    ['tomorrow at ten', 'time Thu 2026-12-03 10:00 30'],
    ['tomorrow at 10:30', 'time Thu 2026-12-03 10:30 30'],
    ['tomorrow at nine a.m.', 'time Thu 2026-12-03 09:00 30'],
    ['Friday at noon', 'time Fri 2026-12-04 12:00 30'],
    ['Friday at eleven', 'time Fri 2026-12-04 11:00 30'],
    ['Friday at two o clock', 'time Fri 2026-12-04 14:00 30'],
    ["Friday at 2 o'clock", 'time Fri 2026-12-04 14:00 30'],
    ['Monday at 15:00', 'time Mon 2026-12-07 15:00 30'],
    ['next Tuesday at 2', 'time Tue 2026-12-08 14:00 30'],
    ['next week Wednesday at 2', 'time Wed 2026-12-09 14:00 30'],
    ['December 10th at 4', 'time Thu 2026-12-10 16:00 30'],
    ['Thursday around three', 'time Thu 2026-12-03 15:00 30'],
    ['Thursday at 8', 'time Thu 2026-12-03 08:00 30'],
    ['Thursday at 7 pm', 'time Thu 2026-12-03 19:00 30'],
  ])('%s', (text, want) => expect(at(text)).toBe(want));
});

describe('times relative to now', () => {
  it('"at three" later today stays today', () => expect(at('at three')).toBe('time Wed 2026-12-02 15:00 30'));
  it('"today at 4"', () => expect(at('today at 4')).toBe('time Wed 2026-12-02 16:00 30'));
  it('"at nine" after nine means tomorrow', () => expect(at('at nine')).toBe('time Thu 2026-12-03 09:00 30'));
  it('a weekday named on that same day, still ahead, is today', () =>
    expect(at('Wednesday at 3')).toBe('time Wed 2026-12-02 15:00 30'));
  it('a weekday named on that same day, already past, is next week', () =>
    expect(at('Wednesday at 9')).toBe('time Wed 2026-12-09 09:00 30'));
  it('an explicit time earlier today is refused', () => expect(at('today at 9 am')).toBe('FAIL:past'));
  it('works late in the evening', () => {
    const late = DateTime.fromObject({ year: 2026, month: 11, day: 26, hour: 20, minute: 36 }, { zone: TZ }).toJSDate();
    expect(at('Thursday at three', late)).toBe('time Thu 2026-12-03 15:00 30');
    expect(at('tomorrow at three', late)).toBe('time Fri 2026-11-27 15:00 30');
    expect(at('at three', late)).toBe('time Fri 2026-11-27 15:00 30');
  });
  it('uses the wearer zone, not the server zone', () => {
    // 10:15 in New York is 00:15 the next day in Tokyo.
    expect(at('tomorrow at ten', NOW, 'Asia/Tokyo')).toBe('time Fri 2026-12-04 10:00 30');
  });
});

describe('day only', () => {
  it('"Thursday"', () => expect(at('Thursday')).toBe('day Thu 2026-12-03 00:00 30'));
  it('"sometime tomorrow"', () => expect(at('sometime tomorrow')).toBe('day Thu 2026-12-03 00:00 30'));
  it('"Friday afternoon"', () => expect(at('Friday afternoon')).toBe('day Fri 2026-12-04 12:00 30'));
  it('today named by weekday is today', () => expect(at('Wednesday')).toBe('day Wed 2026-12-02 00:00 30'));
});

describe('no usable time', () => {
  it.each(['', 'hello there', 'sounds good to me', 'the two of us should talk'])('%j', (text) =>
    expect(at(text)).toBe('FAIL:no_time'),
  );
});

describe('duration', () => {
  it.each([
    ['Thursday at three for an hour', 'time Thu 2026-12-03 15:00 60'],
    ['Thursday at three for one hour', 'time Thu 2026-12-03 15:00 60'],
    ['Thursday at three for 45 minutes', 'time Thu 2026-12-03 15:00 45'],
    ['Thursday at three for fifteen minutes', 'time Thu 2026-12-03 15:00 15'],
    ['a 45 minute call Thursday at 3', 'time Thu 2026-12-03 15:00 45'],
    ['Thursday at three for half an hour', 'time Thu 2026-12-03 15:00 30'],
    ['Thursday at 3 for an hour and a half', 'time Thu 2026-12-03 15:00 90'],
    ['Thursday at 3 for two hours', 'time Thu 2026-12-03 15:00 120'],
  ])('%s', (text, want) => expect(at(text)).toBe(want));

  it('leaves the phrase alone when no duration is said', () =>
    expect(extractDuration('thursday at 3')).toEqual({ text: 'thursday at 3', durationMin: null }));
});

describe('guest', () => {
  it('falls back to the default guest', () => {
    const r = parseUtterance('Thursday at three', NOW, TZ, [sam, alex], sam);
    expect(r.ok && r.guest).toEqual(sam);
  });
  it('picks a named contact by first name', () => {
    const r = parseUtterance('Thursday at three with Alex', NOW, TZ, [sam, alex], sam);
    expect(r.ok && r.guest).toEqual(alex);
  });
  it('does not match a name inside another word', () =>
    expect(findGuest('the same time tomorrow', [sam])).toBeNull());
  it('is null with no contacts and no default', () => {
    const r = parseUtterance('Thursday at three', NOW, TZ);
    expect(r.ok && r.guest).toBeNull();
  });
});

describe('normalize', () => {
  it.each([
    ['Thursday at three.', 'thursday at 3'],
    ['three thirty', '3:30'],
    ['3.30 pm', '3:30 pm'],
    ['ten forty-five a.m.', '10:45 am'],
    ['one of us', 'one of us'],
  ])('%j -> %j', (a, b) => expect(normalize(a)).toBe(b));
});
