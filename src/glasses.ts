/**
 * The glasses, behind one small interface.
 *
 * EvenGlasses talks to real G2 glasses or the official simulator through the
 * Even Hub SDK. PreviewGlasses is used when the page is opened in an ordinary
 * browser, so the flow can be tried with the keyboard and the laptop mic.
 */
import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { SAMPLE_RATE } from './audio.ts';
import { MAX_ROWS, type Screen } from './lens.ts';
import { STRIP_HALF, STRIP_HEIGHT, stripImages } from './strip.ts';

export type Input = 'tap' | 'double' | 'up' | 'down' | 'background';

export interface Glasses {
  readonly kind: 'even' | 'preview';
  show(screen: Screen): Promise<void>;
  onInput(cb: (input: Input) => void): void;
  onAudio(cb: (pcm: Uint8Array) => void): void;
  /** Opens or closes the microphone. Resolves false if it could not be opened. */
  mic(on: boolean): Promise<boolean>;
  /** Hands control back to the glasses' own exit prompt. */
  exit(): Promise<void>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/**
 * The lens layout. Every screen uses the same containers, so moving between
 * screens only changes text and brightness and never rebuilds the page.
 * Brightness runs from 0 (dimmest) to 4.
 */
const LEFT = 16;
const BRIGHT = 4;
const DIM = 2;
interface Zone {
  id: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
const HEAD: Zone = { id: 1, name: 'head', x: LEFT, y: 6, w: 392, h: 36 };
// The tag also receives taps and swipes. The container that captures input
// must be an ordinary one whose text fits, or swipes scroll it instead of
// being reported; the tag is the least noticeable place for that.
const TAG: Zone = { id: 2, name: 'tag', x: 416, y: 6, w: 152, h: 36 };
const DETAIL: Zone = { id: 3, name: 'detail', x: LEFT, y: 42, w: 552, h: 34 };
const ROWS: Zone[] = [0, 1, 2].map((i) => ({ id: 4 + i, name: `row${i + 1}`, x: LEFT, y: 124 + i * 32, w: 552, h: 32 }));
const FOOT: Zone = { id: 7, name: 'foot', x: LEFT, y: 246, w: 552, h: 36 };
/** A two-pixel-high bordered box: the line above the foot. */
const RULE: Zone = { id: 8, name: 'rule', x: LEFT, y: 236, w: 544, h: 2 };
const STRIP_Y = 76;
const STRIPS: Zone[] = [0, 1].map((i) => ({ id: 9 + i, name: `strip${i + 1}`, x: LEFT + i * STRIP_HALF, y: STRIP_Y, w: STRIP_HALF, h: STRIP_HEIGHT }));

interface Cell {
  zone: Zone;
  content: string;
  textColor: number;
}

/** A zone is never sent empty: one space keeps hosts from ignoring the update. */
function cells(s: Screen): Cell[] {
  const cell = (zone: Zone, content: string, textColor: number): Cell => ({ zone, content: content || ' ', textColor });
  return [
    cell(HEAD, s.head, BRIGHT),
    cell(TAG, s.tag, 1),
    cell(DETAIL, s.detail, DIM),
    ...ROWS.slice(0, MAX_ROWS).map((zone, i) => cell(zone, s.rows[i]?.text ?? '', s.rows[i]?.on ? BRIGHT : DIM)),
    cell(FOOT, s.foot, 3),
  ];
}

/** A host call that never answers must not freeze the app. */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

class EvenGlasses implements Glasses {
  readonly kind = 'even' as const;
  private inputCb: (i: Input) => void = () => {};
  private audioCb: (pcm: Uint8Array) => void = () => {};
  private created = false;
  private last: Cell[] = [];
  /** The strip now on the lens: its description, and the bytes of each half. */
  private stripKey = 'null';
  private lastStrip: string[] = [];
  private lastTapAt = 0;
  /** Lens writes are serialised: the link to the glasses handles one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private bridge: EvenAppBridge) {
    bridge.onEvenHubEvent((ev) => this.handle(ev));
  }

  private handle(ev: EvenHubEvent): void {
    if (ev.audioEvent) {
      this.audioCb(ev.audioEvent.audioPcm);
      return;
    }
    if (ev.sysEvent?.imuData) return;
    const e = ev.textEvent ?? ev.sysEvent ?? ev.listEvent;
    if (!e) return;
    // A click is enum value 0, which some hosts drop from the payload entirely,
    // so a missing type means a click. Depending on firmware it arrives as a
    // text event, a system event, or both.
    const type = e.eventType ?? OsEventTypeList.CLICK_EVENT;
    switch (type) {
      case OsEventTypeList.CLICK_EVENT: {
        const t = Date.now();
        if (t - this.lastTapAt < 200) return; // same tap, reported twice
        this.lastTapAt = t;
        return this.inputCb('tap');
      }
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        return this.inputCb('double');
      case OsEventTypeList.SCROLL_TOP_EVENT:
        return this.inputCb('up');
      case OsEventTypeList.SCROLL_BOTTOM_EVENT:
        return this.inputCb('down');
      case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      case OsEventTypeList.ABNORMAL_EXIT_EVENT:
      case OsEventTypeList.SYSTEM_EXIT_EVENT:
        return this.inputCb('background');
      default:
        return;
    }
  }

  private page(all: Cell[]) {
    const box = (z: Zone) => ({ containerID: z.id, containerName: z.name, xPosition: z.x, yPosition: z.y, width: z.w, height: z.h });
    const textObject = all.map(
      (c) =>
        new TextContainerProperty({
          ...box(c.zone),
          paddingLength: 0,
          content: c.content,
          textColor: c.textColor,
          isEventCapture: c.zone === TAG ? 1 : 0,
        }),
    );
    textObject.push(
      new TextContainerProperty({ ...box(RULE), paddingLength: 0, content: '', borderWidth: 1, borderColor: 5, borderRadius: 0, isEventCapture: 0 }),
    );
    const imageObject = STRIPS.map((z) => new ImageContainerProperty(box(z)));
    return { containerTotalNum: textObject.length + imageObject.length, textObject, imageObject };
  }

  private async build(all: Cell[]): Promise<void> {
    if (!this.created) {
      const r = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(this.page(all)));
      // After a page reload the startup page already exists; rebuild it instead.
      if (r !== StartUpPageCreateResult.success) await this.bridge.rebuildPageContainer(new RebuildPageContainer(this.page(all)));
      this.created = true;
    } else {
      await this.bridge.rebuildPageContainer(new RebuildPageContainer(this.page(all)));
    }
    this.last = all;
    // A fresh page has empty images, which is what no strip looks like.
    this.stripKey = 'null';
    this.lastStrip = [];
  }

  private async paint(screen: Screen): Promise<void> {
    const all = cells(screen);
    if (!this.created) {
      await this.build(all);
    } else {
      // Only the zones that changed are sent, in place: no flicker, unlike a rebuild.
      for (let i = 0; i < all.length; i++) {
        const c = all[i];
        const was = this.last[i];
        if (was && was.content === c.content && was.textColor === c.textColor) continue;
        const ok = await this.bridge.textContainerUpgrade(
          new TextContainerUpgrade({ containerID: c.zone.id, containerName: c.zone.name, content: c.content, textColor: c.textColor }),
        );
        if (!ok) {
          await this.build(all);
          break;
        }
      }
      this.last = all;
    }
    await this.paintStrip(screen);
  }

  /** The day strip is a picture. It is sent after the text, and only the halves that changed. */
  private async paintStrip(screen: Screen): Promise<void> {
    const key = JSON.stringify(screen.strip);
    if (key === this.stripKey) return;
    try {
      const images = await stripImages(screen.strip);
      let all = true;
      for (let i = 0; i < STRIPS.length; i++) {
        const print = images[i].join(',');
        if (this.lastStrip[i] === print) continue;
        const r = await this.bridge.updateImageRawData(
          new ImageRawDataUpdate({ containerID: STRIPS[i].id, containerName: STRIPS[i].name, imageData: Array.from(images[i]) }),
        );
        if (ImageRawDataUpdateResult.isSuccess(ImageRawDataUpdateResult.normalize(r))) this.lastStrip[i] = print;
        else all = false;
      }
      if (all) this.stripKey = key;
    } catch {
      /* the strip is an extra; the text zones already carry the answer */
    }
  }

  show(screen: Screen): Promise<void> {
    const run = () => this.paint(screen);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  onInput(cb: (i: Input) => void): void {
    this.inputCb = cb;
  }
  onAudio(cb: (pcm: Uint8Array) => void): void {
    this.audioCb = cb;
  }
  async mic(on: boolean): Promise<boolean> {
    return within(this.bridge.audioControl(on), 4000, false);
  }
  async exit(): Promise<void> {
    // 1 = let the glasses show their own "exit?" layer rather than closing outright.
    await within(this.bridge.shutDownPageContainer(1), 3000, false);
    // If the wearer confirms, the lens page is gone. Start from scratch on the next update.
    this.created = false;
    this.last = [];
    this.stripKey = 'null';
    this.lastStrip = [];
  }
  async getItem(key: string): Promise<string | null> {
    // The app's storage survives longer than the web view's; the browser copy is the fallback.
    const v = await within(this.bridge.getLocalStorage(key), 1500, '');
    return v || localGet(key);
  }
  async setItem(key: string, value: string): Promise<void> {
    localSet(key, value);
    await within(this.bridge.setLocalStorage(key, value), 1500, false);
  }
}

function localGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function localSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode: settings last for this visit only */
  }
}

class PreviewGlasses implements Glasses {
  readonly kind = 'preview' as const;
  private inputCb: (i: Input) => void = () => {};
  private audioCb: (pcm: Uint8Array) => void = () => {};
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;

  constructor() {
    window.addEventListener('keydown', (e) => {
      const el = e.target as HTMLElement | null;
      if (el && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName)) return;
      const map: Record<string, Input> = { Enter: 'tap', ' ': 'tap', ArrowUp: 'up', ArrowDown: 'down', Escape: 'double' };
      const input = map[e.key];
      if (input) {
        e.preventDefault();
        this.inputCb(input);
      }
    });
  }

  async show(): Promise<void> {
    /* the on-page mirror is the display in preview mode */
  }
  onInput(cb: (i: Input) => void): void {
    this.inputCb = cb;
  }
  onAudio(cb: (pcm: Uint8Array) => void): void {
    this.audioCb = cb;
  }

  async mic(on: boolean): Promise<boolean> {
    if (!on) {
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      await this.ctx?.close().catch(() => undefined);
      this.ctx = null;
      return true;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      this.ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
      const source = this.ctx.createMediaStreamSource(this.stream);
      // Same framing the glasses use: 16-bit little-endian PCM.
      const node = this.ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = (e) => {
        const f32 = e.inputBuffer.getChannelData(0);
        const out = new Uint8Array(f32.length * 2);
        const view = new DataView(out.buffer);
        for (let i = 0; i < f32.length; i++) {
          const s = Math.max(-1, Math.min(1, f32[i]));
          view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        }
        this.audioCb(out);
      };
      source.connect(node);
      node.connect(this.ctx.destination);
      return true;
    } catch {
      return false;
    }
  }
  async exit(): Promise<void> {}
  async getItem(key: string): Promise<string | null> {
    return localGet(key);
  }
  async setItem(key: string, value: string): Promise<void> {
    localSet(key, value);
  }
}

/**
 * True inside the Even app or the official simulator. Both inject
 * `window.flutter_inappwebview.callHandler`; an ordinary browser has neither.
 * (The SDK's own bridge object exists everywhere, so it cannot be used to tell.)
 */
function hasEvenHost(): boolean {
  const host = (window as unknown as { flutter_inappwebview?: { callHandler?: unknown } }).flutter_inappwebview;
  return typeof host?.callHandler === 'function';
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Picks real glasses when the host is there, the browser preview otherwise.
 * Add `?glasses=preview` or `?glasses=even` to the page address to force one.
 */
export async function connectGlasses(waitMs = 1500): Promise<Glasses> {
  const forced = new URLSearchParams(window.location.search).get('glasses');
  if (forced !== 'preview') {
    // The host object is injected before the page loads; the short wait is only a safety margin.
    const deadline = Date.now() + (forced === 'even' ? 15_000 : waitMs);
    while (!hasEvenHost() && Date.now() < deadline) await sleep(50);
    if (hasEvenHost()) {
      const bridge = await Promise.race([waitForEvenAppBridge().catch(() => null), sleep(10_000).then(() => null)]);
      if (bridge) return new EvenGlasses(bridge);
    }
  }
  return new PreviewGlasses();
}
