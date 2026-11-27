/** HTTP layer. Small on purpose: Node's own server, no framework. */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ApiError,
  AskRequest,
  BookRequest,
  ErrorCode,
  NewSession,
  SessionInfo,
} from '../shared/types.ts';
import { DemoCalendar, type Calendar } from './calendar.ts';
import {
  authUrl,
  exchangeCode,
  GoogleCalendar,
  GoogleError,
  revoke,
  type FetchLike,
  type GoogleConfig,
} from './google.ts';
import { ask, book, validContact, validZone } from './pencil.ts';
import { DEFAULT_HOURS, type WorkHours } from './slots.ts';
import { looksLikeWav, SttError, type Transcriber } from './stt.ts';
import type { Session, Store } from './store.ts';

export interface AppDeps {
  store: Store;
  /** Null runs the labelled sample calendar instead of Google. */
  google: GoogleConfig | null;
  /** Null means speech is off and only typed input works. */
  transcribe: Transcriber | null;
  publicUrl: string;
  /** Browser origins allowed to call the API. */
  allowedOrigins: string[];
  hours?: WorkHours;
  now?: () => Date;
  fetch?: FetchLike;
  log?: (line: string) => void;
}

const MAX_BODY = 2 * 1024 * 1024;
const STATE_TTL_MS = 10 * 60_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;background:#0d1110;color:#e8efe9;margin:0;display:grid;place-items:center;min-height:100vh}
main{max-width:26rem;padding:1.5rem}h1{font-size:1.4rem;margin:0 0 .5rem}p{color:#a9b8ae}
input{font:600 1.6rem ui-monospace,monospace;letter-spacing:.3em;text-transform:uppercase;width:100%;box-sizing:border-box;
padding:.6rem;border-radius:.5rem;border:1px solid #3a4a40;background:#141a17;color:#e8efe9;text-align:center}
button{margin-top:1rem;width:100%;padding:.8rem;font:600 1rem system-ui;border:0;border-radius:.5rem;background:#5fe08a;color:#06210f;cursor:pointer}
.err{color:#ff9b8a}</style></head><body><main>${body}</main></body></html>`;
}

export function createApp(deps: AppDeps) {
  const hours = deps.hours ?? DEFAULT_HOURS;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const f = deps.fetch ?? fetch;
  const mode: 'google' | 'demo' = deps.google ? 'google' : 'demo';

  /** OAuth `state` values we issued, mapped to the session that asked. */
  const states = new Map<string, { sessionId: string; expires: number }>();
  const demoCalendars = new Map<string, DemoCalendar>();
  /** Wrong pairing codes per client address, to slow down guessing. */
  const badCodes = new Map<string, { n: number; reset: number }>();

  function calendarFor(session: Session, tz: string): Calendar {
    if (deps.google) {
      if (!session.google) throw new HttpError(401, 'not_connected', 'Connect your calendar on the phone.');
      return new GoogleCalendar(deps.google, session.google, (t) => deps.store.setGoogle(session, t), f);
    }
    let cal = demoCalendars.get(session.id);
    if (!cal) demoCalendars.set(session.id, (cal = new DemoCalendar(tz)));
    return cal.setZone(tz);
  }

  function cors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && deps.allowedOrigins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-max-age', '600');
    }
  }

  function json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function html(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // The pairing form redirects on to Google, and browsers apply form-action to that redirect too.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com",
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    res.end(body);
  }

  async function readJson(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, 'bad_request', 'That recording is too long.');
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw new HttpError(400, 'bad_request', 'Malformed request.');
    }
  }

  function requireSession(req: IncomingMessage): Session {
    const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '');
    const session = deps.store.byToken(m?.[1]);
    if (!session) throw new HttpError(401, 'unauthorized', 'Session expired. Reopen Pencil.');
    return session;
  }

  function sessionInfo(session: Session): SessionInfo {
    const info: SessionInfo = {
      ok: true,
      calendarMode: mode,
      connected: mode === 'demo' || Boolean(session.google),
      speech: Boolean(deps.transcribe),
    };
    if (mode === 'google') {
      if (session.google) info.email = session.google.email;
      else {
        info.pairCode = deps.store.pairCode(session);
        info.pairUrl = `${deps.publicUrl}/pair`;
      }
    }
    return info;
  }

  const pairForm = (error?: string) =>
    page(
      'Connect Pencil',
      `<h1>Connect your calendar</h1>
<p>Enter the 6-character code shown on the Pencil page in the Even app. You will then sign in with Google.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="get" action="/pair/start"><input name="code" maxlength="7" autocomplete="off" autofocus required aria-label="Pairing code">
<button type="submit">Continue with Google</button></form>`,
    );

  async function handleAsk(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = requireSession(req);
    const body = (await readJson(req)) as Partial<AskRequest>;
    if (!validZone(body.tz)) throw new HttpError(400, 'bad_request', 'Unknown time zone.');
    const contacts = Array.isArray(body.contacts) ? body.contacts.filter(validContact).slice(0, 50) : [];
    const defaultGuest = validContact(body.defaultGuest) ? body.defaultGuest : null;
    const cal = calendarFor(session, body.tz);

    let text = typeof body.text === 'string' ? body.text.slice(0, 300) : '';
    if (!text && typeof body.audioBase64 === 'string') {
      if (!deps.transcribe) throw new HttpError(503, 'stt_not_configured', 'Speech is not set up. Type on the phone.');
      const wav = Buffer.from(body.audioBase64, 'base64');
      if (!looksLikeWav(wav)) throw new HttpError(400, 'bad_request', 'That recording could not be read.');
      const t0 = Date.now();
      text = await deps.transcribe(wav, contacts);
      // The clip is used for this one request and never written anywhere.
      log(`stt ${wav.length} bytes in ${Date.now() - t0} ms`);
    }
    if (!text.trim()) throw new HttpError(422, 'no_speech', "Didn't catch that. Tap and try again.");

    json(res, 200, await ask(cal, { text, tz: body.tz, contacts, defaultGuest }, now(), hours));
  }

  async function handleBook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = requireSession(req);
    const body = (await readJson(req)) as Partial<BookRequest> & { hostName?: string };
    if (!validZone(body.tz)) throw new HttpError(400, 'bad_request', 'Unknown time zone.');
    if (typeof body.start !== 'string' || typeof body.durationMin !== 'number') {
      throw new HttpError(400, 'bad_request', 'That slot is not valid.');
    }
    const cal = calendarFor(session, body.tz);
    const result = await book(
      cal,
      {
        start: body.start,
        durationMin: body.durationMin,
        guest: body.guest as BookRequest['guest'],
        tz: body.tz,
        hostName: typeof body.hostName === 'string' ? body.hostName.slice(0, 60) : undefined,
      },
      session.id,
      now(),
      hours,
    );
    if (result.ok && result.status === 'booked') {
      log(`booked ${result.eventId}${result.alreadyExisted ? ' (already existed)' : ''}`);
    }
    json(res, 200, result);
  }

  function handlePairStart(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!deps.google) return html(res, 404, page('Pencil', '<h1>Sample calendar in use</h1><p>No sign-in is needed.</p>'));
    const ip = req.socket.remoteAddress ?? '?';
    const t = Date.now();
    const bad = badCodes.get(ip);
    if (bad && bad.reset > t && bad.n >= 10) {
      return html(res, 429, pairForm('Too many wrong codes. Wait a few minutes and try again.'));
    }
    const session = deps.store.byPairCode(url.searchParams.get('code') ?? '');
    if (!session) {
      badCodes.set(ip, bad && bad.reset > t ? { n: bad.n + 1, reset: bad.reset } : { n: 1, reset: t + STATE_TTL_MS });
      return html(res, 400, pairForm('That code is not valid or has expired. Check the Pencil page for the current one.'));
    }
    for (const [k, v] of states) if (v.expires < t) states.delete(k);
    const state = randomBytes(24).toString('hex');
    states.set(state, { sessionId: session.id, expires: t + STATE_TTL_MS });
    res.writeHead(302, { location: authUrl(deps.google, state), 'cache-control': 'no-store' });
    res.end();
  }

  async function handleCallback(res: ServerResponse, url: URL): Promise<void> {
    if (!deps.google) return html(res, 404, page('Pencil', '<h1>Not available</h1>'));
    const state = url.searchParams.get('state') ?? '';
    const entry = states.get(state);
    states.delete(state);
    const session = entry && entry.expires > Date.now() ? deps.store.byId(entry.sessionId) : undefined;
    const code = url.searchParams.get('code');
    if (!session || !code) {
      const why = url.searchParams.get('error') === 'access_denied' ? 'Sign-in was cancelled.' : 'This sign-in link has expired.';
      return html(res, 400, page('Pencil', `<h1>Not connected</h1><p class="err">${why}</p><p><a href="/pair" style="color:#5fe08a">Start again</a></p>`));
    }
    try {
      const tokens = await exchangeCode(deps.google, code, f);
      deps.store.setGoogle(session, tokens);
      log('calendar connected');
      html(res, 200, page('Pencil connected', `<h1>Calendar connected</h1><p>${tokens.email ? `Signed in as ${escapeHtml(tokens.email)}. ` : ''}Go back to Pencil. You can close this tab.</p>`));
    } catch (e) {
      log(`oauth failed: ${(e as Error).message}`);
      html(res, 502, page('Pencil', '<h1>Not connected</h1><p class="err">Google sign-in did not complete. Try again.</p><p><a href="/pair" style="color:#5fe08a">Start again</a></p>'));
    }
  }

  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    cors(req, res);
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      switch (route) {
        case 'GET /api/health':
          return json(res, 200, { ok: true, calendarMode: mode, speech: Boolean(deps.transcribe) });
        case 'POST /api/session': {
          const { token } = deps.store.create();
          return json(res, 200, { ok: true, token } satisfies NewSession);
        }
        case 'GET /api/session':
          return json(res, 200, sessionInfo(requireSession(req)));
        case 'POST /api/disconnect': {
          const session = requireSession(req);
          if (session.google) {
            await revoke(session.google.refreshToken, f);
            deps.store.setGoogle(session, undefined);
          }
          return json(res, 200, sessionInfo(session));
        }
        case 'POST /api/ask':
          return await handleAsk(req, res);
        case 'POST /api/book':
          return await handleBook(req, res);
        case 'GET /pair':
          return html(res, 200, pairForm());
        case 'GET /pair/start':
          return handlePairStart(req, res, url);
        case 'GET /oauth/callback':
          return await handleCallback(res, url);
        case 'GET /':
          return html(res, 200, page('Pencil', '<h1>Pencil backend</h1><p>This is the API for the Pencil glasses app. To connect a calendar, open <a href="/pair" style="color:#5fe08a">/pair</a>.</p>'));
        default:
          return json(res, 404, { ok: false, error: 'bad_request', message: 'Not found.' } satisfies ApiError);
      }
    } catch (e) {
      let status = 500;
      let body: ApiError = { ok: false, error: 'calendar_failed', message: 'Something went wrong. Try again.' };
      if (e instanceof HttpError) {
        status = e.status;
        body = { ok: false, error: e.code, message: e.message };
      } else if (e instanceof GoogleError) {
        if (e.needsReconnect) {
          // Revoked, or a 7-day test-mode token ran out. Ask the wearer to sign in again.
          const session = deps.store.byToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]);
          if (session) deps.store.setGoogle(session, undefined);
          status = 401;
          body = { ok: false, error: 'not_connected', message: 'Calendar sign-in expired. Reconnect on phone.' };
        } else {
          status = 502;
          body = { ok: false, error: 'calendar_failed', message: 'Calendar did not respond. Try again.' };
        }
        log(`google ${e.status}: ${e.body.slice(0, 300)}`);
      } else if (e instanceof SttError) {
        status = 502;
        body = { ok: false, error: 'stt_failed', message: 'Speech service failed. Try again or type.' };
        log(`stt: ${e.message}`);
      } else {
        log(`error on ${route}: ${(e as Error).stack ?? e}`);
      }
      if (!res.headersSent) json(res, status, body);
      else res.end();
    }
  };
}
