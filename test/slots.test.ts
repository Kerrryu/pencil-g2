import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { alternatives, blockAt, DEFAULT_HOURS, isFree, mergeBusy, openingsOnDay, type Interval } from '../server/slots.ts';

const TZ = 'America/New_York';
const t = (day: number, hour: number, minute = 0) =>
  DateTime.fromObject({ year: 2026, month: 12, day, hour, minute }, { zone: TZ });
const block = (day: number, h1: number, m1: number, h2: number, m2: number): Interval => ({
  start: t(day, h1, m1).toMillis(),
  end: t(day, h2, m2).toMillis(),
});
/** Wednesday 2 Dec 2026, 10:15. Thursday is the 3rd, Friday the 4th, Monday the 7th. */
const NOW = t(2, 10, 15);
const labels = (o: { label: string }[]) => o.map((x) => x.label);

describe('isFree', () => {
  const busy = [block(3, 15, 0, 16, 0)];
  it('overlap is busy', () => expect(isFree(busy, t(3, 15, 30).toMillis(), t(3, 16, 30).toMillis())).toBe(false));
  it('touching the end is free', () => expect(isFree(busy, t(3, 16).toMillis(), t(3, 16, 30).toMillis())).toBe(true));
  it('touching the start is free', () => expect(isFree(busy, t(3, 14, 30).toMillis(), t(3, 15).toMillis())).toBe(true));
});

describe('mergeBusy / blockAt', () => {
  it('joins back-to-back meetings into one block', () => {
    const busy = [block(3, 15, 0, 16, 0), block(3, 16, 0, 16, 30), block(3, 9, 0, 9, 30)];
    expect(mergeBusy(busy)).toHaveLength(2);
    expect(blockAt(busy, t(3, 15).toMillis(), t(3, 15, 30).toMillis())?.end).toBe(t(3, 16, 30).toMillis());
  });
});

describe('alternatives', () => {
  it('offers the next opening, the one before, and the same time next day', () => {
    const busy = [block(3, 15, 0, 16, 0)];
    expect(labels(alternatives(busy, t(3, 15), 30, DEFAULT_HOURS, NOW))).toEqual([
      'TOMORROW  4:00 PM',
      'TOMORROW  2:30 PM',
      'FRI DEC 4  3:00 PM',
    ]);
  });
  it('skips the weekend', () => {
    const busy = [block(4, 15, 0, 18, 0)];
    const alts = labels(alternatives(busy, t(4, 17), 30, DEFAULT_HOURS, NOW));
    expect(alts[0]).toBe('MON DEC 7  9:00 AM');
    expect(alts).toContain('FRI DEC 4  2:30 PM');
    expect(alts.some((l) => l.startsWith('SAT') || l.startsWith('SUN'))).toBe(false);
  });
  it('never offers a time that has passed or is about to', () => {
    const alts = alternatives([block(2, 11, 0, 12, 0)], t(2, 11), 30, DEFAULT_HOURS, NOW);
    for (const a of alts) expect(Date.parse(a.start)).toBeGreaterThan(NOW.plus({ minutes: 5 }).toMillis() - 1);
    expect(labels(alts)).toContain('TODAY  10:30 AM');
  });
  it('fits the meeting length before closing time', () => {
    const alts = alternatives([block(3, 15, 0, 17, 30)], t(3, 15), 60, DEFAULT_HOURS, NOW);
    for (const a of alts) {
      const end = DateTime.fromISO(a.end).setZone(TZ);
      expect(end.hour * 60 + end.minute).toBeLessThanOrEqual(18 * 60);
    }
  });
  it('returns nothing when the calendar is solid', () => {
    const solid = [{ start: t(1, 0).toMillis(), end: t(1, 0).plus({ days: 60 }).toMillis() }];
    expect(alternatives(solid, t(3, 15), 30, DEFAULT_HOURS, NOW)).toEqual([]);
  });
  it('gives distinct slots', () => {
    const alts = alternatives([block(3, 15, 0, 16, 0)], t(3, 15), 30, DEFAULT_HOURS, NOW);
    expect(new Set(alts.map((a) => a.start)).size).toBe(alts.length);
  });
});

describe('openingsOnDay', () => {
  it('spreads three openings across the day', () => {
    const busy = [block(3, 9, 0, 9, 30), block(3, 12, 0, 13, 0)];
    expect(labels(openingsOnDay(busy, t(3, 0), 0, 30, DEFAULT_HOURS, NOW))).toEqual([
      'TOMORROW  9:30 AM',
      'TOMORROW  1:00 PM',
      'TOMORROW  3:00 PM',
    ]);
  });
  it('honours "afternoon"', () => {
    const out = openingsOnDay([], t(3, 12), 12, 30, DEFAULT_HOURS, NOW);
    expect(out[0].label).toBe('TOMORROW  12:00 PM');
  });
  it('is empty on a weekend', () => expect(openingsOnDay([], t(5, 0), 0, 30, DEFAULT_HOURS, NOW)).toEqual([]));
});
