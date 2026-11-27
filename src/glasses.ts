/**
 * The glasses, behind one small interface.
 *
 * EvenGlasses talks to real G2 glasses or the official simulator through the
 * Even Hub SDK. PreviewGlasses is used when the page is opened in an ordinary
 * browser, so the flow can be tried with the keyboard and the laptop mic.
 */
import {
  CreateStartUpPageContainer,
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

export type Input = 'tap' | 'double' | 'up' | 'down' | 'background';

export interface Glasses {
  readonly kind: 'even' | 'preview';
  show(text: string): Promise<void>;
  onInput(cb: (input: Input) => void): void;
  onAudio(cb: (pcm: Uint8Array) => void): void;
  /** Opens or closes the microphone. Resolves false if it could not be opened. */
  mic(on: boolean): Promise<boolean>;
  /** Hands control back to the glasses' own exit prompt. */
  exit(): Promise<void>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const CONTAINER = { containerID: 1, containerName: 'main' };

/** A host call that never answers must not freeze the app. */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

class EvenGlasses implements Glasses {
  readonly kind = 'even' as const;
  private inputCb: (i: Input) => void = () => {};
  private audioCb: (pcm: Uint8Array) => void = () => {};
  private created = false;
  private last = '';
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

  /** One full-screen text container. It is also the one that receives taps and swipes. */
  private page(content: string) {
    return {
      containerTotalNum: 1,
      textObject: [
        new TextContainerProperty({
          ...CONTAINER,
          // Inset from the display edges, where text is hardest to read.
          xPosition: 28,
          yPosition: 24,
          width: 520,
          height: 240,
          paddingLength: 4,
          content,
          isEventCapture: 1,
        }),
      ],
    };
  }

  show(text: string): Promise<void> {
    const run = async () => {
      if (text === this.last) return;
      if (!this.created) {
        const r = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(this.page(text)));
        // After a page reload the startup page already exists; rebuild it instead.
        if (r !== StartUpPageCreateResult.success) await this.bridge.rebuildPageContainer(new RebuildPageContainer(this.page(text)));
        this.created = true;
      } else {
        // In-place text update: no flicker, unlike a rebuild.
        const ok = await this.bridge.textContainerUpgrade(new TextContainerUpgrade({ ...CONTAINER, content: text }));
        if (!ok) await this.bridge.rebuildPageContainer(new RebuildPageContainer(this.page(text)));
      }
      this.last = text;
    };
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
    this.last = '';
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
