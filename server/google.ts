/**
 * Google sign-in and Calendar calls, using plain fetch.
 *
 * The app only ever acts as the signed-in wearer: free/busy on their primary
 * calendar, and creating events there. Tokens stay on this server.
 */
import { DateTime } from 'luxon';
import type { Calendar, CreatedEvent, NewEvent } from './calendar.ts';
import type { Interval } from './slots.ts';

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  // Read busy blocks only.
  'https://www.googleapis.com/auth/calendar.freebusy',
  // Create the meeting and read the title of a conflicting event.
  'https://www.googleapis.com/auth/calendar.events',
];

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/calendar/v3';

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface GoogleTokens {
  refreshToken: string;
  accessToken: string;
  /** Epoch ms after which the access token must be refreshed. */
  expiresAt: number;
  email?: string;
}

export type FetchLike = typeof fetch;

export class GoogleError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
  /** The wearer must sign in again (revoked, or a 7-day test token expired). */
  get needsReconnect(): boolean {
    return this.status === 401 || /invalid_grant/.test(this.body);
  }
}

export function authUrl(cfg: GoogleConfig, state: string): string {
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    // Always ask, so Google returns a refresh token every time.
    prompt: 'consent',
    state,
  });
  return `${AUTH_URL}?${q}`;
}

function emailFromIdToken(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : undefined;
  } catch {
    return undefined;
  }
}

async function tokenRequest(body: Record<string, string>, f: FetchLike): Promise<any> {
  const res = await f(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const text = await res.text();
  if (!res.ok) throw new GoogleError('Google sign-in failed', res.status, text);
  return JSON.parse(text);
}

export async function exchangeCode(cfg: GoogleConfig, code: string, f: FetchLike = fetch): Promise<GoogleTokens> {
  const j = await tokenRequest(
    {
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: 'authorization_code',
    },
    f,
  );
  if (!j.refresh_token) throw new GoogleError('Google did not return a refresh token', 400, JSON.stringify(j));
  return {
    refreshToken: j.refresh_token,
    accessToken: j.access_token,
    expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 - 60_000,
    email: emailFromIdToken(j.id_token),
  };
}

export async function revoke(token: string, f: FetchLike = fetch): Promise<void> {
  await f(`${REVOKE_URL}?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => undefined);
}

export class GoogleCalendar implements Calendar {
  readonly demo = false;

  constructor(
    private cfg: GoogleConfig,
    private tokens: GoogleTokens,
    /** Called whenever the access token is refreshed, so it can be saved. */
    private onTokens: (t: GoogleTokens) => void = () => {},
    private f: FetchLike = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    if (Date.now() < this.tokens.expiresAt && this.tokens.accessToken) return this.tokens.accessToken;
    const j = await tokenRequest(
      {
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        refresh_token: this.tokens.refreshToken,
        grant_type: 'refresh_token',
      },
      this.f,
    );
    this.tokens = {
      ...this.tokens,
      accessToken: j.access_token,
      expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 - 60_000,
    };
    this.onTokens(this.tokens);
    return this.tokens.accessToken;
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
    const token = await this.accessToken();
    const res = await this.f(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* non-JSON error body */
    }
    return { status: res.status, json, text };
  }

  async busy(from: DateTime, to: DateTime): Promise<Interval[]> {
    const query = async (id: string) => {
      const r = await this.call('POST', '/freeBusy', {
        timeMin: from.toUTC().toISO(),
        timeMax: to.toUTC().toISO(),
        items: [{ id }],
      });
      if (r.status !== 200) throw new GoogleError('Could not read the calendar', r.status, r.text);
      const calendars = (r.json?.calendars ?? {}) as Record<string, { busy?: Array<{ start: string; end: string }>; errors?: unknown[] }>;
      return calendars[id] ?? Object.values(calendars)[0];
    };
    let cal = await query('primary');
    // The primary calendar's real id is the account's email address; fall back to it
    // if the "primary" shorthand is not accepted here.
    if ((!cal || cal.errors?.length) && this.tokens.email) cal = await query(this.tokens.email);
    if (!cal || cal.errors?.length) {
      throw new GoogleError('Could not read the calendar', 502, JSON.stringify(cal?.errors ?? 'no calendar in response'));
    }
    return (cal.busy ?? []).map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
  }

  async titleAt(start: DateTime, end: DateTime): Promise<string | undefined> {
    try {
      const q = new URLSearchParams({
        timeMin: start.toUTC().toISO()!,
        timeMax: end.toUTC().toISO()!,
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '10',
        fields: 'items(summary,transparency,status,start,attendees(self,responseStatus))',
      });
      const r = await this.call('GET', `/calendars/primary/events?${q}`);
      if (r.status !== 200) return undefined;
      for (const e of r.json?.items ?? []) {
        if (e.status === 'cancelled' || e.transparency === 'transparent') continue;
        if (!e.start?.dateTime) continue; // all-day events do not block
        const me = (e.attendees ?? []).find((a: any) => a.self);
        if (me?.responseStatus === 'declined') continue;
        if (typeof e.summary === 'string' && e.summary.trim()) return e.summary.trim();
      }
    } catch {
      /* the title is a nicety; busy/free does not depend on it */
    }
    return undefined;
  }

  async findEvent(id: string): Promise<CreatedEvent | undefined> {
    const r = await this.call('GET', `/calendars/primary/events/${encodeURIComponent(id)}?fields=id,status,htmlLink`);
    if (r.status === 404 || r.status === 410) return undefined;
    if (r.status !== 200) throw new GoogleError('Could not read the calendar', r.status, r.text);
    if (r.json?.status === 'cancelled') return undefined;
    return { id: r.json.id, htmlLink: r.json.htmlLink, alreadyExisted: true };
  }

  async createEvent(ev: NewEvent): Promise<CreatedEvent> {
    const body = (id: string | undefined) => ({
      ...(id ? { id } : {}),
      summary: ev.title,
      description: ev.description,
      start: { dateTime: ev.start.toISO({ suppressMilliseconds: true }), timeZone: ev.tz },
      end: { dateTime: ev.end.toISO({ suppressMilliseconds: true }), timeZone: ev.tz },
      attendees: [{ email: ev.guest.email, displayName: ev.guest.name }],
      reminders: { useDefault: true },
    });
    // sendUpdates=all is what makes Google email the guest.
    const path = '/calendars/primary/events?sendUpdates=all';
    let r = await this.call('POST', path, body(ev.id));
    if (r.status === 409) {
      // The id is taken: either our own earlier attempt, or one the wearer deleted.
      const existing = await this.findEvent(ev.id);
      if (existing) return existing;
      r = await this.call('POST', path, body(undefined));
    }
    if (r.status !== 200) throw new GoogleError('Could not create the event', r.status, r.text);
    return { id: r.json.id, htmlLink: r.json.htmlLink, alreadyExisted: false };
  }
}
