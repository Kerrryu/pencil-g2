/** Entry point: reads .env, wires the pieces, starts listening. */
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import type { GoogleConfig } from './google.ts';
import { DEFAULT_HOURS } from './slots.ts';
import { makeTranscriber } from './stt.ts';
import { Store } from './store.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const env = process.env;

const port = Number(env.PORT ?? 8787);
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, '');

const wantsDemo = env.CALENDAR_MODE === 'demo';
const google: GoogleConfig | null =
  !wantsDemo && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
    ? {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        redirectUri: `${publicUrl}/oauth/callback`,
      }
    : null;

const transcribe = env.STT_API_KEY
  ? makeTranscriber({
      apiKey: env.STT_API_KEY,
      baseUrl: env.STT_BASE_URL ?? 'https://api.openai.com/v1',
      model: env.STT_MODEL ?? 'gpt-4o-mini-transcribe',
    })
  : null;

const allowedOrigins = (env.WEB_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const hours = {
  startHour: Number(env.WORK_START_HOUR ?? DEFAULT_HOURS.startHour),
  endHour: Number(env.WORK_END_HOUR ?? DEFAULT_HOURS.endHour),
  days: (env.WORK_DAYS ?? DEFAULT_HOURS.days.join(',')).split(',').map(Number),
};

const app = createApp({
  store: new Store(resolve(env.DATA_FILE ?? '.data/sessions.json')),
  google,
  transcribe,
  publicUrl,
  allowedOrigins,
  hours,
  log: (line) => console.log(`[pencil] ${line}`),
});

// Local only by default. Set HOST=0.0.0.0 to reach it from a phone on the same network.
const host = env.HOST ?? '127.0.0.1';
const server = createServer((req, res) => void app(req, res));
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[pencil] Port ${port} is already in use. Set PORT (and PUBLIC_URL, VITE_API_URL) in .env to another port.`);
  } else {
    console.error(`[pencil] ${e.message}`);
  }
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`[pencil] backend on ${publicUrl}`);
  console.log(`[pencil] calendar: ${google ? 'Google (sign in at ' + publicUrl + '/pair)' : 'SAMPLE DATA (no Google credentials in .env)'}`);
  console.log(`[pencil] speech:   ${transcribe ? `on (${env.STT_MODEL ?? 'gpt-4o-mini-transcribe'})` : 'off (no STT_API_KEY in .env); typed input only'}`);
});
