/**
 * Turns a short spoken phrase ("Thursday at three with Sam") into a concrete
 * request: a start time in the wearer's zone, a duration and a guest.
 *
 * Speech-to-text output varies ("3", "three", "3:30", "three thirty"), so the
 * phrase is normalised to digits first and then handed to chrono-node.
 */
import * as chrono from 'chrono-node';
import { DateTime } from 'luxon';
import type { Contact } from '../shared/types.ts';

export type ParseResult =
  | {
      ok: true;
      /** 'time': a specific start. 'day': only a day (and maybe part of day) was said. */
      kind: 'time' | 'day';
      start: DateTime;
      durationMin: number;
      guest: Contact | null;
    }
  | { ok: false; reason: 'no_time' | 'past' };

const HOURS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const MINUTES: Record<string, number> = {
  'oh five': 5, ten: 10, fifteen: 15, twenty: 20, 'twenty five': 25, thirty: 30,
  'thirty five': 35, forty: 40, 'forty five': 45, fifty: 50, 'fifty five': 55,
};
const SMALL: Record<string, number> = {
  ...HOURS, fifteen: 15, twenty: 20, thirty: 30, 'forty five': 45, forty: 40, fifty: 50, sixty: 60, ninety: 90,
};

const HOUR_WORD = Object.keys(HOURS).join('|');
const HOUR = `(?:${HOUR_WORD}|\\d{1,2})`;
const MIN_WORD = Object.keys(MINUTES).sort((a, b) => b.length - a.length).join('|');
const SMALL_WORD = Object.keys(SMALL).sort((a, b) => b.length - a.length).join('|');
const WEEKDAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)';

function hourOf(s: string): number {
  return HOURS[s] ?? Number(s);
}
function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Pulls "for an hour" / "45 minute call" out of the phrase so it is not read as a time. */
export function extractDuration(text: string): { text: string; durationMin: number | null } {
  const num = `(\\d{1,3}|${SMALL_WORD})`;
  const toNum = (s: string) => SMALL[s] ?? Number(s);
  const rules: Array<[RegExp, (m: RegExpMatchArray) => number]> = [
    [/\b(?:for )?(?:an|one|1) hour and (?:a )?half\b/, () => 90],
    [/\b(?:for )?(?:an|one|1) and a half hours?\b/, () => 90],
    [/\b(?:for )?half (?:an |a )?hour\b/, () => 30],
    [/\b(?:for )?(?:a )?quarter (?:of an )?hour\b/, () => 15],
    [new RegExp(`\\bfor ${num} hours?\\b`), (m) => toNum(m[1]) * 60],
    [/\b(?:for )?(?:an|one|1) hour(?: long)?\b/, () => 60],
    [/\b(?:for )?(?:two|2) hours?\b/, () => 120],
    [new RegExp(`\\bfor ${num} (?:minutes?|mins?)\\b`), (m) => toNum(m[1])],
    [new RegExp(`\\b${num} (?:minutes?|mins?)(?= (?:meeting|call|chat|catch up|sync|slot)\\b)`), (m) => toNum(m[1])],
  ];
  for (const [re, fn] of rules) {
    const m = text.match(re);
    if (m) {
      const d = fn(m);
      if (Number.isFinite(d) && d >= 10 && d <= 240) {
        return { text: text.replace(re, ' ').replace(/\s+/g, ' ').trim(), durationMin: d };
      }
    }
  }
  return { text, durationMin: null };
}

/** Rewrites spoken forms into the digit forms chrono-node reads reliably. */
export function normalize(raw: string): string {
  let t = ` ${raw.toLowerCase()} `;
  t = t.replace(/[’‘]/g, "'").replace(/-/g, ' ');
  t = t.replace(/\b(\d{1,2})\.(\d{2})\b/g, '$1:$2');
  t = t.replace(/\b([ap])\.? ?m\b\.?/g, '$1m');
  t = t.replace(/[?!,;.]/g, ' ').replace(/\s+/g, ' ');

  t = t.replace(/\b(?:noon|midday)\b/g, '12 pm');
  t = t.replace(new RegExp(`\\bnext week(?: on)? (${WEEKDAY})\\b`, 'g'), 'next $1');
  t = t.replace(new RegExp(`\\b(${WEEKDAY}) (?:of )?next week\\b`, 'g'), 'next $1');

  t = t.replace(new RegExp(`\\bhalf past (${HOUR})\\b`, 'g'), (_, h) => `at ${hourOf(h)}:30`);
  t = t.replace(new RegExp(`\\b(?:a )?quarter past (${HOUR})\\b`, 'g'), (_, h) => `at ${hourOf(h)}:15`);
  t = t.replace(new RegExp(`\\b(?:a )?quarter (?:to|till|of) (${HOUR})\\b`, 'g'), (_, h) => {
    const hr = hourOf(h) - 1;
    return `at ${hr <= 0 ? 12 : hr}:45`;
  });

  // "three thirty" / "3 30" -> "3:30"
  t = t.replace(new RegExp(`\\b(${HOUR}) (${MIN_WORD})\\b`, 'g'), (_, h, m) => `${hourOf(h)}:${pad(MINUTES[m])}`);
  t = t.replace(/\b(\d{1,2}) (\d{2})(?= ?(?:am|pm)?\b)(?! (?:minutes?|mins?|hours?))/g, (all, h, m) =>
    Number(h) <= 12 && Number(m) < 60 ? `${h}:${m}` : all,
  );
  t = t.replace(new RegExp(`\\b(${HOUR}) o'? ?clock\\b`, 'g'), (_, h) => `${hourOf(h)}:00`);

  // Bare number words only become digits where they clearly mean a clock time.
  t = t.replace(new RegExp(`\\b(at|around|about|by|say|maybe|like|or) (${HOUR_WORD})\\b`, 'g'), (_, p, h) => `${p} ${HOURS[h]}`);
  t = t.replace(new RegExp(`\\b(${HOUR_WORD})(?= ?(?:am|pm|in the (?:morning|afternoon|evening)|tonight)\\b)`, 'g'), (_, h) => `${HOURS[h]}`);

  // "around 3" / "about 3" read better to the parser as "at 3".
  t = t.replace(/\b(?:around|about|say|maybe|like) (\d{1,2}(?::\d{2})?)\b/g, 'at $1');
  // A bare "3:30" with no "at" is still a time.
  return t.replace(/\s+/g, ' ').trim();
}

/** Finds a contact whose first or full name is spoken in the phrase. */
export function findGuest(text: string, contacts: Contact[]): Contact | null {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ')} `;
  let best: Contact | null = null;
  let bestLen = 0;
  for (const c of contacts) {
    const full = c.name.trim().toLowerCase();
    if (!full) continue;
    const first = full.split(/\s+/)[0];
    for (const cand of [full, first]) {
      if (cand.length >= 2 && t.includes(` ${cand} `) && cand.length > bestLen) {
        best = c;
        bestLen = cand.length;
      }
    }
  }
  return best;
}

/**
 * With no AM/PM said, people booking meetings mean working hours:
 * "at three" is 3 PM, "at nine" is 9 AM.
 */
function workdayHour(hour: number): number {
  if (hour >= 1 && hour <= 7) return hour + 12;
  return hour;
}

export function parseUtterance(
  raw: string,
  now: Date,
  tz: string,
  contacts: Contact[] = [],
  defaultGuest: Contact | null = null,
): ParseResult {
  const nowLocal = DateTime.fromJSDate(now).setZone(tz);
  const guest = findGuest(raw, contacts) ?? defaultGuest;

  const dur = extractDuration(normalize(raw));
  const text = dur.text;
  const durationMin = dur.durationMin ?? 30;

  // chrono works on a "wall clock" reference: we hand it the wearer's local
  // time as if it were UTC, then rebuild the result in the real zone.
  const fakeRef = new Date(
    Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day, nowLocal.hour, nowLocal.minute, nowLocal.second),
  );
  const results = chrono.parse(text, { instant: fakeRef, timezone: 0 }, { forwardDate: true });
  if (results.length === 0) return { ok: false, reason: 'no_time' };

  // Prefer the result that carries a clock time; chrono may split "the 3rd at 2".
  const r = results.find((x) => x.start.isCertain('hour')) ?? results[0];
  const s = r.start;
  const dayCertain = s.isCertain('day');
  const weekdayCertain = s.isCertain('weekday');
  const saidNext = /\bnext\b/.test(r.text) || new RegExp(`\\bnext ${WEEKDAY}\\b`).test(text);

  let date = DateTime.fromObject(
    { year: s.get('year')!, month: s.get('month')!, day: s.get('day')! },
    { zone: tz },
  );
  if (!date.isValid) return { ok: false, reason: 'no_time' };

  if (!s.isCertain('hour')) {
    // Only a day: "Thursday", "tomorrow afternoon".
    if (!dayCertain && !weekdayCertain) return { ok: false, reason: 'no_time' };
    let hour = 0;
    if (/\bafternoon\b/.test(text)) hour = 12;
    else if (/\b(?:evening|tonight)\b/.test(text)) hour = 17;
    let start = date.set({ hour, minute: 0, second: 0, millisecond: 0 });
    if (weekdayCertain && !dayCertain && !saidNext) {
      // chrono skips to next week once today's noon has passed; "Thursday" said
      // on Thursday morning still means today.
      const earlier = start.minus({ days: 7 });
      if (earlier.endOf('day') > nowLocal) start = earlier;
    }
    if (start.endOf('day') < nowLocal) return { ok: false, reason: 'past' };
    return { ok: true, kind: 'day', start, durationMin, guest };
  }

  let hour = s.get('hour')!;
  const minute = s.get('minute') ?? 0;
  if (!s.isCertain('meridiem') && hour <= 12) hour = workdayHour(hour);
  let start = date.set({ hour, minute, second: 0, millisecond: 0 });

  // chrono chose the date before we applied the working-hours rule, so it may
  // have skipped a day or a week too far. Pull back if the earlier one is still ahead.
  if (!dayCertain && !saidNext) {
    const step = weekdayCertain ? { days: 7 } : { days: 1 };
    const earlier = start.minus(step);
    if (earlier > nowLocal) start = earlier;
    else if (start <= nowLocal) start = start.plus(step);
  }
  if (start <= nowLocal) return { ok: false, reason: 'past' };
  return { ok: true, kind: 'time', start, durationMin, guest };
}
