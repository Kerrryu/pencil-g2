import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { DemoCalendar } from '../server/calendar.ts';
import { ask, book, eventIdFor } from '../server/pencil.ts';
import { DEFAULT_HOURS } from '../server/slots.ts';

const TZ = 'America/New_York';
/** Wednesday 2 Dec 2026, 10:15. The sample week has "Supplier call" Thursdays 3-4 PM. */
const NOW = DateTime.fromObject({ year: 2026, month: 12, day: 2, hour: 10, minute: 15 }, { zone: TZ }).toJSDate();
const sam = { name: 'Sam Lee', email: 'sam@example.com' };
const input = (text: string) => ({ text, tz: TZ, contacts: [sam], defaultGuest: sam });

describe('the day outline sent with an answer', () => {
  it('covers working hours of the asked-for day and lists what is busy', async () => {
    const tz = 'America/New_York';
    const now = DateTime.fromObject({ year: 2026, month: 12, day: 2, hour: 10 }, { zone: tz }).toJSDate();
    const r = await ask(new DemoCalendar(tz), { text: 'Thursday at 3', tz, contacts: [], defaultGuest: null }, now, DEFAULT_HOURS);
    if (!r.ok) throw new Error(r.message);
    expect(r.requestedStart).toBe('2026-12-03T20:00:00.000Z');
    expect(r.day?.start).toBe('2026-12-03T14:00:00.000Z'); // 9 AM
    expect(r.day?.end).toBe('2026-12-03T23:00:00.000Z'); // 6 PM
    expect(r.day?.busy).toContainEqual({ start: '2026-12-03T20:00:00.000Z', end: '2026-12-03T21:00:00.000Z' }); // Supplier call
    for (const b of r.day?.busy ?? []) expect(b.start >= r.day!.start && b.end <= r.day!.end).toBe(true);
  });
});

describe('ask', () => {
  it('reports a conflict with its title and end, and offers alternatives', async () => {
    const r = await ask(new DemoCalendar(TZ), input('Thursday at three'), NOW, DEFAULT_HOURS);
    expect(r).toMatchObject({
      ok: true,
      status: 'busy',
      requestedLabel: 'TOMORROW  3:00 PM',
      conflict: 'Supplier call until 4:00 PM',
      durationMin: 30,
      guest: sam,
      demo: true,
    });
    if (!r.ok) throw new Error();
    expect(r.options.map((o) => o.label)).toEqual(['TOMORROW  4:00 PM', 'TOMORROW  2:30 PM', 'FRI DEC 4  3:00 PM']);
  });

  it('puts the asked-for time first when it is free', async () => {
    const r = await ask(new DemoCalendar(TZ), input('Thursday at two'), NOW, DEFAULT_HOURS);
    if (!r.ok) throw new Error();
    expect(r.status).toBe('free');
    expect(r.options[0]).toMatchObject({ requested: true, label: 'TOMORROW  2:00 PM' });
    expect(r.options.length).toBeGreaterThan(1);
  });

  it('lists openings when only a day is said', async () => {
    const r = await ask(new DemoCalendar(TZ), input('Friday'), NOW, DEFAULT_HOURS);
    if (!r.ok) throw new Error();
    expect(r.status).toBe('day');
    expect(r.requestedLabel).toBe('FRI DEC 4');
    expect(r.options).toHaveLength(3);
  });

  it('a longer meeting can turn free into busy', async () => {
    const r = await ask(new DemoCalendar(TZ), input('Thursday at 2:30 for an hour'), NOW, DEFAULT_HOURS);
    expect(r.ok && r.status).toBe('busy');
  });

  it('explains what it could not use', async () => {
    expect(await ask(new DemoCalendar(TZ), input('sounds good'), NOW, DEFAULT_HOURS)).toMatchObject({
      ok: false,
      error: 'no_time',
      transcript: 'sounds good',
    });
    expect(await ask(new DemoCalendar(TZ), input('today at 9 am'), NOW, DEFAULT_HOURS)).toMatchObject({
      ok: false,
      error: 'past',
    });
  });
});

describe('book', () => {
  const slot = (h: number, m = 0) =>
    DateTime.fromObject({ year: 2026, month: 12, day: 3, hour: h, minute: m }, { zone: TZ }).toUTC().toISO()!;

  it('creates the event, then shows that time as busy', async () => {
    const cal = new DemoCalendar(TZ);
    const r = await book(cal, { start: slot(14), durationMin: 30, guest: sam, tz: TZ }, 's1', NOW, DEFAULT_HOURS);
    expect(r).toMatchObject({ ok: true, status: 'booked', label: 'TOMORROW  2:00 PM', alreadyExisted: false });
    const again = await ask(cal, input('Thursday at two'), NOW, DEFAULT_HOURS);
    expect(again.ok && again.status).toBe('busy');
  });

  it('a repeated request does not create a second event', async () => {
    const cal = new DemoCalendar(TZ);
    const req = { start: slot(14), durationMin: 30, guest: sam, tz: TZ };
    const a = await book(cal, req, 's1', NOW, DEFAULT_HOURS);
    const b = await book(cal, req, 's1', NOW, DEFAULT_HOURS);
    if (!a.ok || !b.ok || a.status !== 'booked' || b.status !== 'booked') throw new Error();
    expect(b.eventId).toBe(a.eventId);
    expect(b.alreadyExisted).toBe(true);
    const busy = await cal.busy(DateTime.fromISO(slot(14)), DateTime.fromISO(slot(14, 30)));
    expect(busy).toHaveLength(1);
  });

  it('refuses a slot that filled up since it was shown, and offers others', async () => {
    const cal = new DemoCalendar(TZ);
    // Someone else takes 2:00 PM after the lens showed it as free.
    await book(cal, { start: slot(14), durationMin: 30, guest: { name: 'Ann', email: 'ann@example.com' }, tz: TZ }, 'other', NOW, DEFAULT_HOURS);
    const r = await book(cal, { start: slot(14), durationMin: 30, guest: sam, tz: TZ }, 's1', NOW, DEFAULT_HOURS);
    if (!r.ok || r.status !== 'taken') throw new Error(JSON.stringify(r));
    expect(r.options.length).toBeGreaterThan(0);
    expect(r.options.every((o) => o.start !== slot(14))).toBe(true);
  });

  it('rejects bad input before touching the calendar', async () => {
    const cal = new DemoCalendar(TZ);
    const base = { start: slot(14), durationMin: 30, guest: sam, tz: TZ };
    expect(await book(cal, { ...base, guest: { name: 'x', email: 'not-an-email' } }, 's', NOW, DEFAULT_HOURS)).toMatchObject({ error: 'no_guest' });
    expect(await book(cal, { ...base, durationMin: 5 }, 's', NOW, DEFAULT_HOURS)).toMatchObject({ error: 'bad_request' });
    expect(await book(cal, { ...base, start: 'nonsense' }, 's', NOW, DEFAULT_HOURS)).toMatchObject({ error: 'bad_request' });
    expect(await book(cal, { ...base, start: '2026-12-01T15:00:00.000Z' }, 's', NOW, DEFAULT_HOURS)).toMatchObject({ error: 'past' });
  });
});

describe('eventIdFor', () => {
  it('is stable, Google-safe, and differs per booking', () => {
    const a = eventIdFor('s1', '2026-12-03T19:00:00.000Z', 30, 'Sam@Example.com');
    expect(a).toBe(eventIdFor('s1', '2026-12-03T19:00:00.000Z', 30, 'sam@example.com'));
    expect(a).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(a).not.toBe(eventIdFor('s1', '2026-12-03T19:30:00.000Z', 30, 'sam@example.com'));
    expect(a).not.toBe(eventIdFor('s2', '2026-12-03T19:00:00.000Z', 30, 'sam@example.com'));
  });
});
