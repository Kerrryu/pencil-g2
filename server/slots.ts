/** Pure availability logic: is a slot free, and which nearby slots are. */
import { DateTime } from 'luxon';
import type { SlotOption } from '../shared/types.ts';

export interface Interval {
  /** Epoch milliseconds. */
  start: number;
  end: number;
}

export interface WorkHours {
  /** Hour of day the first meeting may start, 0-23. */
  startHour: number;
  /** Hour of day by which meetings must end, 1-24. */
  endHour: number;
  /** ISO weekdays that count as working days, 1 = Monday. */
  days: number[];
}

export const DEFAULT_HOURS: WorkHours = { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] };

/** Slots are offered on the half hour. */
const GRID_MIN = 30;
/** Never offer something starting in the next few minutes. */
const LEAD_MIN = 5;
const HORIZON_DAYS = 21;

export function mergeBusy(busy: Interval[]): Interval[] {
  const sorted = busy.filter((b) => b.end > b.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const b of sorted) {
    const last = out[out.length - 1];
    if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
    else out.push({ ...b });
  }
  return out;
}

export function isFree(busy: Interval[], start: number, end: number): boolean {
  return !busy.some((b) => b.start < end && b.end > start);
}

/** The merged busy block that covers `at`, if any. */
export function blockAt(busy: Interval[], start: number, end: number): Interval | undefined {
  return mergeBusy(busy).find((b) => b.start < end && b.end > start);
}

function slotsOnDay(day: DateTime, durationMin: number, hours: WorkHours): DateTime[] {
  if (!hours.days.includes(day.weekday)) return [];
  const out: DateTime[] = [];
  let t = day.set({ hour: hours.startHour, minute: 0, second: 0, millisecond: 0 });
  const close = day.set({ hour: 0, minute: 0, second: 0, millisecond: 0 }).plus({ hours: hours.endHour });
  while (t.plus({ minutes: durationMin }) <= close) {
    out.push(t);
    t = t.plus({ minutes: GRID_MIN });
  }
  return out;
}

function freeSlotsOnDay(
  day: DateTime,
  busy: Interval[],
  durationMin: number,
  hours: WorkHours,
  now: DateTime,
): DateTime[] {
  const earliest = now.plus({ minutes: LEAD_MIN });
  return slotsOnDay(day, durationMin, hours).filter(
    (t) => t >= earliest && isFree(busy, t.toMillis(), t.plus({ minutes: durationMin }).toMillis()),
  );
}

export function formatDay(t: DateTime, now: DateTime): string {
  if (t.hasSame(now, 'day')) return 'TODAY';
  if (t.hasSame(now.plus({ days: 1 }), 'day')) return 'TOMORROW';
  return t.toFormat('ccc LLL d').toUpperCase();
}

export function formatTime(t: DateTime): string {
  return t.toFormat('h:mm a');
}

export function formatSlot(t: DateTime, now: DateTime): string {
  return `${formatDay(t, now)}  ${formatTime(t)}`;
}

function option(t: DateTime, durationMin: number, now: DateTime, requested = false): SlotOption {
  const o: SlotOption = {
    start: t.toUTC().toISO()!,
    end: t.plus({ minutes: durationMin }).toUTC().toISO()!,
    label: formatSlot(t, now),
  };
  if (requested) o.requested = true;
  return o;
}

/**
 * Alternatives around a requested start, most useful first:
 * the nearest opening after it, the nearest one before it on the same day,
 * and the same clock time on the next working day that has it free.
 */
export function alternatives(
  busy: Interval[],
  requested: DateTime,
  durationMin: number,
  hours: WorkHours,
  now: DateTime,
  max = 3,
): SlotOption[] {
  const picks: DateTime[] = [];
  const add = (t: DateTime | undefined) => {
    if (t && !picks.some((p) => p.toMillis() === t.toMillis()) && t.toMillis() !== requested.toMillis()) {
      picks.push(t);
    }
  };
  const day0 = requested.startOf('day');

  // Nearest after: same day first, then following days.
  let after: DateTime | undefined;
  for (let d = 0; d < HORIZON_DAYS && !after; d++) {
    const free = freeSlotsOnDay(day0.plus({ days: d }), busy, durationMin, hours, now);
    after = free.find((t) => t > requested);
  }
  add(after);

  // Nearest before, same day only.
  const sameDay = freeSlotsOnDay(day0, busy, durationMin, hours, now);
  add(sameDay.filter((t) => t < requested).pop());

  // Same clock time on a later working day, otherwise that day's first opening.
  const fromDay = (after && after > day0.endOf('day') ? after : requested).startOf('day');
  for (let d = 1; d < HORIZON_DAYS; d++) {
    const day = fromDay.plus({ days: d });
    const free = freeSlotsOnDay(day, busy, durationMin, hours, now);
    if (free.length === 0) continue;
    const sameClock = free.find((t) => t.hour === requested.hour && t.minute === requested.minute);
    add(sameClock ?? free[0]);
    break;
  }
  return picks.slice(0, max).map((t) => option(t, durationMin, now));
}

/** Up to three spread-out openings on one day: morning, midday, afternoon. */
export function openingsOnDay(
  busy: Interval[],
  day: DateTime,
  fromHour: number,
  durationMin: number,
  hours: WorkHours,
  now: DateTime,
): SlotOption[] {
  const free = freeSlotsOnDay(day.startOf('day'), busy, durationMin, hours, now).filter((t) => t.hour >= fromHour);
  if (free.length <= 3) return free.map((t) => option(t, durationMin, now));
  const picks: DateTime[] = [free[0]];
  for (const anchor of [12, 15]) {
    const t = free.find((x) => x.hour >= anchor && !picks.includes(x));
    if (t) picks.push(t);
  }
  for (const t of free) {
    if (picks.length >= 3) break;
    if (!picks.includes(t)) picks.push(t);
  }
  return picks
    .sort((a, b) => a.toMillis() - b.toMillis())
    .slice(0, 3)
    .map((t) => option(t, durationMin, now));
}

export function requestedOption(t: DateTime, durationMin: number, now: DateTime): SlotOption {
  return option(t, durationMin, now, true);
}
