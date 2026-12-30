// Scopes view: the selected camera's picture with large waveform, RGB parade and
// vectorscope, linked both ways, and a second camera (or a held frame) as reference.
//
// Everything is worked out in this browser from the preview picture, before any LUT.
// Nothing here sends a command to a camera. While the view is closed it has no timer,
// no video elements and no canvases, so it costs nothing.
import {
  KINDS, levels, ireToY, yToIre, parade, scopePoints, pixelAt, regionAround, regionFrom, matchMask,
  containRect, skinLine, tracePixels, vectorTargets,
} from './scopes.js';
import { waveform, vectorscope } from './rcp.js';

const SAMPLE = { w: 384, h: 216 };           // the preview is measured at this size
const RATE_MS = 100;                         // ten times a second at most
const LEVELS = 256;                          // rows of a trace
const VEC = 256;                             // vectorscope grid
const LANE = 160;                            // columns per parade lane
const NAMES = { waveform: 'WAVEFORM (LUMA)', parade: 'RGB PARADE', vectorscope: 'VECTORSCOPE' };
const TRACE = { waveform: [150, 230, 170], parade: [255, 255, 255], vectorscope: [244, 243, 240] };
const LANES = [['R', 'rgb(242,114,106)'], ['G', 'rgb(95,212,154)'], ['B', 'rgb(116,169,247)']];
const CURRENT = [255, 70, 225];              // magenta: the camera being shaded
const REFERENCE = [40, 225, 110];            // green: the reference
const INK = (a) => `rgba(244,243,240,${a})`;
const FONT = '10px "Geist Mono", ui-monospace, monospace';

// app: what the panel shares with this view (see the call in app.js).
export function createScopeView(app) {
  const { $, icon, video } = app;
  const host = document.getElementById('scope-view');
  const btn = document.getElementById('scopes-btn');
  let kind = ['all', ...KINDS].includes(localStorage.getItem('scopesKind')) ? localStorage.getItem('scopesKind') : 'all';
  let refCam = localStorage.getItem('scopesRef') || '';
  let held = null;                           // { px, name, time, cache }: a frozen reference frame
  let ui = null;                             // elements; null while closed
  let timer = null, frame = 0;
  let link = null;                           // { u, v } on the picture, or { region, pinned } on a scope
  let main = null, ref = null;               // sources

  const current = () => app.cameras().find((c) => c.id === app.selected()) || app.cameras()[0];
  const refCamera = () => app.cameras().find((c) => c.id === refCam);
  const shown = () => (kind === 'all' ? KINDS : [kind]);

  // ---------- sources: a preview stream and its latest measured frame ----------
  const source = (el) => ({ el, device: undefined, stream: null, error: '', px: null, cache: {} });
  // Follow the camera's preview choice. A failed device is not retried until it changes.
  function follow(src, cam) {
    const device = cam ? app.deviceOf(cam) || '' : '';
    const stream = video.streams.get(device);
    if (device === src.device && (!stream || stream === src.stream)) return;
    src.device = device;
    src.error = '';
    src.px = null;
    src.el.srcObject = null; // never leave the last camera's picture under the new name
    if (!device) { src.stream = null; return; }
    const opening = app.openStream(device);
    src.stream = opening;
    opening.then((s) => {
      if (src.stream !== opening || !ui) return; // another camera was picked while this one opened
      src.el.srcObject = s;
      src.el.play().catch(() => {});
    }).catch((e) => { if (src.stream === opening) src.error = `Can't open: ${e.message}`; });
  }
  function release(src) {
    if (src) { src.stream = null; src.el.pause(); src.el.srcObject = null; }
  }
  function sample(src) {
    if (src.el.readyState < 2 || !src.el.videoWidth) { src.px = null; return; }
    ui.sampler.drawImage(src.el, 0, 0, SAMPLE.w, SAMPLE.h);
    src.px = ui.sampler.getImageData(0, 0, SAMPLE.w, SAMPLE.h).data;
    src.cache = {};
  }

  // A trace drawn once per frame and kept, so moving the pointer never recounts pixels.
  function trace(src, k, colour) {
    const id = `${k}|${colour}`;
    if (src.cache[id]) return src.cache[id];
    const { w, h } = SAMPLE;
    const size = { waveform: [w, LEVELS], parade: [LANE * 3, LEVELS], vectorscope: [VEC, VEC] }[k];
    const bins = k === 'waveform' ? waveform(src.px, w, h, ...size)
      : k === 'parade' ? parade(src.px, w, h, LANE, LEVELS) : vectorscope(src.px, w, h, VEC);
    const c = $('canvas', { width: size[0], height: size[1] });
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(...size);
    tracePixels(bins, colour || TRACE[k], img.data);
    ctx.putImageData(img, 0, 0);
    if (k === 'parade' && !colour) {
      ctx.globalCompositeOperation = 'source-atop';
      LANES.forEach(([, fill], i) => { ctx.fillStyle = fill; ctx.fillRect(i * LANE, 0, LANE, LEVELS); });
    }
    return (src.cache[id] = c);
  }

  // ---------- drawing ----------
  // Match the canvas to its size on the page; returns its context in CSS pixels.
  function surface(canvas) {
    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = FONT;
    ctx.lineWidth = 1;
    return { ctx, w, h };
  }
  // The part of the canvas the trace fills; the rest holds labels.
  function plot(k, w, h) {
    if (k !== 'vectorscope') return { x: 32, y: 10, w: Math.max(1, w - 40), h: Math.max(1, h - 20) };
    const n = Math.max(1, Math.min(w, h) - 16);
    return { x: (w - n) / 2, y: (h - n) / 2, w: n, h: n };
  }
  const line = (ctx, x0, y0, x1, y1) => { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };

  function levelGraticule(ctx, p, k) {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const ire of [0, 25, 50, 75, 100]) {
      const major = ire % 50 === 0;
      const y = Math.round(p.y + ireToY(ire) * p.h) + 0.5;
      ctx.strokeStyle = INK(major ? 0.38 : 0.13);
      line(ctx, p.x, y, p.x + p.w, y);
      ctx.fillStyle = INK(major ? 0.85 : 0.5);
      ctx.fillText(String(ire), p.x - 6, y);
    }
    if (k !== 'parade') return;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    LANES.forEach(([name, fill], i) => {
      const x = Math.round(p.x + (i / 3) * p.w) + 0.5;
      ctx.strokeStyle = INK(0.3);
      if (i) line(ctx, x, p.y, x, p.y + p.h);
      ctx.fillStyle = fill;
      ctx.fillText(name, x + 5, p.y + 4);
    });
  }

  function vectorGraticule(ctx, p) {
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2, r = p.w / 2;
    ctx.strokeStyle = INK(0.28);
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = INK(0.14);
    line(ctx, cx - r, cy, cx + r, cy);
    line(ctx, cx, cy - r, cx, cy + r);
    const skin = skinLine();
    const sx = p.x + skin.x * p.w, sy = p.y + skin.y * p.h;
    ctx.strokeStyle = 'rgba(255,162,109,.7)';
    line(ctx, cx, cy, sx, sy);
    ctx.fillStyle = 'rgba(255,162,109,.95)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('SKIN', sx - 6, sy);
    ctx.textAlign = 'left';
    const b = Math.max(7, p.w * 0.045);
    for (const t of vectorTargets(1)) {
      const x = p.x + t.x * p.w, y = p.y + t.y * p.h;
      ctx.strokeStyle = INK(0.6);
      ctx.strokeRect(x - b / 2, y - b / 2, b, b);
      ctx.fillStyle = INK(0.8);
      ctx.fillText(t.label, x + b / 2 + 3, y - b / 2);
    }
  }

  function drawScope(k, points, refSrc) {
    const { ctx, w, h } = surface(ui.scopes[k]);
    if (!w || !h) return;
    const p = plot(k, w, h);
    k === 'vectorscope' ? vectorGraticule(ctx, p) : levelGraticule(ctx, p, k);
    // Added light: where the reference and the camera agree, green + magenta turns white.
    ctx.globalCompositeOperation = 'lighter';
    if (refSrc) ctx.drawImage(trace(refSrc, k, REFERENCE), p.x, p.y, p.w, p.h);
    if (main.px) ctx.drawImage(trace(main, k, refSrc ? CURRENT : null), p.x, p.y, p.w, p.h);
    ctx.globalCompositeOperation = 'source-over';
    for (const pt of points[k] || []) {
      const x = p.x + pt.x * p.w, y = p.y + pt.y * p.h;
      for (const [width, style] of [[4, 'rgba(0,0,0,.75)'], [1.75, '#ffa26d']]) {
        ctx.lineWidth = width; ctx.strokeStyle = style;
        ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.stroke();
        line(ctx, x - 12, y, x - 4, y); line(ctx, x + 4, y, x + 12, y);
        line(ctx, x, y - 12, x, y - 4); line(ctx, x, y + 4, x, y + 12);
      }
    }
    if (link?.region?.kind === k) {
      const r = link.region;
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#ffa26d'; ctx.fillStyle = 'rgba(255,162,109,.12)';
      const box = [p.x + r.x0 * p.w, p.y + r.y0 * p.h, (r.x1 - r.x0) * p.w, (r.y1 - r.y0) * p.h];
      ctx.fillRect(...box); ctx.strokeRect(...box);
    }
  }

  const pictureRect = (w, h) => containRect(w, h, main.el.videoWidth || 16, main.el.videoHeight || 9);
  // The picture's overlay: crosshair while pointing at it, or the pixels a scope box holds.
  // Returns how many pixels matched.
  function drawOverlay() {
    const { ctx, w, h } = surface(ui.overlay);
    if (!link || !main.px) return 0;
    const p = pictureRect(w, h);
    if (link.region) {
      const { mask, count } = matchMask(main.px, SAMPLE.w, SAMPLE.h, link.region);
      const img = ui.maskCtx.createImageData(SAMPLE.w, SAMPLE.h);
      for (let i = 0; i < mask.length; i++) {
        // Matches glow, everything else goes dark.
        if (mask[i]) img.data.set([90, 235, 255, 205], i * 4);
        else img.data[i * 4 + 3] = 150;
      }
      ui.maskCtx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(ui.maskCtx.canvas, p.x, p.y, p.w, p.h);
      return count;
    }
    const x = p.x + link.u * p.w, y = p.y + link.v * p.h;
    for (const [width, style] of [[3, 'rgba(0,0,0,.6)'], [1.5, '#ffa26d']]) {
      ctx.lineWidth = width; ctx.strokeStyle = style;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.stroke();
      line(ctx, x - 14, y, x - 5, y); line(ctx, x + 5, y, x + 14, y);
      line(ctx, x, y - 14, x, y - 5); line(ctx, x, y + 5, x, y + 14);
    }
    return 0;
  }

  const ire = (v) => String(Math.round(v)).padStart(3, '\u2007');
  function describe(count, rgb) {
    if (rgb) {
      const l = levels(...rgb);
      return `Y ${ire(l.y)}   R ${ire(l.r)}   G ${ire(l.g)}   B ${ire(l.b)}   IRE`;
    }
    const r = link?.region;
    if (!r) return 'Point at the picture or a scope to link them. Drag on a scope to pick a range.';
    const share = `${((count / (SAMPLE.w * SAMPLE.h)) * 100).toFixed(1)}% of the picture`;
    if (r.kind === 'vectorscope') return `Colour range: ${share}`;
    const lo = Math.max(0, Math.round(yToIre(r.y1))), hi = Math.min(100, Math.round(yToIre(r.y0)));
    return `${r.kind === 'parade' ? LANES[r.ch][0] : 'Luma'} ${lo}–${hi} IRE: ${share}`;
  }

  function paint() {
    if (!ui) return;
    const refSrc = held || (refCam && refCam !== current()?.id && ref?.px ? ref : null);
    const rgb = link && !link.region && main.px ? pixelAt(main.px, SAMPLE.w, SAMPLE.h, link.u, link.v) : null;
    // Use the measured column's centre so the marker sits on the trace, not between columns.
    const u = rgb ? (Math.min(SAMPLE.w - 1, Math.floor(link.u * SAMPLE.w)) + 0.5) / SAMPLE.w : 0;
    const points = rgb ? Object.fromEntries(KINDS.map((k) => [k, scopePoints(k, u, ...rgb)])) : {};
    for (const k of shown()) drawScope(k, points, refSrc);
    ui.readout.textContent = describe(drawOverlay(), rgb);
  }
  // Pointer moves repaint at most once per screen frame.
  function repaint() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(); });
  }

  // Measure, then wait. On a slow computer the wait grows, so the scopes update less often
  // instead of holding up the camera controls.
  function run() {
    const t0 = performance.now();
    tick();
    timer = setTimeout(run, Math.max(RATE_MS, (performance.now() - t0) * 3));
  }

  function tick() {
    if (!ui || document.hidden) return;
    const box = host.getBoundingClientRect();
    // Fill the window below the toolbar, however many rows the toolbar takes.
    const height = `${window.innerHeight - host.parentElement.offsetTop - 24}px`;
    if (host.style.getPropertyValue('--room') !== height) host.style.setProperty('--room', height);
    if (box.bottom <= 0 || box.top >= window.innerHeight) return; // scrolled away
    const cam = current();
    const on = video.enabled;
    follow(main, on ? cam : null);
    follow(ref, on && !held && refCam !== cam?.id ? refCamera() : null);
    try {
      sample(main);
      if (ref.device) sample(ref);
      else ref.px = null;
    } catch (e) {
      main.error = `Scopes unavailable: ${e.message}`;
    }
    ui.enable.hidden = on;
    ui.hint.textContent = !on ? 'Turn on video to measure the camera previews'
      : main.px ? '' : main.error || (main.device ? 'Waiting for picture…' : 'No picture: pick a preview source on the strip');
    ui.hold.disabled = !held && !(refCam && refCam !== cam?.id ? ref.px : main.px);
    ui.refNote.textContent = held ? '' : ref.device && !ref.px ? ref.error || 'No picture from the reference'
      : refCam && refCam === cam?.id ? 'This camera is the reference' : '';
    paint();
  }

  // ---------- pointer linking ----------
  const at = (e, r, box) => ({
    x: Math.min(1, Math.max(0, (e.clientX - box.left - r.x) / r.w)),
    y: Math.min(1, Math.max(0, (e.clientY - box.top - r.y) / r.h)),
  });
  function linkPicture(el) {
    el.addEventListener('pointermove', (e) => {
      const box = el.getBoundingClientRect(), r = pictureRect(box.width, box.height);
      const { x, y } = at(e, r, box);
      link = { u: x, v: y };
      repaint();
    });
    el.addEventListener('pointerleave', () => { link = null; repaint(); });
  }
  function linkScope(el, k) {
    let start = null, moved = false;
    const point = (e) => { const box = el.getBoundingClientRect(); return at(e, plot(k, box.width, box.height), box); };
    el.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      el.setPointerCapture(e.pointerId);
      start = { ...point(e), px: e.clientX, py: e.clientY };
      moved = false;
    });
    el.addEventListener('pointermove', (e) => {
      const p = point(e);
      if (start && (moved || Math.hypot(e.clientX - start.px, e.clientY - start.py) > 3)) {
        moved = true;
        link = { region: regionFrom(k, start, p), pinned: true };
      } else if (!link?.pinned) link = { region: regionAround(k, p.x, p.y) };
      repaint();
    });
    // A dragged range stays until the next click, so the operator can look at the picture.
    el.addEventListener('pointerup', (e) => {
      if (start && !moved) { const p = point(e); link = { region: regionAround(k, p.x, p.y) }; repaint(); }
      start = null;
    });
    el.addEventListener('pointercancel', () => { start = null; });
    el.addEventListener('pointerleave', () => { if (!start && !link?.pinned) { link = null; repaint(); } });
  }

  // ---------- controls ----------
  function setKind(next) {
    kind = next;
    localStorage.setItem('scopesKind', kind);
    link = null;
    refresh();
    tick();
  }
  function setReference(id) {
    refCam = id;
    held = null;
    localStorage.setItem('scopesRef', id);
    refresh();
    tick();
  }
  // Freeze the reference camera's frame, or this camera's when no reference is picked.
  function toggleHold() {
    if (held) held = null;
    else {
      const cam = current();
      const other = refCam !== cam?.id ? refCamera() : null;
      const px = other ? ref.px : main.px;
      if (px) held = { px, name: (other || cam).name, time: new Date().toLocaleTimeString([], { hour12: false }), cache: {} };
    }
    refresh();
    tick();
  }

  const swatch = (cls, text) => $('span', { class: 'sv-key' }, $('i', { class: cls }), text);
  // Redraw a control group only when what it shows changed, so an open menu is not closed.
  function fill(el, state, build) {
    const sig = JSON.stringify(state);
    if (el._sig === sig) return;
    el._sig = sig;
    el.replaceChildren(...build());
  }
  // Called whenever cameras, tally or the selection change.
  function refresh() {
    if (!ui) return;
    const list = app.cameras();
    const cam = current();
    fill(ui.cams, list.map((c) => [c.id, c.name, app.tally(c), c.id === cam?.id]), () => list.map((c) => $('button', {
      type: 'button', class: `key sv-cam ${app.tally(c)}${c.id === cam?.id ? ' on' : ''}`, 'data-cam': c.id, 'aria-pressed': String(c.id === cam?.id),
      onclick: () => app.select(c.id),
    }, c.name)));
    fill(ui.kinds, kind, () => [['all', 'ALL'], ['waveform', 'WAVEFORM'], ['parade', 'PARADE'], ['vectorscope', 'VECTOR']]
      .map(([id, label]) => $('button', { type: 'button', class: `key ${kind === id ? 'on' : ''}`, 'data-kind': id, 'aria-pressed': String(kind === id), onclick: () => setKind(id) }, label)));
    if (refCam && list.length && !refCamera()) refCam = '';
    fill(ui.refSel, [refCam, list.map((c) => [c.id, c.name])], () => [$('option', { value: '' }, 'None'),
      ...list.map((c) => $('option', { value: c.id, selected: c.id === refCam }, c.name))]);
    ui.hold.textContent = held ? 'RELEASE FRAME' : 'HOLD FRAME';
    ui.hold.classList.toggle('on', !!held);
    const name = held ? `${held.name}, held ${held.time}` : refCam !== cam?.id ? refCamera()?.name : null;
    fill(ui.legend, [cam?.name, name], () => (name ? [swatch('cur', cam?.name || ''), swatch('ref', name)] : []));
    // The one case where a preview is not the plain camera signal.
    const baked = !!cam?.state?.['/monitoring/FrontUSBC/displayLUT']?.enabled;
    ui.badge.classList.toggle('warn', baked);
    ui.badge.textContent = baked ? 'PREVIEW · CAMERA USB LUT IS ON' : 'PREVIEW · BEFORE LUT';
    ui.badge.title = baked
      ? 'This camera is adding its display LUT to its USB output, so the scopes include it. Turn the USB LUT off on the strip to shade the camera signal.'
      : 'Measured from the preview picture, before any LUT in Open CCU. Good for matching cameras; not a calibrated measurement of the SDI signal.';
    ui.body.dataset.kind = kind;
    for (const k of KINDS) ui.cells[k].hidden = !shown().includes(k);
  }

  function build() {
    const el = $('video', { muted: true, autoplay: true, playsinline: true });
    el.muted = true;
    const refEl = $('video', { muted: true, autoplay: true, playsinline: true });
    refEl.muted = true;
    main = source(el);
    ref = source(refEl);
    const small = () => $('canvas', { width: SAMPLE.w, height: SAMPLE.h }).getContext('2d', { willReadFrequently: true });
    ui = {
      sampler: small(), maskCtx: small(), scopes: {}, cells: {},
      cams: $('div', { class: 'sv-cams', role: 'group', 'aria-label': 'Camera on the scopes' }),
      kinds: $('div', { class: 'sv-kinds', role: 'group', 'aria-label': 'Scope type' }),
      refSel: $('select', { id: 'scope-ref', title: 'Overlay this camera on the scopes, to match to it', onchange: (e) => setReference(e.target.value) }),
      hold: $('button', { type: 'button', class: 'key sv-hold', title: 'Freeze a frame as the reference: the reference camera\'s, or this camera\'s when none is picked', onclick: toggleHold }),
      legend: $('div', { class: 'sv-legend' }),
      refNote: $('span', { class: 'dim' }),
      badge: $('span', { class: 'sv-badge' }),
      overlay: $('canvas', { class: 'sv-overlay' }),
      hint: $('div', { class: 'hint' }),
      enable: $('button', { type: 'button', class: 'primary sv-enable', hidden: true, onclick: app.enableVideo }, 'Enable video'),
      readout: $('div', { class: 'sv-readout' }),
    };
    for (const k of KINDS) {
      ui.scopes[k] = $('canvas', { class: 'sv-scope', 'data-scope': k });
      ui.cells[k] = $('div', { class: `sv-cell ${k}` }, $('div', { class: 'lbl' }, NAMES[k]), $('div', { class: 'sv-well' }, ui.scopes[k]));
      linkScope(ui.scopes[k], k);
    }
    const picture = $('div', { class: 'sv-well sv-picture' }, el, ui.overlay, ui.hint, ui.enable);
    linkPicture(ui.overlay);
    ui.body = $('div', { class: 'sv-body' },
      $('div', { class: 'sv-cell picture' }, $('div', { class: 'lbl' }, 'PICTURE'), picture),
      ...KINDS.map((k) => ui.cells[k]));
    host.replaceChildren(
      $('div', { class: 'sv-bar' }, $('span', { class: 'lbl' }, 'SCOPES'), ui.cams, ui.badge,
        $('button', { type: 'button', class: 'x', title: 'Close scopes view', onclick: () => setOpen(false) }, icon('x'))),
      $('div', { class: 'sv-bar' }, ui.kinds,
        $('label', { class: 'tool-field' }, 'Reference', ui.refSel), ui.hold, ui.legend, ui.refNote),
      ui.body, ui.readout);
  }

  function setOpen(on) {
    localStorage.setItem('scopesView', on ? '1' : '');
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    document.body.classList.toggle('scopes-mode', on);
    host.hidden = !on;
    clearTimeout(timer);
    timer = null;
    if (!on) {
      cancelAnimationFrame(frame);
      frame = 0;
      release(main); release(ref);
      main = ref = ui = link = held = null;
      host.replaceChildren();
      return;
    }
    build();
    refresh();
    run();
  }

  btn.addEventListener('click', () => setOpen(host.hidden));
  if (localStorage.getItem('scopesView')) setOpen(true);
  return { refresh };
}
