/** Types shared by the web app (lens + phone page) and the backend. */

export interface Contact {
  name: string;
  email: string;
}

/** One bookable slot the lens can offer. */
export interface SlotOption {
  /** ISO 8601 instant, e.g. 2026-12-03T21:30:00.000Z */
  start: string;
  end: string;
  /** Short lens label in the wearer's time zone, e.g. "THU DEC 3  4:30 PM". */
  label: string;
  /** True when this is the exact time that was asked for. */
  requested?: boolean;
}

/** The working hours of one day, with what is already on the calendar. */
export interface DayOutline {
  /** ISO instants of the start and end of working hours that day. */
  start: string;
  end: string;
  busy: Array<{ start: string; end: string }>;
}

export type ErrorCode =
  | 'not_connected'
  | 'unauthorized'
  | 'no_speech'
  | 'no_time'
  | 'past'
  | 'no_guest'
  | 'stt_failed'
  | 'stt_not_configured'
  | 'calendar_failed'
  | 'bad_request';

export interface ApiError {
  ok: false;
  error: ErrorCode;
  /** One short line that fits on the lens. */
  message: string;
  transcript?: string;
}

export interface AskRequest {
  /** Base64 WAV (16 kHz, 16-bit, mono). Either this or `text`. */
  audioBase64?: string;
  /** Typed fallback, used by the phone page and by tests. */
  text?: string;
  /** IANA zone of the wearer, e.g. "America/New_York". */
  tz: string;
  contacts: Contact[];
  /** Guest used when the utterance names nobody. */
  defaultGuest: Contact | null;
}

export interface AskOk {
  ok: true;
  transcript: string;
  /**
   * free: the asked-for time is open.
   * busy: it collides with something.
   * day:  only a day was said, so these are openings on that day.
   */
  status: 'free' | 'busy' | 'day';
  /** What we understood, e.g. "THU DEC 3  3:00 PM" or "THU DEC 3". */
  requestedLabel: string;
  /** ISO instant of the time that was asked for (for a day-only request, a time on that day). */
  requestedStart: string;
  /** The asked-for day, so the lens can draw where the gaps are. */
  day?: DayOutline;
  /** Present when busy, e.g. "Supplier call until 4:00 PM". */
  conflict?: string;
  durationMin: number;
  guest: Contact | null;
  options: SlotOption[];
  /** True when the answer came from the built-in sample calendar. */
  demo: boolean;
}

export type AskResponse = AskOk | ApiError;

export interface BookRequest {
  start: string;
  durationMin: number;
  guest: Contact;
  tz: string;
}

export interface BookedOk {
  ok: true;
  status: 'booked';
  label: string;
  guest: Contact;
  eventId: string;
  htmlLink?: string;
  /** True when a retry found the event already created. */
  alreadyExisted: boolean;
  demo: boolean;
}

/** The slot filled up between asking and tapping. */
export interface TakenOk {
  ok: true;
  status: 'taken';
  conflict?: string;
  options: SlotOption[];
  demo: boolean;
}

export type BookResponse = BookedOk | TakenOk | ApiError;

export interface SessionInfo {
  ok: true;
  calendarMode: 'google' | 'demo';
  connected: boolean;
  email?: string;
  /** Short code to type on the pairing page. Only present while not connected. */
  pairCode?: string;
  pairUrl?: string;
  speech: boolean;
}

export interface NewSession {
  ok: true;
  token: string;
}
