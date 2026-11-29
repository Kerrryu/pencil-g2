# Pencil

**Face-to-face scheduling on Even Realities G2.** Someone says "Can you do Thursday at three?" You tap, repeat the time, and the lens tells you whether you are free. One more tap sends them the calendar invite.

Built for *Heads Up: Even Realities Hackathon*, track **AI Assistants & Work** (Google Calendar, plus OpenAI or OpenRouter for speech).

```
BUSY  Thu Dec 3, 3:00 PM
Supplier call until 4:00 PM
                       _
[##.......####.........####//...........]   <- your working day, 9 to 6
9a          12p          3p           6p
> 4:00 PM   1 hr later
  2:30 PM   30 min earlier
  Fri 3:00 PM   next day
----------------------------------------
Tap: invite Sam, 30 min
```

![Four lens screens captured from the Even Hub simulator: ready, busy with the day bar and alternatives, the three-second countdown, and booked](docs/lens-simulator.png)

*Captured from the official Even Hub simulator, running on the built-in sample calendar.*

## Demo video

[**Watch the 106-second walkthrough**](docs/pencil-demo.mp4) (`docs/pencil-demo.mp4`).

It is one uncut take of the app running in the official Even Hub simulator, driven by a script, with captions added afterwards. It shows a busy answer with the day bar and alternatives, swiping between them, a cancelled countdown, a booking, the booked slot reading as busy straight afterwards, and a request with a length and a guest name.

The recording uses the built-in sample calendar and the typed box on the phone page, because the machine it was recorded on has no microphone and no Google account connected. The lens labels this itself (`sample calendar`, `sample, no email`).

## Why glasses

Agreeing a time in person normally means one of you pulls out a phone, unlocks it, opens a calendar and scrolls, while the other waits. With Pencil you keep looking at the person. The answer is one glance, and the booking is one tap.

It is a read **and** a write:

| | What happens | Calendar API call |
|---|---|---|
| **Read** | Your spoken time is checked against your real calendar. If it is taken, you see what is in the way and the nearest openings. | `freeBusy.query` |
| **Write** | A tap creates the event on your calendar and emails the guest an invite. | `events.insert` with `sendUpdates=all` |

## How it works on the glasses

| You do | The lens shows |
|---|---|
| Tap | `LISTENING...` The microphone opens for one phrase. |
| Say "Thursday at three" (it stops by itself when you pause, or tap again) | `FREE` or `BUSY`, what is in the way, a bar of your working day, and up to three times you could offer instead |
| Swipe up or down | Moves between the offered times. The selected one is bright, and the day bar shows where it sits. |
| Tap | `SENDING IN 3`, with the guest, the time and a shrinking bar. **Tap again to cancel**, and you are back on the list. |
| Wait three seconds | `INVITE SENT`, with the new meeting filled in on the day bar |
| Double tap | Back to the start. From the start screen, hands over to the glasses' own exit prompt. |

Things you can say:

- "Thursday at three", "tomorrow at 10:30", "next Tuesday at 2 PM", "half past three on Friday"
- "Thursday at three **for an hour**" (the default is 30 minutes)
- "Thursday at three **with Alex**" (picks that guest from your list; otherwise the selected guest is used)
- Just "Friday" or "Friday afternoon": you get that day's openings

With no AM or PM, Pencil assumes working hours: "at three" is 3 PM, "at nine" is 9 AM.

### How a screen is laid out

The lens has one font size and one colour, so every screen uses the same zones and tells them apart by position and brightness:

- **Top line, bright:** the answer (`BUSY  Thu Dec 3, 3:00 PM`).
- **Second line, dim:** the context (what is in the way, or what was heard).
- **The day bar:** your working hours as one strip. Filled blocks are busy, the mark on top is the time you asked for, and the hatched block is the choice the cursor is on.
- **Up to three rows:** the choices, each with how it differs from what was asked ("1 hr later", "next day"). The selected row is bright, the others dim.
- **Bottom line, under a rule:** what a tap will do.

The phone page (the plugin's page inside the Even app) has a live mirror of the lens with a box to type a time when the room is too loud to speak, and below it the setup as three steps that fold away once done: calendar, guests, first try.

## Try it in two minutes, with no accounts

You need Node.js 22.13 or newer.

```bash
npm install
npm run dev
```

Then open <http://localhost:5173> in a browser. With an empty `.env`, Pencil runs on a **built-in sample calendar** and typed input, clearly labelled as sample data on the lens and the page. Add a guest, type "Thursday at 3" and use the Tap, Up and Down buttons (or Enter and the arrow keys).

To see it on the simulated glasses instead, keep `npm run dev` running and, in a second terminal:

```bash
npm run sim
```

## Full setup: your calendar and your voice

### 1. Google Calendar

1. In the [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Google Calendar API**.
2. Under **Google Auth Platform**, configure the consent screen as **External**, leave it in **Testing**, and add the Google account you will sign in with as a **test user**.
3. Under **Clients**, create an OAuth client of type **Web application** with this authorised redirect URI:
   `http://localhost:8787/oauth/callback`
4. Copy the client ID and secret into `.env` (start from `.env.example`).

Pencil asks Google for three things: your email address (to show who is signed in), free/busy on your calendars, and access to view and edit events. Google has no narrower permission for creating an event; Pencil uses it only to create the meeting and to read the title of the event that is in the way.

> In Testing mode Google expires the sign-in after seven days. If the lens says `CALENDAR NOT CONNECTED`, pair again.

### 2. Speech to text

Put an API key in `.env` as `STT_API_KEY`. The default is OpenAI's `gpt-4o-mini-transcribe`. Any endpoint that accepts the same `/audio/transcriptions` request works, including OpenRouter; see the comments in `.env.example`.

### 3. Run and pair

```bash
npm run dev      # backend on :8787, page on :5173
npm run sim      # the Even Hub simulator, pointed at the page
```

The lens and the page show a six-character code. Open <http://localhost:8787/pair> in your normal browser, enter the code and sign in with Google. (Google blocks sign-in inside embedded web views, which is why this happens in a separate browser.) The page notices by itself when you are connected.

Add at least one guest on the page, then tap and speak.

In the simulator, the microphone is your computer's. `npx evenhub-simulator --list-audio-input-devices` lists them, and `--aid <name>` picks one.

### On real glasses

The backend has to be reachable from the phone over HTTPS. Deploy it, set `PUBLIC_URL` and `WEB_ORIGINS` on the server, build the page with `VITE_API_URL=https://your-backend`, put that same origin in the `network` whitelist in `app.json`, and add `https://your-backend/oauth/callback` as a redirect URI in Google. `npm run pack` produces `pencil.ehpk`.

## Safety and privacy

- **Nothing is sent by accident.** After the tap there is a three-second countdown naming the guest and the time. A tap cancels it. Nothing is written or emailed until it runs out.
- **No double bookings.** The slot is checked again at the moment of booking. If it filled up while you were talking, you get `JUST TAKEN` and new times, not a clash.
- **No duplicate invites.** Each booking has an event id derived from the session, time, length and guest, so a repeated tap or a retried request lands on the same event.
- **The microphone is only open after a tap**, for one phrase, with a hard stop at eight seconds. It closes if you leave the app. There is no background listening.
- **Audio is not stored.** The clip goes to the speech service for transcription and is discarded. Only the transcript is used.
- **Tokens stay on the backend.** The page holds a random session token and nothing else. Google refresh tokens live in `.data/sessions.json`, readable only by the owner of the process, and are revoked when you press Disconnect.
- **Least use of access.** Pencil reads free/busy on your own primary calendar and creates events there. It never looks at anyone else's calendar. The only event detail it reads is the title of the one event blocking the time you asked about.
- **You choose the guests.** Invites only go to people on the list you typed in.

## How it is built

```
 G2 glasses / simulator            phone page (Even app WebView)             backend (Node)
 ┌──────────────────────┐  SDK   ┌───────────────────────────────┐  HTTPS  ┌──────────────────────────┐
 │ 576x288 text, taps,  │◄──────►│ src/controller.ts  state      │◄───────►│ server/app.ts    routes  │
 │ swipes, 16 kHz mic   │        │ src/lens.ts        screens    │         │ server/parse.ts  "Thu 3" │──► speech-to-text
 └──────────────────────┘        │ src/audio.ts       PCM -> WAV │         │ server/slots.ts  openings│
                                 │ src/glasses.ts     SDK bridge │         │ server/google.ts OAuth   │──► Google Calendar
                                 └───────────────────────────────┘         └──────────────────────────┘
```

| File | Job |
|---|---|
| `src/controller.ts` | The state machine: what a tap or swipe does on each screen |
| `src/lens.ts` | Every lens screen as a pure function from app state to zones of ASCII text, each within its width |
| `src/strip.ts` | Draws the day bar, for the lens and for the mirror on the phone |
| `src/audio.ts` | Collects microphone frames, detects the end of the phrase, writes a WAV |
| `src/glasses.ts` | Even Hub SDK calls and the lens layout; falls back to a keyboard preview in a plain browser |
| `server/parse.ts` | Spoken phrase to a start time, length and guest |
| `server/slots.ts` | Free or busy, and the nearest alternatives within working hours |
| `server/pencil.ts` | `ask` (read) and `book` (write), independent of HTTP and of the calendar |
| `server/google.ts` | Google sign-in, `freeBusy.query`, `events.insert` |
| `server/calendar.ts` | Calendar interface and the labelled sample calendar |
| `server/app.ts` | HTTP routes, pairing codes, error handling |

The lens page is built once: seven text containers for the zones, a two-pixel bordered container for the rule, and two image containers side by side for the day bar (one lens image can be at most 288 pixels wide). After that only the zones that changed are sent, with `textContainerUpgrade` for text and brightness and `updateImageRawData` for the bar, so screens change without a rebuild.

## Tests

```bash
npm test          # 159 tests
npm run typecheck
```

They cover spoken-time parsing (word and digit forms, time zones, "today" versus "next week"), slot finding, every lens screen against the width of its zones, the day bar's positions, the end-of-phrase detector, the full tap flow with fake glasses, and the HTTP API against a stand-in for Google, including pairing, idempotent booking and expired sign-ins.

## Status and limits

Checked so far:

- All 159 automated tests pass.
- In the official Even Hub simulator (0.9.5), on the sample calendar: the zones, brightness levels and day bar render as designed, taps and swipes arrive, and the whole flow runs, from the question through the countdown, a cancel, a second pick and the booking.
- Microphone capture, end-of-phrase detection and the upload to the speech service, checked in a browser with a recorded sound as the microphone and a stand-in speech service.
- The production build and the `.ehpk` package build cleanly.

Not yet confirmed: a real voice through the simulator's microphone, a real speech service, and a real Google calendar with a real invite arriving. The demo video does not show these either; it runs on the sample calendar with typed input.

Known limits:

- English only.
- One calendar (your primary one) and one guest per invite.
- Guests must already be on your list. Booking with a stranger needs a way to capture an email address, which this version does not attempt.
- The app must be open on the glasses. Even Hub plugins cannot run in the background.
- Speech accuracy in a noisy room is untested. The typed box on the phone page is the fallback.
- Built and tested on the simulator, not on G2 hardware. The layout relies on brightness levels and small images, which may look or perform differently on the real display; if the day bar fails to send, the text zones still carry the whole answer.

## What existed before the hackathon

Nothing in this repository. The idea was chosen and the platform documentation was read before kickoff on November 23, 2026. All code here was written after that date.

## Licence and third-party software

MIT, see [LICENSE](LICENSE).

Runtime dependencies, all MIT: [`@evenrealities/even_hub_sdk`](https://www.npmjs.com/package/@evenrealities/even_hub_sdk), [`chrono-node`](https://github.com/wanasit/chrono), [`luxon`](https://moment.github.io/luxon/). The Even Hub simulator and CLI are development tools installed from npm and are not redistributed here.

Pencil is an independent hackathon project and is not affiliated with Even Realities or Google.
