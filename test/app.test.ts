import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DateTime } from 'luxon';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppDeps } from '../server/app.ts';
import { Store } from '../server/store.ts';

const TZ = 'America/New_York';
const NOW = DateTime.fromObject({ year: 2026, month: 12, day: 2, hour: 10, minute: 15 }, { zone: TZ }).toJSDate();
const sam = { name: 'Sam Lee', email: 'sam@example.com' };
const ORIGIN = 'http://localhost:5173';
const GOOGLE = { clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://localhost:8787/oauth/callback' };

/** A tiny valid WAV: header plus 0.1 s of silence. */
function wav(): string {
  const b = Buffer.alloc(44 + 3200);
  b.write('RIFF', 0);
  b.write('WAVE', 8);
  return b.toString('base64');
}

let server: Server | undefined;
afterEach(() => server?.close());

async function start(over: Partial<AppDeps> = {}) {
  const deps: AppDeps = {
    store: new Store(null),
    google: null,
    transcribe: null,
    publicUrl: 'http://localhost:8787',
    allowedOrigins: [ORIGIN],
    now: () => NOW,
    ...over,
  };
  const app = createApp(deps);
  server = createServer((req, res) => void app(req, res));
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers: {
        origin: ORIGIN,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      /* html */
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const token = (await call('POST', '/api/session')).json.token as string;
  return { call, token, deps };
}

describe('sample-calendar mode', () => {
  it('runs the whole loop: ask, book, ask again', async () => {
    const { call, token } = await start();
    const info = await call('GET', '/api/session', token);
    expect(info.json).toMatchObject({ calendarMode: 'demo', connected: true, speech: false });

    const ask = await call('POST', '/api/ask', token, { text: 'Thursday at three', tz: TZ, contacts: [sam], defaultGuest: sam });
    expect(ask.json).toMatchObject({ ok: true, status: 'busy', conflict: 'Supplier call until 4:00 PM' });

    const pick = ask.json.options[0];
    const booked = await call('POST', '/api/book', token, { start: pick.start, durationMin: 30, guest: sam, tz: TZ });
    expect(booked.json).toMatchObject({ ok: true, status: 'booked', label: 'TOMORROW  4:00 PM', demo: true });

    const retry = await call('POST', '/api/book', token, { start: pick.start, durationMin: 30, guest: sam, tz: TZ });
    expect(retry.json).toMatchObject({ status: 'booked', alreadyExisted: true, eventId: booked.json.eventId });

    const after = await call('POST', '/api/ask', token, { text: 'Thursday at four', tz: TZ, contacts: [sam], defaultGuest: sam });
    expect(after.json.status).toBe('busy');
  });

  it('keeps each session to its own calendar', async () => {
    const { call, token } = await start();
    const other = (await call('POST', '/api/session')).json.token;
    const slot = DateTime.fromObject({ year: 2026, month: 12, day: 3, hour: 14 }, { zone: TZ }).toUTC().toISO();
    await call('POST', '/api/book', token, { start: slot, durationMin: 30, guest: sam, tz: TZ });
    const seen = await call('POST', '/api/ask', other, { text: 'Thursday at two', tz: TZ, contacts: [], defaultGuest: null });
    expect(seen.json.status).toBe('free');
  });
});

describe('guards', () => {
  it('requires a session token', async () => {
    const { call } = await start();
    expect((await call('GET', '/api/session')).status).toBe(401);
    expect((await call('POST', '/api/ask', 'f'.repeat(64), { text: 'x', tz: TZ })).json).toMatchObject({ error: 'unauthorized' });
  });
  it('rejects an unknown time zone and malformed JSON', async () => {
    const { call, token } = await start();
    expect((await call('POST', '/api/ask', token, { text: 'Thursday at 3', tz: 'Mars/Phobos' })).status).toBe(400);
    expect((await call('POST', '/api/book', token, { tz: TZ })).status).toBe(400);
  });
  it('only sends CORS headers to an allowed origin', async () => {
    const { call } = await start({ allowedOrigins: ['https://elsewhere.example'] });
    expect((await call('GET', '/api/health')).headers.get('access-control-allow-origin')).toBeNull();
    const ok = await start();
    expect((await ok.call('GET', '/api/health')).headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });
  it('drops invalid contacts instead of trusting them', async () => {
    const { call, token } = await start();
    const r = await call('POST', '/api/ask', token, {
      text: 'Thursday at two',
      tz: TZ,
      contacts: [{ name: 'Bad', email: 'nope' }],
      defaultGuest: { name: 'Bad', email: 'nope' },
    });
    expect(r.json).toMatchObject({ ok: true, guest: null });
  });
});

describe('speech', () => {
  it('says so when speech is not configured', async () => {
    const { call, token } = await start();
    const r = await call('POST', '/api/ask', token, { audioBase64: wav(), tz: TZ, contacts: [], defaultGuest: sam });
    expect(r.json).toMatchObject({ ok: false, error: 'stt_not_configured' });
  });
  it('transcribes audio, passing contact names as a hint', async () => {
    let got: { bytes: number; names: string[] } | undefined;
    const { call, token } = await start({
      transcribe: async (buf, contacts) => {
        got = { bytes: buf.length, names: contacts.map((c) => c.name) };
        return 'Can you do Thursday at three?';
      },
    });
    const r = await call('POST', '/api/ask', token, { audioBase64: wav(), tz: TZ, contacts: [sam], defaultGuest: sam });
    expect(got).toEqual({ bytes: 3244, names: ['Sam Lee'] });
    expect(r.json).toMatchObject({ ok: true, status: 'busy', transcript: 'Can you do Thursday at three?' });
  });
  it('handles silence and junk audio', async () => {
    const { call, token } = await start({ transcribe: async () => '  ' });
    expect((await call('POST', '/api/ask', token, { audioBase64: wav(), tz: TZ })).json).toMatchObject({ error: 'no_speech' });
    expect((await call('POST', '/api/ask', token, { audioBase64: 'aGVsbG8=', tz: TZ })).json).toMatchObject({ error: 'bad_request' });
  });
});

describe('Google mode', () => {
  /** Stand-in for Google's token, free/busy and events endpoints. */
  function fakeGoogle() {
    const events = new Map<string, any>();
    const calls: string[] = [];
    const busy = [{ start: '2026-12-03T20:00:00Z', end: '2026-12-03T21:00:00Z' }]; // Thu 3-4 PM New York
    let tokenOk = true;
    const f = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.split('?')[0]}`);
      const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (url.startsWith('https://oauth2.googleapis.com/token')) {
        if (!tokenOk) return reply(400, { error: 'invalid_grant' });
        const idToken = `x.${Buffer.from(JSON.stringify({ email: 'me@example.com' })).toString('base64url')}.y`;
        return reply(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3600, id_token: idToken });
      }
      if (url.endsWith('/freeBusy')) {
        const extra = [...events.values()].map((e) => ({ start: e.start.dateTime, end: e.end.dateTime }));
        return reply(200, { calendars: { primary: { busy: [...busy, ...extra] } } });
      }
      if (method === 'POST' && url.includes('/calendars/primary/events')) {
        const body = JSON.parse(init.body);
        if (events.has(body.id)) return reply(409, { error: { code: 409 } });
        events.set(body.id, { ...body, sendUpdates: new URL(url).searchParams.get('sendUpdates') });
        return reply(200, { id: body.id, htmlLink: 'https://calendar.example/e/1' });
      }
      const one = /\/calendars\/primary\/events\/([^?]+)/.exec(url);
      if (one) return events.has(one[1]) ? reply(200, { id: one[1], status: 'confirmed', htmlLink: 'https://calendar.example/e/1' }) : reply(404, {});
      if (url.includes('/calendars/primary/events?')) return reply(200, { items: [{ summary: 'Board review with a very long title', start: { dateTime: 'x' } }] });
      return reply(404, {});
    }) as typeof fetch;
    return { f, events, calls, expire: () => (tokenOk = false) };
  }

  async function paired() {
    const g = fakeGoogle();
    const ctx = await start({ google: GOOGLE, fetch: g.f });
    const info = (await ctx.call('GET', '/api/session', ctx.token)).json;
    const go = await ctx.call('GET', `/pair/start?code=${info.pairCode}`);
    const state = new URL(go.headers.get('location')!).searchParams.get('state')!;
    const done = await ctx.call('GET', `/oauth/callback?code=authcode&state=${state}`);
    return { ...ctx, g, info, go, state, done };
  }

  it('pairs with a code, then signs in with Google', async () => {
    const { call, token, info, go, done } = await paired();
    expect(info).toMatchObject({ connected: false, pairUrl: 'http://localhost:8787/pair' });
    expect(info.pairCode).toMatch(/^[A-Z2-9]{6}$/);
    const loc = new URL(go.headers.get('location')!);
    expect(go.status).toBe(302);
    expect(loc.origin + loc.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(loc.searchParams.get('access_type')).toBe('offline');
    expect(loc.searchParams.get('scope')).toContain('calendar.events');
    expect(done.status).toBe(200);
    expect(done.text).toContain('me@example.com');
    expect((await call('GET', '/api/session', token)).json).toMatchObject({ connected: true, email: 'me@example.com' });
  });

  it('refuses wrong codes, reused codes and forged states', async () => {
    const { call, info, state } = await paired();
    expect((await call('GET', '/pair/start?code=ZZZZZZ')).status).toBe(400);
    expect((await call('GET', `/pair/start?code=${info.pairCode}`)).status).toBe(400); // used once already
    expect((await call('GET', `/oauth/callback?code=x&state=${state}`)).status).toBe(400); // state used once already
    expect((await call('GET', '/oauth/callback?code=x&state=forged')).status).toBe(400);
  });

  it('asks before pairing are refused', async () => {
    const g = fakeGoogle();
    const { call, token } = await start({ google: GOOGLE, fetch: g.f });
    const r = await call('POST', '/api/ask', token, { text: 'Thursday at 3', tz: TZ, contacts: [], defaultGuest: sam });
    expect(r.json).toMatchObject({ ok: false, error: 'not_connected' });
  });

  it('reads free/busy and writes an event that emails the guest', async () => {
    const { call, token, g } = await paired();
    const ask = await call('POST', '/api/ask', token, { text: 'Thursday at three', tz: TZ, contacts: [sam], defaultGuest: sam });
    expect(ask.json).toMatchObject({ status: 'busy', conflict: 'Board review with.. until 4:00 PM', demo: false });

    const pick = ask.json.options[0];
    const booked = await call('POST', '/api/book', token, { start: pick.start, durationMin: 30, guest: sam, tz: TZ, hostName: 'Jo Park' });
    expect(booked.json).toMatchObject({ status: 'booked', alreadyExisted: false, htmlLink: 'https://calendar.example/e/1' });

    const ev = [...g.events.values()][0];
    expect(ev).toMatchObject({
      sendUpdates: 'all',
      summary: 'Sam Lee and Jo Park',
      attendees: [{ email: 'sam@example.com', displayName: 'Sam Lee' }],
      start: { dateTime: '2026-12-03T16:00:00-05:00', timeZone: TZ },
      end: { dateTime: '2026-12-03T16:30:00-05:00', timeZone: TZ },
    });
    expect(ev.id).toMatch(/^[a-v0-9]+$/);

    // A second tap or a network retry must not create or email again.
    const posts = () => g.calls.filter((c) => c.startsWith('POST https://www.googleapis.com/calendar/v3/calendars')).length;
    const before = posts();
    const retry = await call('POST', '/api/book', token, { start: pick.start, durationMin: 30, guest: sam, tz: TZ });
    expect(retry.json).toMatchObject({ status: 'booked', alreadyExisted: true });
    expect(posts()).toBe(before);
    expect(g.events.size).toBe(1);
  });

  it('asks the wearer to reconnect when Google rejects the token', async () => {
    const { call, token, g, deps } = await paired();
    // Force a refresh, then have Google refuse it (revoked, or a 7-day test token ran out).
    const session = deps.store.byToken(token)!;
    session.google!.expiresAt = 0;
    g.expire();
    const r = await call('POST', '/api/ask', token, { text: 'Thursday at 3', tz: TZ, contacts: [], defaultGuest: sam });
    expect(r.json).toMatchObject({ ok: false, error: 'not_connected' });
    expect((await call('GET', '/api/session', token)).json).toMatchObject({ connected: false });
  });

  it('falls back to the account email if "primary" is not accepted for free/busy', async () => {
    const g = fakeGoogle();
    const asked: string[] = [];
    const f = (async (input: any, init?: any) => {
      if (String(input).endsWith('/freeBusy')) {
        const id = JSON.parse(init.body).items[0].id as string;
        asked.push(id);
        if (id === 'primary') return new Response(JSON.stringify({ calendars: { primary: { errors: [{ reason: 'notFound' }], busy: [] } } }));
        return new Response(JSON.stringify({ calendars: { [id]: { busy: [{ start: '2026-12-03T20:00:00Z', end: '2026-12-03T21:00:00Z' }] } } }));
      }
      return g.f(input, init);
    }) as typeof fetch;
    const ctx = await start({ google: GOOGLE, fetch: f });
    const info = (await ctx.call('GET', '/api/session', ctx.token)).json;
    const go = await ctx.call('GET', `/pair/start?code=${info.pairCode}`);
    const state = new URL(go.headers.get('location')!).searchParams.get('state')!;
    await ctx.call('GET', `/oauth/callback?code=authcode&state=${state}`);
    const r = await ctx.call('POST', '/api/ask', ctx.token, { text: 'Thursday at three', tz: TZ, contacts: [], defaultGuest: sam });
    expect(asked).toEqual(['primary', 'me@example.com']);
    expect(r.json).toMatchObject({ ok: true, status: 'busy' });
  });

  it('disconnect revokes and forgets the tokens', async () => {
    const { call, token, g } = await paired();
    const r = await call('POST', '/api/disconnect', token, {});
    expect(r.json).toMatchObject({ connected: false });
    expect(g.calls).toContain('POST https://oauth2.googleapis.com/revoke');
  });
});
