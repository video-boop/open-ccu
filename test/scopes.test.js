import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  levels, ireToY, yToIre, parade, scopePoints, pixelAt, regionAround, regionFrom, matchMask,
  containRect, skinLine, SKIN_TONE_DEG, tracePixels,
} from '../public/scopes.js';
import { waveform, vectorscope, vectorTargets } from '../public/rcp.js';

const rgba = (...colours) => new Uint8ClampedArray(colours.flatMap((c) => [...c, 255]));
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);
const BLACK = [0, 0, 0], WHITE = [255, 255, 255], RED = [255, 0, 0], GREEN = [0, 255, 0];

// ---------- IRE ----------
test('black is 0 IRE, white is 100 IRE and luma uses Rec.709 weights', () => {
  assert.deepEqual(levels(...BLACK), { y: 0, r: 0, g: 0, b: 0 });
  near(levels(...WHITE).y, 100);
  near(levels(...GREEN).y, 71.52);
  assert.equal(levels(...GREEN).g, 100);
});

test('100 IRE is the top of the graticule, 50 the middle and 0 the bottom', () => {
  assert.deepEqual([100, 50, 0].map(ireToY), [0, 0.5, 1]);
  assert.equal(yToIre(ireToY(75)), 75);
});

// ---------- parade ----------
test('parade puts each channel in its own lane', () => {
  // One pure red pixel, 2 columns per lane, 10 levels.
  const bins = parade(rgba(RED), 1, 1, 2, 10);
  const at = (col, row) => bins[row * 6 + col];
  assert.equal(bins.length, 60);
  assert.equal(at(0, 0), 1); // R lane: full level, top
  assert.equal(at(2, 9), 1); // G lane: zero, bottom
  assert.equal(at(4, 9), 1); // B lane: zero, bottom
  assert.equal(bins.reduce((a, b) => a + b, 0), 3);
});

test('parade keeps left and right of the picture left and right inside every lane', () => {
  const bins = parade(rgba(BLACK, WHITE), 2, 1, 2, 10);
  for (const lane of [0, 1, 2]) {
    assert.equal(bins[9 * 6 + lane * 2], 1);
    assert.equal(bins[0 * 6 + lane * 2 + 1], 1);
  }
});

test('every picture column gets its own trace column, with no gaps from rounding', () => {
  const w = 480, px = new Uint8ClampedArray(w * 4);
  const perColumn = (bins, cols) => Array.from({ length: cols }, (_, c) => bins[c]);
  assert.deepEqual(perColumn(waveform(px, w, 1, w, 1), w), Array(w).fill(1));
  assert.deepEqual(perColumn(parade(px, w, 1, w, 1), w * 3), Array(w * 3).fill(1));
});

// ---------- picture point -> scope position ----------
test('a picture point sits on the waveform at its own column and luma', () => {
  const [p] = scopePoints('waveform', 0.25, ...WHITE);
  near(p.x, 0.25); near(p.y, 0);
  near(scopePoints('waveform', 0.8, ...GREEN)[0].y, 1 - 0.7152);
});

test('a picture point has one position per parade lane', () => {
  const pts = scopePoints('parade', 0.5, 255, 0, 51);
  assert.deepEqual(pts.map((p) => p.ch), ['r', 'g', 'b']);
  near(pts[0].x, 0.5 / 3); near(pts[1].x, 1.5 / 3); near(pts[2].x, 2.5 / 3);
  near(pts[0].y, 0); near(pts[1].y, 1); near(pts[2].y, 0.8);
});

test('vectorscope position: grey in the centre, Cb to the right, Cr up', () => {
  const [grey] = scopePoints('vectorscope', 0, 128, 128, 128);
  near(grey.x, 0.5); near(grey.y, 0.5);
  const [blue] = scopePoints('vectorscope', 0, 0, 0, 255);
  near(blue.x, 1); assert.ok(blue.y > 0.5); // full blue: Cb +0.5, Cr slightly negative
  const [red] = scopePoints('vectorscope', 0, 255, 0, 0);
  near(red.y, 0); assert.ok(red.x < 0.5);
});

test('75% bars land in their vectorscope targets', () => {
  const v = 0.75 * 255;
  const bars = { R: [v, 0, 0], Mg: [v, 0, v], B: [0, 0, v], Cy: [0, v, v], G: [0, v, 0], Yl: [v, v, 0] };
  for (const t of vectorTargets(1)) {
    const [p] = scopePoints('vectorscope', 0, ...bars[t.label]);
    near(p.x, t.x); near(p.y, t.y);
  }
});

test('the hover marker lands on the bin the trace drew', () => {
  const c = [200, 120, 60], px = rgba(BLACK, c, BLACK, BLACK);
  const [w] = scopePoints('waveform', 1.5 / 4, ...c);
  assert.equal(waveform(px, 4, 1, 4, 64)[Math.floor(w.y * 64) * 4 + Math.floor(w.x * 4)], 1);
  const [q] = scopePoints('vectorscope', 0, ...c);
  assert.equal(vectorscope(rgba(c), 1, 1, 64)[Math.floor(q.y * 64) * 64 + Math.floor(q.x * 64)], 1);
  const lanes = parade(px, 4, 1, 4, 64);
  for (const p of scopePoints('parade', 1.5 / 4, ...c)) {
    assert.equal(lanes[Math.min(63, Math.floor(p.y * 64)) * 12 + Math.floor(p.x * 12)], 1, p.ch);
  }
});

test('the skin-tone line runs from the centre up and left at 123 degrees', () => {
  assert.equal(SKIN_TONE_DEG, 123);
  const { x, y } = skinLine();
  near(Math.hypot(x - 0.5, y - 0.5), 0.5);
  near((Math.atan2(0.5 - y, x - 0.5) * 180) / Math.PI, 123);
  // A typical skin colour is close to it.
  const [p] = scopePoints('vectorscope', 0, 200, 150, 125);
  near((Math.atan2(0.5 - p.y, p.x - 0.5) * 180) / Math.PI, 123, 8);
});

test('pixelAt reads the pixel under a picture point and stays inside the picture', () => {
  const px = rgba(BLACK, RED, GREEN, WHITE); // 2×2
  assert.deepEqual(pixelAt(px, 2, 2, 0.75, 0.25).slice(0, 3), RED);
  assert.deepEqual(pixelAt(px, 2, 2, 0.1, 0.9).slice(0, 3), GREEN);
  assert.deepEqual(pixelAt(px, 2, 2, 1, 1).slice(0, 3), WHITE);
});

// ---------- scope position -> matching pixels ----------
test('a waveform position matches only pixels at that column and level', () => {
  // Top row white, black, white, black; bottom row all black.
  const px = rgba(WHITE, BLACK, WHITE, BLACK, BLACK, BLACK, BLACK, BLACK);
  const hit = matchMask(px, 4, 2, regionAround('waveform', 2.5 / 4, 0));
  assert.deepEqual([...hit.mask], [0, 0, 1, 0, 0, 0, 0, 0]);
  assert.equal(hit.count, 1);
});

test('dragging across the waveform matches every pixel in that level range', () => {
  const px = rgba(WHITE, BLACK, [128, 128, 128], WHITE);
  const hit = matchMask(px, 4, 1, regionFrom('waveform', { x: 1, y: 0.4 }, { x: 0, y: 0 }));
  assert.deepEqual([...hit.mask], [1, 0, 0, 1]);
});

test('a parade position matches on the channel of its lane', () => {
  const px = rgba(RED, GREEN);
  const top = (x) => [...matchMask(px, 2, 1, regionFrom('parade', { x, y: 0 }, { x: x + 0.3, y: 0.2 })).mask];
  assert.deepEqual(top(0.01), [1, 0]);
  assert.deepEqual(top(0.34), [0, 1]);
  assert.deepEqual(top(0.68), [0, 0]);
});

test('a parade drag stays in the lane it started in', () => {
  const r = regionFrom('parade', { x: 0.4, y: 0 }, { x: 0.95, y: 1 });
  assert.equal(r.ch, 1);
  near(r.x0, 0.4); near(r.x1, 2 / 3);
});

test('a vectorscope position matches pixels of that colour anywhere in the picture', () => {
  const px = rgba([191, 0, 0], [128, 128, 128], [191, 0, 0], [0, 191, 0]);
  const t = vectorTargets(1).find((v) => v.label === 'R');
  assert.deepEqual([...matchMask(px, 2, 2, regionAround('vectorscope', t.x, t.y)).mask], [1, 0, 1, 0]);
});

test('hovering a pixel and then its scope position finds that pixel again', () => {
  const px = rgba([10, 60, 200], [90, 90, 30], [200, 120, 60], [250, 240, 230]);
  for (const kind of ['waveform', 'parade', 'vectorscope']) {
    for (let i = 0; i < 4; i++) {
      for (const p of scopePoints(kind, (i + 0.5) / 4, ...pixelAt(px, 4, 1, (i + 0.5) / 4, 0.5))) {
        assert.equal(matchMask(px, 4, 1, regionAround(kind, p.x, p.y)).mask[i], 1, `${kind} pixel ${i}`);
      }
    }
  }
});

// ---------- drawing helpers ----------
test('containRect letterboxes the picture the way object-fit: contain does', () => {
  assert.deepEqual(containRect(160, 90, 1280, 720), { x: 0, y: 0, w: 160, h: 90 });
  assert.deepEqual(containRect(160, 90, 400, 300), { x: 20, y: 0, w: 120, h: 90 });
  assert.deepEqual(containRect(100, 100, 200, 100), { x: 0, y: 25, w: 100, h: 50 });
});

test('trace pixels take the trace colour, empty bins stay clear and busier bins are brighter', () => {
  const out = new Uint8ClampedArray(12);
  tracePixels(new Uint32Array([0, 1, 50]), [10, 20, 30], out);
  assert.equal(out[3], 0);
  assert.deepEqual([...out.slice(4, 7)], [10, 20, 30]);
  assert.ok(out[7] > 0 && out[11] > out[7]);
});
