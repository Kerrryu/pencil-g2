/**
 * Draws the day strip: the working day as one bar, busy blocks filled in,
 * a cap above the time that was asked for, and hatching on the time the
 * cursor is on. Used for the lens (as two images side by side, because one
 * lens image can be at most 288 pixels wide) and for the mirror on the phone.
 */
import type { Strip } from './lens.ts';

export const STRIP_WIDTH = 544;
export const STRIP_HEIGHT = 40;
/** Each half is one lens image. */
export const STRIP_HALF = STRIP_WIDTH / 2;

const BAR_TOP = 8;
const BAR_HEIGHT = 16;

/**
 * @param offset  how far this canvas starts from the left edge of the strip
 */
export function drawStrip(g: CanvasRenderingContext2D, strip: Strip | null, offset = 0, ink = '#fff'): void {
  const w = g.canvas.width;
  g.fillStyle = '#000';
  g.fillRect(0, 0, w, g.canvas.height);
  if (!strip) return;
  g.save();
  g.translate(-offset, 0);
  const x = (f: number) => Math.round(f * (STRIP_WIDTH - 1));
  g.fillStyle = ink;
  g.strokeStyle = ink;
  g.lineWidth = 1;

  // The cursor's time: diagonal hatching inside the bar.
  if (strip.pick) {
    const a = x(strip.pick[0]);
    const b = x(strip.pick[1]);
    g.save();
    g.beginPath();
    g.rect(a, BAR_TOP, b - a, BAR_HEIGHT);
    g.clip();
    g.beginPath();
    for (let i = a - BAR_HEIGHT; i < b + BAR_HEIGHT; i += 4) {
      g.moveTo(i + 0.5, BAR_TOP + BAR_HEIGHT);
      g.lineTo(i + BAR_HEIGHT + 0.5, BAR_TOP);
    }
    g.stroke();
    g.restore();
    g.strokeRect(a + 0.5, BAR_TOP + 0.5, b - a - 1, BAR_HEIGHT - 1);
  }
  for (const [from, to] of strip.busy) g.fillRect(x(from), BAR_TOP, Math.max(2, x(to) - x(from)), BAR_HEIGHT);
  g.strokeRect(0.5, BAR_TOP + 0.5, STRIP_WIDTH - 1, BAR_HEIGHT - 1);

  // The asked-for time: a cap above the bar.
  if (strip.asked) g.fillRect(x(strip.asked[0]), 0, Math.max(3, x(strip.asked[1]) - x(strip.asked[0])), 5);

  g.font = '11px sans-serif';
  g.textBaseline = 'top';
  for (const label of strip.labels) {
    const at = x(label.at);
    g.fillRect(Math.min(at, STRIP_WIDTH - 1), BAR_TOP + BAR_HEIGHT, 1, 3);
    const width = g.measureText(label.text).width;
    g.fillText(label.text, Math.max(0, Math.min(STRIP_WIDTH - width, at - width / 2)), BAR_TOP + BAR_HEIGHT + 4);
  }
  g.restore();
}

/** The two lens images as PNG bytes, left half then right half. */
export async function stripImages(strip: Strip | null): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const offset of [0, STRIP_HALF]) {
    const canvas = document.createElement('canvas');
    canvas.width = STRIP_HALF;
    canvas.height = STRIP_HEIGHT;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('no canvas');
    drawStrip(g, strip, offset);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('no image');
    out.push(new Uint8Array(await blob.arrayBuffer()));
  }
  return out;
}
