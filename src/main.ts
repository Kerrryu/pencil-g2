/** Phone page: connects the glasses, the backend and the settings form. */
import type { ApiError, Contact, SessionInfo } from '../shared/types.ts';
import { Api, API_URL } from './api.ts';
import { Controller, type Backend, type Settings } from './controller.ts';
import { connectGlasses, type Glasses, type Input } from './glasses.ts';
import { renderScreen, type Screen } from './lens.ts';
import { drawStrip } from './strip.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const TOKEN_KEY = 'pencil.token';
const SETTINGS_KEY = 'pencil.settings';
const TRIED_KEY = 'pencil.tried';
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function log(line: string): void {
  const list = $('log');
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  list.prepend(el('li', {}, `${time}  ${line}`));
  while (list.children.length > 12) list.lastElementChild?.remove();
}

/** Draws a screen into the on-page mirror of the lens, zone by zone. */
function mirror(screen: Screen): void {
  const lens = $('lens');
  const set = (cls: string, text: string) => (lens.querySelector<HTMLElement>(cls)!.textContent = text);
  set('.l-head', screen.head);
  set('.l-tag', screen.tag);
  set('.l-detail', screen.detail);
  set('.l-foot', screen.foot);
  lens.querySelectorAll<HTMLElement>('.l-row').forEach((row, i) => {
    row.textContent = screen.rows[i]?.text ?? '';
    row.classList.toggle('on', Boolean(screen.rows[i]?.on));
  });
  const g = lens.querySelector<HTMLCanvasElement>('.l-strip')!.getContext('2d');
  if (g) drawStrip(g, screen.strip, 0, '#5fe08a');
}

/** Marks a setup step as done or not, with a one-line state beside it. */
function step(id: string, done: boolean, state: string, open?: boolean): void {
  const node = $(id);
  node.classList.toggle('done', done);
  node.querySelector<HTMLElement>('.state')!.textContent = state;
  if (open !== undefined && node instanceof HTMLDetailsElement) node.open = open;
}

function validEmail(s: string): boolean {
  return /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s);
}

async function loadSettings(glasses: Glasses): Promise<Settings> {
  const empty: Settings = { contacts: [], guestIndex: 0, hostName: '' };
  try {
    const raw = await glasses.getItem(SETTINGS_KEY);
    if (!raw) return empty;
    const s = JSON.parse(raw) as Partial<Settings>;
    const contacts = (Array.isArray(s.contacts) ? s.contacts : []).filter(
      (c): c is Contact => !!c && typeof c.name === 'string' && typeof c.email === 'string' && validEmail(c.email),
    );
    return {
      contacts,
      guestIndex: Math.min(Math.max(0, Number(s.guestIndex) || 0), Math.max(0, contacts.length - 1)),
      hostName: typeof s.hostName === 'string' ? s.hostName : '',
    };
  } catch {
    return empty;
  }
}

async function boot(): Promise<void> {
  mirror(renderScreen({ kind: 'loading' }, TZ));
  const glasses = await connectGlasses();
  const settings = await loadSettings(glasses);
  const saveSettings = () => glasses.setItem(SETTINGS_KEY, JSON.stringify(settings));

  // The session token is the only thing this page stores about the calendar.
  const api = new Api(await glasses.getItem(TOKEN_KEY));
  const newSession = async () => {
    const token = await api.start();
    if (token) await glasses.setItem(TOKEN_KEY, token);
    return token;
  };
  if (!api.hasToken) await newSession();

  const backend: Backend = {
    async session(): Promise<SessionInfo | ApiError> {
      let r = await api.session();
      // The backend no longer knows this session (its data was reset): start a new one.
      if (!r.ok && r.error === 'unauthorized' && (await newSession())) r = await api.session();
      return r;
    },
    ask: (req) => api.ask(req),
    book: (req) => api.book(req),
  };

  let tried = (await glasses.getItem(TRIED_KEY)) === '1';
  const renderTry = () => step('step-try', tried, tried ? 'Done' : 'Type a time above, or tap and speak');

  const controller: Controller = new Controller(glasses, backend, () => settings, {
    onLens: (screen) => {
      mirror(screen);
      if (!tried && controller?.current.kind === 'result') {
        tried = true;
        void glasses.setItem(TRIED_KEY, '1');
        renderTry();
      }
    },
    onLog: log,
    onSession: renderCalendar,
  });

  // ---- calendar card ------------------------------------------------------
  function renderCalendar(info: SessionInfo | null): void {
    const status = $('status');
    const card = $('cal');
    card.replaceChildren();
    if (!info) {
      status.textContent = 'Offline';
      status.className = 'pill warn';
      step('step-cal', false, 'Backend not reachable', true);
      card.append(el('p', { className: 'hint' }, `Cannot reach the Pencil backend at ${API_URL}. Start it with "npm run dev".`));
      return;
    }
    if (info.calendarMode === 'demo') {
      status.textContent = 'Sample calendar';
      status.className = 'pill warn';
      step('step-cal', true, 'Built-in sample calendar');
      card.append(
        el('p', {}, 'Using the built-in sample calendar.'),
        el('p', { className: 'hint' }, 'Nothing is read from a real calendar and no invite email is sent. Add Google credentials to .env to use your own calendar.'),
      );
      return;
    }
    if (info.connected) {
      status.textContent = 'Calendar connected';
      status.className = 'pill ok';
      step('step-cal', true, info.email ?? 'Google Calendar');
      const off = el('button', { type: 'button', className: 'link' }, 'Disconnect');
      off.addEventListener('click', async () => {
        await api.disconnect();
        log('Calendar disconnected and access revoked.');
        await controller.refreshSession();
        await controller.home();
      });
      card.append(el('p', {}, `Signed in${info.email ? ` as ${info.email}` : ''}.`), off);
      return;
    }
    status.textContent = 'Not connected';
    status.className = 'pill warn';
    step('step-cal', false, 'Not connected', true);
    const copy = el('button', { type: 'button', className: 'link' }, 'Copy link');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(info.pairUrl ?? '');
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy it by hand';
      }
    });
    card.append(
      el(
        'ol',
        { className: 'steps' },
        el('li', {}, 'In any browser, open ', el('span', { className: 'url' }, info.pairUrl ?? ''), ' ', copy),
        el('li', {}, 'Enter this code:'),
      ),
      el('p', { className: 'code' }, info.pairCode ?? '------'),
      el('p', { className: 'hint' }, 'Then sign in with Google. This page updates by itself. The code works once and expires after 10 minutes.'),
    );
  }

  // ---- guests -------------------------------------------------------------
  function renderGuests(): void {
    const list = $('guests');
    list.replaceChildren();
    const names = settings.contacts.map((c) => c.name.split(/\s+/)[0]).join(', ');
    // Open by itself only while there is nobody to invite.
    step('step-guests', settings.contacts.length > 0, names || 'Add who you meet', settings.contacts.length === 0 ? true : undefined);
    settings.contacts.forEach((c, i) => {
      const radio = el('input', { type: 'radio', name: 'guest', checked: i === settings.guestIndex });
      radio.addEventListener('change', async () => {
        settings.guestIndex = i;
        await saveSettings();
        renderGuests();
        await controller.settingsChanged();
      });
      const remove = el('button', { type: 'button', title: 'Remove' }, '\u00d7');
      remove.setAttribute('aria-label', `Remove ${c.name}`);
      remove.addEventListener('click', async () => {
        settings.contacts.splice(i, 1);
        settings.guestIndex = Math.min(settings.guestIndex, Math.max(0, settings.contacts.length - 1));
        await saveSettings();
        renderGuests();
        await controller.settingsChanged();
      });
      list.append(
        el(
          'li',
          { className: i === settings.guestIndex ? 'on' : '' },
          el('label', {}, radio, el('span', { className: 'who' }, c.name, el('small', {}, c.email))),
          remove,
        ),
      );
    });
  }

  $<HTMLFormElement>('guest-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $<HTMLInputElement>('guest-name');
    const email = $<HTMLInputElement>('guest-email');
    const c = { name: name.value.trim(), email: email.value.trim() };
    if (!c.name || !validEmail(c.email)) return;
    settings.contacts.push(c);
    if (settings.contacts.length === 1) settings.guestIndex = 0;
    name.value = email.value = '';
    await saveSettings();
    renderGuests();
    await controller.settingsChanged();
  });

  const host = $<HTMLInputElement>('host-name');
  host.value = settings.hostName;
  host.addEventListener('change', async () => {
    settings.hostName = host.value.trim();
    await saveSettings();
  });

  // ---- typed fallback and on-page remote ----------------------------------
  $<HTMLFormElement>('type-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>('type-text');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    await controller.askText(text);
  });

  $('remote').addEventListener('click', (e) => {
    const input = (e.target as HTMLElement).closest<HTMLElement>('[data-input]')?.dataset.input as Input | undefined;
    if (input) void controller.input(input);
  });

  $('mode-hint').textContent =
    glasses.kind === 'even'
      ? 'Connected to the glasses. These buttons do the same as a tap or swipe on the temple.'
      : 'Browser preview (no glasses found). Use these buttons, or Enter and the arrow keys.';

  renderGuests();
  renderTry();
  log(glasses.kind === 'even' ? 'Glasses bridge ready.' : 'Running as a browser preview.');
  await controller.start();

  // Development builds only: lets a script drive the simulator, which can send
  // taps but cannot type into the page. Example:
  //   http://localhost:5173/?guest=Sam%20Lee,sam@example.com&ask=Thursday%20at%203
  if (import.meta.env.DEV) {
    const q = new URLSearchParams(window.location.search);
    const [name, email] = (q.get('guest') ?? '').split(',').map((x) => x.trim());
    if (name && email && validEmail(email) && !settings.contacts.some((c) => c.email === email)) {
      settings.contacts.push({ name, email });
      settings.guestIndex = settings.contacts.length - 1;
      await saveSettings();
      renderGuests();
      await controller.settingsChanged();
    }
    const ask = q.get('ask');
    if (ask) await controller.askText(ask);
  }
}

void boot();
