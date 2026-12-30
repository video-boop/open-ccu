// Scope maths for the scopes view: IRE levels, RGB parade, and the link between the
// picture and the scopes. Pure functions (no DOM) so the tests can run them in Node.
// Pictures are RGBA pixels (ImageData.data) of a w×h preview frame. Scope positions run
// 0…1 across and 0…1 down, whatever size the scope is drawn at.
import { vectorTargets } from './rcp.js';

export const KINDS = ['waveform', 'parade', 'vectorscope'];
export { vectorTargets };

// ---------- levels ----------
// Preview pictures reach the browser as full-range RGB: 0 is 0 IRE, 255 is 100 IRE.
const lumaOf = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b; // Rec.709
export const levels = (r, g, b) => ({ y: lumaOf(r, g, b) / 2.55, r: r / 2.55, g: g / 2.55, b: b / 2.55 });
export const ireToY = (ire) => 1 - ire / 100;
export const yToIre = (y) => (1 - y) * 100;

// ---------- traces ----------
// RGB parade: three waveforms side by side (R, G, B), each laneW columns wide.
// Same bins as waveform(): row 0 is 100 IRE, row outH-1 is 0 IRE.
export function parade(px, w, h, laneW, outH) {
  const outW = laneW * 3;
  const bins = new Uint32Array(outW * outH);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const col = Math.min(laneW - 1, Math.floor((x * laneW) / w));
      for (let c = 0; c < 3; c++) {
        const row = outH - 1 - Math.min(outH - 1, Math.floor((px[i + c] / 255) * outH));
        bins[row * outW + c * laneW + col]++;
      }
    }
  }
  return bins;
}

// Hit counts -> RGBA in one colour. Log scale so faint detail still shows.
// `out` starts clear (a new ImageData); most bins are empty and are skipped.
export function tracePixels(bins, [r, g, b], out) {
  let max = 1;
  for (const v of bins) if (v > max) max = v;
  const scale = 255 / Math.log1p(max);
  for (let i = 0; i < bins.length; i++) {
    if (!bins[i]) continue;
    out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b;
    out[i * 4 + 3] = Math.min(255, 60 + Math.log1p(bins[i]) * scale);
  }
  return out;
}

// ---------- picture -> scopes ----------
const clamp01 = (v) => Math.min(1, Math.max(0, v));

// The pixel under a point of the picture (u across, v down, both 0…1).
export function pixelAt(px, w, h, u, v) {
  const x = Math.min(w - 1, Math.floor(clamp01(u) * w));
  const y = Math.min(h - 1, Math.floor(clamp01(v) * h));
  const i = (y * w + x) * 4;
  return [px[i], px[i + 1], px[i + 2]];
}

// Where a pixel at picture column u (0…1) lands on a scope. The parade has one per lane.
export function scopePoints(kind, u, r, g, b) {
  if (kind === 'waveform') return [{ x: u, y: clamp01(1 - lumaOf(r, g, b) / 255) }];
  if (kind === 'parade') return [['r', r], ['g', g], ['b', b]].map(([ch, v], i) => ({ ch, x: (i + u) / 3, y: 1 - v / 255 }));
  const y = lumaOf(r, g, b);
  return [{ x: clamp01(0.5 + (b - y) / 255 / 1.8556), y: clamp01(0.5 - (r - y) / 255 / 1.5748) }];
}

// ---------- scopes -> picture ----------
// A region is a box on a scope; parade boxes stay inside one lane (ch 0…2).
const HOVER = { waveform: [0.012, 0.02], parade: [0.004, 0.02], vectorscope: [0.02, 0.02] };
const laneOf = (x) => Math.min(2, Math.max(0, Math.floor(x * 3)));
function region(kind, ch, x0, x1, y0, y1) {
  if (kind !== 'parade') return { kind, x0, x1, y0, y1 };
  return { kind, ch, x0: Math.max(ch / 3, x0), x1: Math.min((ch + 1) / 3, x1), y0, y1 };
}

// The small box around the pointer while hovering.
export function regionAround(kind, x, y) {
  const [dx, dy] = HOVER[kind];
  return region(kind, laneOf(x), x - dx, x + dx, y - dy, y + dy);
}

// The box dragged from a to b. A parade drag stays in the lane where it began.
export function regionFrom(kind, a, b) {
  return region(kind, laneOf(a.x), Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y));
}

// Which pixels of the picture land inside a region: one byte per pixel, and how many.
export function matchMask(px, w, h, { kind, ch, x0, x1, y0, y1 }) {
  const mask = new Uint8Array(w * h);
  const e = 1e-6; // full white and full black sit exactly on the edge
  let count = 0;
  for (let n = 0, i = 0; n < mask.length; n++, i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    const u = ((n % w) + 0.5) / w;
    let x, y;
    if (kind === 'waveform') { x = u; y = 1 - lumaOf(r, g, b) / 255; }
    else if (kind === 'parade') { x = (ch + u) / 3; y = 1 - px[i + ch] / 255; }
    else {
      const l = lumaOf(r, g, b);
      x = 0.5 + (b - l) / 255 / 1.8556; y = 0.5 - (r - l) / 255 / 1.5748;
    }
    if (x >= x0 - e && x <= x1 + e && y >= y0 - e && y <= y1 + e) { mask[n] = 1; count++; }
  }
  return { mask, count };
}

// ---------- graticule and layout ----------
// Skin-tone line (the I-line): people's skin sits close to this hue, light or dark.
export const SKIN_TONE_DEG = 123;
export function skinLine() {
  const a = (SKIN_TONE_DEG * Math.PI) / 180;
  return { x: 0.5 + 0.5 * Math.cos(a), y: 0.5 - 0.5 * Math.sin(a) };
}

// Where a w×h picture sits in a box when it is fitted without cropping.
export function containRect(boxW, boxH, w, h) {
  const k = Math.min(boxW / w, boxH / h);
  return { x: (boxW - w * k) / 2, y: (boxH - h * k) / 2, w: w * k, h: h * k };
}
