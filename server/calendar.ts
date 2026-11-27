/**
 * The calendar the app reads and writes. Two implementations:
 * GoogleCalendar (server/google.ts) for real use, and DemoCalendar here,
 * a clearly labelled sample week so the app can be tried without an account.
 */
import { DateTime } from 'luxon';
import type { Contact } from '../shared/types.ts';
import type { Interval } from './slots.ts';

export interface NewEvent {
  /** Stable id so a retried tap cannot create a second event. */
  id: string;
  title: string;
  description: string;
  start: DateTime;
  end: DateTime;
  tz: string;
  guest: Contact;
}

export interface CreatedEvent {
  id: string;
  htmlLink?: string;
  alreadyExisted: boolean;
}

export interface Calendar {
  readonly demo: boolean;
  /** Busy blocks between two instants. */
  busy(from: DateTime, to: DateTime): Promise<Interval[]>;
  /** Title of whatever occupies a slot, if it can be read. Best effort. */
  titleAt(start: DateTime, end: DateTime): Promise<string | undefined>;
  /** An event previously created with this id, if it still exists. */
  findEvent(id: string): Promise<CreatedEvent | undefined>;
  /** Creates the event and emails the guest an invite. */
  createEvent(ev: NewEvent): Promise<CreatedEvent>;
}

interface DemoEvent {
  id: string;
  title: string;
  start: number;
  end: number;
}

/** Recurring sample meetings by ISO weekday: [startHour, startMin, minutes, title]. */
const SAMPLE_WEEK: Record<number, Array<[number, number, number, string]>> = {
  1: [[10, 0, 60, 'Team sync'], [12, 0, 60, 'Lunch'], [15, 30, 30, 'Stock check']],
  2: [[9, 0, 30, 'Stand-up'], [12, 0, 60, 'Lunch'], [14, 0, 90, 'Design review']],
  3: [[9, 0, 60, 'Weekly 1:1'], [12, 0, 60, 'Lunch'], [16, 0, 60, 'Vendor demo']],
  4: [[9, 0, 30, 'Stand-up'], [12, 0, 60, 'Lunch'], [15, 0, 60, 'Supplier call']],
  5: [[11, 0, 60, 'Planning'], [12, 0, 60, 'Lunch'], [16, 30, 30, 'Week wrap-up']],
};

/**
 * In-memory sample calendar. The same meetings repeat every week, so the demo
 * behaves the same on any date. Nothing leaves the machine and no invite is sent.
 */
export class DemoCalendar implements Calendar {
  readonly demo = true;
  private created: DemoEvent[] = [];

  constructor(private tz: string) {}

  setZone(tz: string): this {
    this.tz = tz;
    return this;
  }

  private sample(from: DateTime, to: DateTime): DemoEvent[] {
    const out: DemoEvent[] = [];
    let day = from.setZone(this.tz).startOf('day');
    const last = to.setZone(this.tz);
    while (day <= last) {
      for (const [h, m, mins, title] of SAMPLE_WEEK[day.weekday] ?? []) {
        const start = day.set({ hour: h, minute: m });
        out.push({
          id: `sample-${start.toISODate()}-${h}${m}`,
          title,
          start: start.toMillis(),
          end: start.plus({ minutes: mins }).toMillis(),
        });
      }
      day = day.plus({ days: 1 });
    }
    return out;
  }

  private all(from: DateTime, to: DateTime): DemoEvent[] {
    const a = from.toMillis();
    const b = to.toMillis();
    return [...this.sample(from, to), ...this.created].filter((e) => e.start < b && e.end > a);
  }

  async busy(from: DateTime, to: DateTime): Promise<Interval[]> {
    return this.all(from, to).map((e) => ({ start: e.start, end: e.end }));
  }

  async titleAt(start: DateTime, end: DateTime): Promise<string | undefined> {
    return this.all(start, end).sort((a, b) => a.start - b.start)[0]?.title;
  }

  async findEvent(id: string): Promise<CreatedEvent | undefined> {
    return this.created.some((e) => e.id === id) ? { id, alreadyExisted: true } : undefined;
  }

  async createEvent(ev: NewEvent): Promise<CreatedEvent> {
    const existing = await this.findEvent(ev.id);
    if (existing) return existing;
    this.created.push({ id: ev.id, title: ev.title, start: ev.start.toMillis(), end: ev.end.toMillis() });
    return { id: ev.id, alreadyExisted: false };
  }
}
