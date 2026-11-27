/**
 * Sessions: one per paired phone. Kept in a small JSON file so a restart does
 * not sign everyone out. Session tokens are stored hashed; Google refresh
 * tokens have to be stored as-is to be usable, so the file is owner-only.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GoogleTokens } from './google.ts';

export interface Session {
  /** sha256 of the bearer token. Also used as the stable session id. */
  id: string;
  createdAt: number;
  pairCode?: string;
  pairCodeExpires?: number;
  google?: GoogleTokens;
}

const PAIR_TTL_MS = 10 * 60_000;
/** No 0/O, 1/I/L: the code is read off one screen and typed on another. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class Store {
  private sessions = new Map<string, Session>();

  constructor(private file: string | null) {
    if (file && existsSync(file)) {
      try {
        const arr = JSON.parse(readFileSync(file, 'utf8')) as Session[];
        for (const s of arr) this.sessions.set(s.id, s);
      } catch {
        // A corrupt file only means people pair again.
      }
    }
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.sessions.values()], null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* not supported on every filesystem */
    }
  }

  create(): { token: string; session: Session } {
    const token = randomBytes(32).toString('hex');
    const session: Session = { id: hashToken(token), createdAt: Date.now() };
    this.sessions.set(session.id, session);
    this.save();
    return { token, session };
  }

  byToken(token: string | undefined): Session | undefined {
    return token ? this.sessions.get(hashToken(token)) : undefined;
  }

  byId(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** A fresh code for the pairing page, or the current one if it is still valid. */
  pairCode(session: Session): string {
    if (session.pairCode && (session.pairCodeExpires ?? 0) > Date.now() + 60_000) return session.pairCode;
    let code: string;
    do {
      code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    } while ([...this.sessions.values()].some((s) => s.pairCode === code));
    session.pairCode = code;
    session.pairCodeExpires = Date.now() + PAIR_TTL_MS;
    this.save();
    return code;
  }

  byPairCode(raw: string): Session | undefined {
    const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) return undefined;
    for (const s of this.sessions.values()) {
      if (s.pairCode === code && (s.pairCodeExpires ?? 0) > Date.now()) return s;
    }
    return undefined;
  }

  setGoogle(session: Session, tokens: GoogleTokens | undefined): void {
    session.google = tokens;
    if (tokens) {
      // A code is good for one sign-in only.
      delete session.pairCode;
      delete session.pairCodeExpires;
    }
    this.save();
  }
}
