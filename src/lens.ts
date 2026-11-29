/**
 * What the wearer sees. One pure function from app state to a Screen, so every
 * screen can be unit-tested and kept inside the display budget.
 *
 * The G2 lens is 576x288, monochrome, with one font size. Hierarchy therefore
 * comes from position and brightness, and every screen uses the same zones:
 *
 *   head ........................ tag     what is going on (bright) | a small label
 *   detail                                context for the answer (dim)
 *   [ day strip ]                         the working day, busy blocks filled in
 *   row 1                                 up to three choices or facts;
 *   row 2                                 the selected one is bright, the rest dim
 *   row 3
 *   ------------------------------------
 *   foot                                  what a tap will do
 *
 * Text is plain ASCII only: the firmware font is not guaranteed to have more.
 */
import type { AskOk, Contact, SlotOption } from '../shared/types.ts';

/** Character budgets per zone. Checked by test/lens.test.ts for every screen. */
export const HEAD_COLS = 28;
export const TAG_COLS = 12;
export const MAX_COLS = 40;
export const MAX_ROWS = 3;

export interface Row {
  text: string;
  /** Bright (selected or important) rather than dim. */
  on: boolean;
}

/** The working day as fractions from 0 (start of work) to 1 (end of work). */
export interface Strip {
  busy: Array<[number, number]>;
  /** The time that was asked for. */
  asked: [number, number] | null;
  /** The choice the cursor is on, when it falls on this day. */
  pick: [number, number] | null;
  labels: Array<{ at: number; text: string }>;
}

export interface Screen {
  head: string;
  tag: string;
  detail: string;
  strip: Strip | null;
  rows: Row[];
  foot: string;
}

export type View =
  | { kind: 'loading' }
  | { kind: 'connect'; code?: string }
  | { kind: 'idle'; guest: Contact | null; demo: boolean; speech: boolean }
  | { kind: 'listening' }
  | { kind: 'checking' }
  | { kind: 'result'; ask: AskOk; index: number; taken?: boolean }
  | { kind: 'confirm'; option: SlotOption; guest: Contact; durationMin: number; secondsLeft: number; left: number }
  | { kind: 'booking' }
  | { kind: 'booked'; start: string; guest: Contact; durationMin: number; demo: boolean; strip?: Strip | null }
  | { kind: 'message'; title: string; lines: string[] };

/** Keeps to ASCII and to the line width. */
export function fit(s: string, max = MAX_COLS): string {
  const ascii = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[   ]/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+$/g, '');
  return ascii.length <= max ? ascii : `${ascii.slice(0, max - 2).trimEnd()}..`;
}

// ---- dates, in the wearer's time zone ---------------------------------------

interface When {
  /** yyyy-mm-dd, for comparing days. */
  key: string;
  dow: string;
  monthDay: string;
  time: string;
  /** Days since the Unix epoch of this calendar date. */
  dayNumber: number;
}

function when(iso: string | number | Date, tz: string): When {
  const d = new Date(iso);
  const p: Record<string, string> = {};
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  for (const part of f.formatToParts(d)) p[part.type] = part.value;
  const month = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'numeric' }).format(d);
  const key = `${p.year}-${month.padStart(2, '0')}-${p.day.padStart(2, '0')}`;
  return {
    key,
    dow: p.weekday,
    monthDay: `${p.month} ${p.day}`,
    time: `${p.hour}:${p.minute} ${p.dayPeriod}`,
    dayNumber: Math.round(Date.UTC(Number(p.year), Number(month) - 1, Number(p.day)) / 86_400_000),
  };
}

/** "Today", "Tomorrow" or "Thu Dec 3". */
function dayName(w: When, today: When): string {
  const diff = w.dayNumber - today.dayNumber;
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  return `${w.dow} ${w.monthDay}`;
}

/** "Thu Dec 3, 4:00 PM" */
export function slotName(iso: string, tz: string, now: Date): string {
  const w = when(iso, tz);
  return `${dayName(w, when(now, tz))}, ${w.time}`;
}

function length(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

function firstName(c: Contact): string {
  return c.name.trim().split(/\s+/)[0] ?? c.name;
}

// ---- the result screen ---------------------------------------------------------

/** One choice: the time, then how it relates to what was asked. */
function optionText(o: SlotOption, ask: AskOk, tz: string): string {
  const w = when(o.start, tz);
  const asked = when(ask.requestedStart, tz);
  const sameDay = w.key === asked.key;
  const days = w.dayNumber - asked.dayNumber;
  const clock = sameDay ? w.time : days > 0 && days < 7 ? `${w.dow} ${w.time}` : `${w.dow} ${w.monthDay}, ${w.time}`;
  if (ask.status === 'day') return clock;
  if (o.requested) return `${clock}   as asked`;
  if (sameDay) {
    const diff = Math.round((Date.parse(o.start) - Date.parse(ask.requestedStart)) / 60_000);
    return `${clock}   ${length(Math.abs(diff))} ${diff > 0 ? 'later' : 'earlier'}`;
  }
  return `${clock}   ${days === 1 ? 'next day' : days > 1 && days < 7 ? w.monthDay : ''}`.trimEnd();
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function hourLabel(ms: number, tz: string): string {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: true }).formatToParts(new Date(ms));
  const hour = p.find((x) => x.type === 'hour')?.value ?? '';
  const half = (p.find((x) => x.type === 'dayPeriod')?.value ?? '').toLowerCase().startsWith('p') ? 'p' : 'a';
  return `${hour}${half}`;
}

export function stripFor(ask: AskOk, index: number, tz: string): Strip | null {
  if (!ask.day) return null;
  const t0 = Date.parse(ask.day.start);
  const t1 = Date.parse(ask.day.end);
  const span = t1 - t0;
  if (!(span > 0)) return null;
  const range = (a: number, b: number): [number, number] | null => {
    const r: [number, number] = [clamp01((a - t0) / span), clamp01((b - t0) / span)];
    return r[1] > r[0] ? r : null;
  };
  const busy = ask.day.busy
    .map((b) => range(Date.parse(b.start), Date.parse(b.end)))
    .filter((r): r is [number, number] => r !== null);
  const start = Date.parse(ask.requestedStart);
  const asked = ask.status === 'day' ? null : range(start, start + ask.durationMin * 60_000);
  const o = ask.options[index];
  const pick = o && !o.requested ? range(Date.parse(o.start), Date.parse(o.end)) : null;
  // A label every third hour, always including the first hour.
  const labels: Strip['labels'] = [];
  const hours = Math.round(span / 3_600_000);
  for (let h = 0; h <= hours; h += 3) labels.push({ at: h / hours, text: hourLabel(t0 + h * 3_600_000, tz) });
  return { busy, asked, pick, labels };
}

/** The asked-for day once a slot on it has been booked: the new meeting is filled in and marked. */
export function bookedStrip(ask: AskOk, booked: SlotOption, tz: string): Strip | null {
  const day = stripFor({ ...ask, status: 'day' }, -1, tz);
  if (!day || !ask.day) return null;
  const t0 = Date.parse(ask.day.start);
  const span = Date.parse(ask.day.end) - t0;
  const from = (Date.parse(booked.start) - t0) / span;
  const to = (Date.parse(booked.end) - t0) / span;
  if (from < 0 || to > 1 || !(to > from)) return null;
  return { ...day, busy: [...day.busy, [from, to]], asked: [from, to] };
}

function resultScreen(v: Extract<View, { kind: 'result' }>, tz: string, now: Date): Screen {
  const { ask, index } = v;
  const asked = when(ask.requestedStart, tz);
  const day = dayName(asked, when(now, tz));
  const word = v.taken ? 'JUST TAKEN' : ask.status === 'free' ? 'FREE' : ask.status === 'busy' ? 'BUSY' : 'OPEN';
  const head = v.taken ? word : ask.status === 'day' ? `${word}  ${day}` : `${word}  ${day}, ${asked.time}`;
  // What was heard, shortened inside the quotes so the closing quote survives.
  const detail = ask.conflict && (ask.status === 'busy' || v.taken) ? ask.conflict : `Heard "${fit(ask.transcript, MAX_COLS - 8)}"`;
  const tag = ask.demo ? 'sample data' : '';
  const strip = stripFor(ask, index, tz);
  if (ask.options.length === 0) {
    return { head, tag, detail, strip, rows: [{ text: 'No openings in the next 3 weeks.', on: true }], foot: 'Tap to ask again.' };
  }
  const rows = ask.options.slice(0, MAX_ROWS).map((o, i) => ({
    text: `${i === index ? '>' : ' '} ${optionText(o, ask, tz)}`,
    on: i === index,
  }));
  const foot = ask.guest ? `Tap: invite ${firstName(ask.guest)}, ${length(ask.durationMin)}` : 'No guest set. Pick one on phone.';
  return { head, tag, detail, strip, rows, foot };
}

// ---- every screen ----------------------------------------------------------------

/** Width of the countdown bar when the full time is left. */
const BAR = 30;

export function screenFor(v: View, tz: string, now: Date = new Date()): Screen {
  const blank: Screen = { head: '', tag: '', detail: '', strip: null, rows: [], foot: '' };
  switch (v.kind) {
    case 'loading':
      return { ...blank, head: 'PENCIL', detail: 'Starting...' };
    case 'connect':
      return {
        ...blank,
        head: 'PENCIL',
        detail: 'Connect your calendar on the phone.',
        rows: v.code ? [{ text: `Code:  ${v.code}`, on: true }] : [],
      };
    case 'idle': {
      const guest = v.guest ? `Guest: ${v.guest.name}` : 'No guest set. Pick one on phone.';
      return {
        ...blank,
        head: 'PENCIL',
        tag: v.demo ? 'sample data' : '',
        detail: v.speech ? 'Tap, then say a day and time.' : 'Speech is off. Type on the phone.',
        rows: [
          { text: '"Thursday at three"', on: false },
          { text: '"Tomorrow at 10 for an hour"', on: false },
          { text: '"Friday afternoon with Alex"', on: false },
        ],
        foot: v.speech && v.guest ? `Tap to talk.  ${guest}` : guest,
      };
    }
    case 'listening':
      return { ...blank, head: 'LISTENING', detail: 'Say the day and time.', foot: 'Tap when done.' };
    case 'checking':
      return { ...blank, head: 'CHECKING' };
    case 'result':
      return resultScreen(v, tz, now);
    case 'confirm':
      return {
        ...blank,
        head: `SENDING IN ${v.secondsLeft}`,
        detail: 'Nothing is sent until this runs out.',
        rows: [
          { text: v.guest.name, on: true },
          { text: `${slotName(v.option.start, tz, now)}   ${length(v.durationMin)}`, on: true },
          { text: '='.repeat(Math.max(1, Math.round(clamp01(v.left) * BAR))), on: true },
        ],
        foot: 'Tap to cancel.',
      };
    case 'booking':
      return { ...blank, head: 'SENDING INVITE' };
    case 'booked':
      return {
        ...blank,
        head: v.demo ? 'BOOKED' : 'INVITE SENT',
        tag: v.demo ? 'sample data' : '',
        detail: v.demo ? 'Sample calendar: no email was sent.' : `Emailed to ${v.guest.email}`,
        strip: v.strip ?? null,
        rows: [
          { text: v.guest.name, on: true },
          { text: `${slotName(v.start, tz, now)}   ${length(v.durationMin)}`, on: true },
        ],
        foot: 'Tap for another.',
      };
    case 'message':
      return {
        ...blank,
        head: v.title,
        detail: v.lines[0] ?? '',
        rows: v.lines.slice(1, 1 + MAX_ROWS).map((text) => ({ text, on: false })),
        foot: 'Tap to try again.',
      };
  }
}

/** Applies the per-zone budgets. This is what is sent to the glasses. */
export function fitScreen(s: Screen): Screen {
  return {
    head: fit(s.head, HEAD_COLS),
    tag: fit(s.tag, TAG_COLS),
    detail: fit(s.detail),
    strip: s.strip,
    rows: s.rows.slice(0, MAX_ROWS).map((r) => ({ text: fit(r.text), on: r.on })),
    foot: fit(s.foot),
  };
}

export function renderScreen(v: View, tz: string, now: Date = new Date()): Screen {
  return fitScreen(screenFor(v, tz, now));
}

/** The screen's main text as plain lines, top to bottom (without the small tag). Used by logs and tests. */
export function screenLines(s: Screen): string[] {
  return [s.head, s.detail, ...s.rows.map((r) => r.text), s.foot].filter((l) => l.trim() !== '');
}

/** Splits a sentence into lens-width lines at word boundaries. */
export function wrap(text: string, max = MAX_COLS, maxLines = 2): string[] {
  const words = fit(text, 400).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= max) cur += ` ${w}`;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = fit(`${kept[maxLines - 1]} ${lines[maxLines]}`, max);
    return kept;
  }
  return lines;
}
