/** Calls to the Pencil backend. The session token is the only credential the page holds. */
import type {
  ApiError,
  AskRequest,
  AskResponse,
  BookRequest,
  BookResponse,
  NewSession,
  SessionInfo,
} from '../shared/types.ts';

export const API_URL: string = (import.meta.env.VITE_API_URL ?? 'http://localhost:8787').replace(/\/$/, '');

const OFFLINE: ApiError = { ok: false, error: 'calendar_failed', message: 'Cannot reach Pencil. Check connection.' };

export class Api {
  constructor(private token: string | null) {}

  get hasToken(): boolean {
    return Boolean(this.token);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 30_000): Promise<T | ApiError> {
    try {
      const res = await fetch(`${API_URL}${path}`, {
        method,
        headers: {
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return (await res.json()) as T | ApiError;
    } catch {
      return OFFLINE;
    }
  }

  /** Creates a session. Returns the new token, or null if the backend is unreachable. */
  async start(): Promise<string | null> {
    const r = await this.call<NewSession>('POST', '/api/session');
    if (!r.ok) return null;
    this.token = r.token;
    return r.token;
  }

  session(): Promise<SessionInfo | ApiError> {
    return this.call<SessionInfo>('GET', '/api/session', undefined, 8000);
  }

  disconnect(): Promise<SessionInfo | ApiError> {
    return this.call<SessionInfo>('POST', '/api/disconnect', {});
  }

  ask(req: AskRequest): Promise<AskResponse> {
    return this.call<AskResponse>('POST', '/api/ask', req);
  }

  book(req: BookRequest & { hostName?: string }): Promise<BookResponse> {
    return this.call<BookResponse>('POST', '/api/book', req);
  }
}
