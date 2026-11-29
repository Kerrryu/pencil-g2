/**
 * The two things Pencil does, independent of HTTP and of which calendar is behind it:
 *   ask():  "Thursday at three" -> free or busy, plus nearby openings   (read)
 *   book(): create the event and send the invite, safely                (write)
 */
import { createHash } from 'node:crypto';
import { DateTime, IANAZone } from 'luxon';
import type { AskResponse, BookRequest, BookResponse, Contact, DayOutline } from '../shared/types.ts';
import type { Calendar } from './calendar.ts';
import { parseUtterance } from './parse.ts';
import {
  alternatives,
  blockAt,
  formatDay,
  formatSlot,
  formatTime,
  isFree,
  openingsOnDay,
  requestedOption,
  type Interval,
  type WorkHours,
} from './slots.ts';

/** How far ahead to read the calendar when looking for alternatives. */
const LOOKAHEAD_DAYS = 22;
/** Leaves room on one lens line for " until 12:00 PM". */
const TITLE_MAX = 20;

export function validZone(tz: unknown): tz is string {
  return typeof tz === 'string' && tz.length > 0 && IANAZone.isValidZone(tz);
}

export function validContact(c: unknown): c is Contact {
  if (!c || typeof c !== 'object') return false;
  const { name, email } = c as Record<string, unknown>;
  return (
    typeof name === 'string' &&
    name.trim().length > 0 &&
    name.length <= 80 &&
    typeof email === 'string' &&
    email.length <= 254 &&
    /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)
  );
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  // Two plain dots: the lens font is only guaranteed to have ASCII.
  return t.length <= max ? t : `${t.slice(0, max - 2).trimEnd()}..`;
}

async function conflictLine(cal: Calendar, busy: Interval[], start: DateTime, end: DateTime): Promise<string> {
  const block = blockAt(busy, start.toMillis(), end.toMillis());
  const title = await cal.titleAt(start, end);
  const what = title ? clip(title, TITLE_MAX) : 'Busy';
  if (!block) return what;
  const until = DateTime.fromMillis(block.end, { zone: start.zone });
  return until.hasSame(start, 'day') ? `${what} until ${formatTime(until)}` : `${what} all day`;
}

/** Working hours of the asked-for day and the busy blocks inside them. */
function dayOutline(busy: Interval[], day: DateTime, hours: WorkHours): DayOutline {
  const from = day.startOf('day').set({ hour: hours.startHour });
  const to = day.startOf('day').set({ hour: hours.endHour });
  const a = from.toMillis();
  const b = to.toMillis();
  return {
    start: from.toUTC().toISO()!,
    end: to.toUTC().toISO()!,
    busy: busy
      .filter((i) => i.end > a && i.start < b)
      .map((i) => ({ start: new Date(Math.max(i.start, a)).toISOString(), end: new Date(Math.min(i.end, b)).toISOString() })),
  };
}

export interface AskInput {
  text: string;
  tz: string;
  contacts: Contact[];
  defaultGuest: Contact | null;
}

export async function ask(cal: Calendar, input: AskInput, now: Date, hours: WorkHours): Promise<AskResponse> {
  const transcript = input.text.trim();
  const parsed = parseUtterance(transcript, now, input.tz, input.contacts, input.defaultGuest);
  if (!parsed.ok) {
    return parsed.reason === 'past'
      ? { ok: false, error: 'past', message: 'That time has already passed.', transcript }
      : { ok: false, error: 'no_time', message: 'No day or time heard. Try "Thursday at 3".', transcript };
  }
  const nowLocal = DateTime.fromJSDate(now).setZone(input.tz);
  const { start, durationMin, guest } = parsed;
  const from = start.startOf('day');
  const busy = await cal.busy(from, from.plus({ days: LOOKAHEAD_DAYS }));
  const base = {
    ok: true as const,
    transcript,
    durationMin,
    guest,
    demo: cal.demo,
    requestedStart: start.toUTC().toISO()!,
    day: dayOutline(busy, start, hours),
  };

  if (parsed.kind === 'day') {
    let options = openingsOnDay(busy, start, start.hour, durationMin, hours, nowLocal);
    if (options.length === 0) {
      // Nothing left that day: offer what comes next instead of a dead end.
      options = alternatives(busy, start.endOf('day'), durationMin, hours, nowLocal);
    }
    return { ...base, status: 'day', requestedLabel: formatDay(start, nowLocal), options };
  }

  const end = start.plus({ minutes: durationMin });
  const requestedLabel = formatSlot(start, nowLocal);
  if (isFree(busy, start.toMillis(), end.toMillis())) {
    return {
      ...base,
      status: 'free',
      requestedLabel,
      options: [requestedOption(start, durationMin, nowLocal), ...alternatives(busy, start, durationMin, hours, nowLocal, 2)],
    };
  }
  return {
    ...base,
    status: 'busy',
    requestedLabel,
    conflict: await conflictLine(cal, busy, start, end),
    options: alternatives(busy, start, durationMin, hours, nowLocal),
  };
}

/**
 * Event ids must use only a-v and 0-9. Hashing the booking itself means a
 * second tap, a retry after a dropped connection, or a double delivery of the
 * same request all land on the same event instead of creating another.
 */
export function eventIdFor(sessionId: string, startIso: string, durationMin: number, guestEmail: string): string {
  const h = createHash('sha256')
    .update(`${sessionId}|${startIso}|${durationMin}|${guestEmail.toLowerCase()}`)
    .digest('hex');
  return `pncl${h.slice(0, 40)}`;
}

export async function book(
  cal: Calendar,
  req: BookRequest & { hostName?: string },
  sessionId: string,
  now: Date,
  hours: WorkHours,
): Promise<BookResponse> {
  const start = DateTime.fromISO(req.start, { zone: 'utc' }).setZone(req.tz);
  if (!start.isValid || !Number.isFinite(req.durationMin) || req.durationMin < 10 || req.durationMin > 240) {
    return { ok: false, error: 'bad_request', message: 'That slot is not valid.' };
  }
  if (!validContact(req.guest)) {
    return { ok: false, error: 'no_guest', message: 'Pick a guest on the phone first.' };
  }
  const nowLocal = DateTime.fromJSDate(now).setZone(req.tz);
  if (start <= nowLocal) return { ok: false, error: 'past', message: 'That time has already passed.' };

  const end = start.plus({ minutes: req.durationMin });
  const label = formatSlot(start, nowLocal);
  const id = eventIdFor(sessionId, start.toUTC().toISO()!, req.durationMin, req.guest.email);

  // A repeat of a booking that already went through is a success, not a conflict with itself.
  const existing = await cal.findEvent(id);
  if (existing) {
    return { ok: true, status: 'booked', label, guest: req.guest, eventId: existing.id, htmlLink: existing.htmlLink, alreadyExisted: true, demo: cal.demo };
  }

  // The calendar may have changed since the lens showed this slot. Look again before writing.
  const from = start.startOf('day');
  const busy = await cal.busy(from, from.plus({ days: LOOKAHEAD_DAYS }));
  if (!isFree(busy, start.toMillis(), end.toMillis())) {
    return {
      ok: true,
      status: 'taken',
      conflict: await conflictLine(cal, busy, start, end),
      options: alternatives(busy, start, req.durationMin, hours, nowLocal),
      demo: cal.demo,
    };
  }

  const host = req.hostName?.trim();
  const created = await cal.createEvent({
    id,
    title: host ? `${req.guest.name} and ${clip(host, 40)}` : `Meeting with ${req.guest.name}`,
    description: 'Agreed in person and booked with Pencil on Even G2 glasses.',
    start,
    end,
    tz: req.tz,
    guest: req.guest,
  });
  return {
    ok: true,
    status: 'booked',
    label,
    guest: req.guest,
    eventId: created.id,
    htmlLink: created.htmlLink,
    alreadyExisted: created.alreadyExisted,
    demo: cal.demo,
  };
}
