/**
 * What the wearer sees. One pure function from app state to a few lines of
 * text, so every screen can be unit-tested and kept inside the display budget.
 *
 * The G2 lens is 576x288 and monochrome. Rules followed here:
 *   - plain ASCII only (the firmware font is not guaranteed to have more)
 *   - one thing per screen, the answer on the first line
 *   - the last line always says what a tap will do
 */
import type { AskOk, Contact, SlotOption } from '../shared/types.ts';

/** Display budget. Checked by test/lens.test.ts for every screen. */
export const MAX_LINES = 7;
export const MAX_COLS = 36;

export type View =
  | { kind: 'loading' }
  | { kind: 'connect'; code?: string }
  | { kind: 'idle'; guest: Contact | null; demo: boolean; speech: boolean }
  | { kind: 'listening' }
  | { kind: 'checking' }
  | { kind: 'result'; ask: AskOk; index: number; taken?: boolean }
  | { kind: 'confirm'; option: SlotOption; guest: Contact; durationMin: number; secondsLeft: number }
  | { kind: 'booking' }
  | { kind: 'booked'; label: string; guest: Contact; durationMin: number; demo: boolean }
  | { kind: 'message'; title: string; lines: string[] };

/** Keeps to ASCII and to the line width. */
export function fit(s: string, max = MAX_COLS): string {
  const ascii = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+$/g, '');
  return ascii.length <= max ? ascii : `${ascii.slice(0, max - 2).trimEnd()}..`;
}

function firstName(c: Contact): string {
  return c.name.trim().split(/\s+/)[0] ?? c.name;
}

function actionLine(guest: Contact | null, durationMin: number): string {
  return guest ? `Tap: invite ${firstName(guest)}, ${durationMin} min` : 'No guest set. Pick one on phone.';
}

function resultLines(v: Extract<View, { kind: 'result' }>): string[] {
  const { ask, index } = v;
  const head = v.taken
    ? 'JUST TAKEN'
    : ask.status === 'free'
      ? `FREE  ${ask.requestedLabel}`
      : ask.status === 'busy'
        ? `BUSY  ${ask.requestedLabel}`
        : `OPEN  ${ask.requestedLabel}`;
  const lines = [head];
  if (ask.conflict && (ask.status === 'busy' || v.taken)) lines.push(ask.conflict);
  if (ask.options.length === 0) {
    lines.push('No openings in the next 3 weeks.', '', 'Tap to ask again.');
    return lines;
  }
  ask.options.forEach((o, i) => {
    const label = o.requested ? 'Book this time' : o.label;
    lines.push(`${i === index ? '>' : ' '} ${label}`);
  });
  lines.push(actionLine(ask.guest, ask.durationMin));
  return lines;
}

export function lensLines(v: View): string[] {
  switch (v.kind) {
    case 'loading':
      return ['PENCIL', 'Starting...'];
    case 'connect':
      return v.code
        ? ['PENCIL', 'Connect your calendar', 'on the phone.', '', `Code: ${v.code}`]
        : ['PENCIL', 'Connect your calendar', 'on the phone.'];
    case 'idle':
      return [
        v.demo ? 'PENCIL  (sample calendar)' : 'PENCIL',
        v.speech ? 'Tap, then say a day and time.' : 'Speech is off. Type on phone.',
        v.speech ? '"Thursday at three"' : '',
        '',
        v.guest ? `Guest: ${v.guest.name}` : 'No guest set. Pick one on phone.',
      ];
    case 'listening':
      return ['LISTENING...', 'Say the day and time.', '', 'Tap when done.'];
    case 'checking':
      return ['CHECKING...'];
    case 'result':
      return resultLines(v);
    case 'confirm':
      return [
        `SENDING INVITE IN ${v.secondsLeft}`,
        v.guest.name,
        `${v.option.label}, ${v.durationMin} min`,
        '',
        'Tap to cancel.',
      ];
    case 'booking':
      return ['SENDING INVITE...'];
    case 'booked':
      return [
        v.demo ? 'BOOKED  (sample, no email)' : 'INVITE SENT',
        v.guest.name,
        `${v.label}, ${v.durationMin} min`,
        '',
        'Tap for another.',
      ];
    case 'message':
      return [v.title, ...v.lines, '', 'Tap to try again.'];
  }
}

export function renderLens(v: View): string {
  return lensLines(v)
    .slice(0, MAX_LINES)
    .map((l) => fit(l))
    .join('\n');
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
