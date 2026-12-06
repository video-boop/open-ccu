// CCU panel: one strip per camera. Every control maps to one camera API path
// and one field of its JSON body, so adding a control is one line in SECTIONS.
const cams = new Map();        // id -> camera JSON from the server
const ganged = new Set(JSON.parse(localStorage.getItem('ganged') || '[]'));
const busy = new Set();        // "id|path|key" being dragged; ignore echoes

const rgb = (path, min, max, def, extra = []) => [
  ...extra,
  { label: 'R', path, key: 'red', min, max, def, cls: 'r' },
  { label: 'G', path, key: 'green', min, max, def, cls: 'g' },
  { label: 'B', path, key: 'blue', min, max, def, cls: 'b' },
];

const SECTIONS = [
  { title: 'Exposure', controls: [
    { label: 'ISO', path: '/video/iso', key: 'iso', select: (c) => c.capabilities['/video/supportedISOs']?.supportedISOs },
    { label: 'Shutter', path: '/video/shutter', key: 'shutterAngle',
      select: (c) => c.capabilities['/video/supportedShutters']?.shutterAngles, fmt: (v) => `${v / 100}°` },
    { label: 'Iris', path: '/lens/iris', key: 'normalised', min: 0, max: 1, step: 0.001, needsState: true },
    { label: 'Focus', path: '/lens/focus', key: 'normalised', min: 0, max: 1, step: 0.001, needsState: true },
    { label: 'Zoom', path: '/lens/zoom', key: 'normalised', min: 0, max: 1, step: 0.001, needsState: true },
  ] },
  { title: 'White balance', controls: [
    { label: 'Kelvin', path: '/video/whiteBalance', key: 'whiteBalance', min: 2500, max: 10000, step: 50, def: 5600, int: true },
    { label: 'Tint', path: '/video/whiteBalanceTint', key: 'whiteBalanceTint', min: -50, max: 50, step: 1, def: 0, int: true },
  ] },
  { title: 'Black (lift)', controls: rgb('/colorCorrection/lift', -2, 2, 0,
    [{ label: 'Master', path: '/colorCorrection/lift', key: 'luma', min: -2, max: 2, def: 0 }]) },
  { title: 'Gamma', controls: rgb('/colorCorrection/gamma', -4, 4, 0,
    [{ label: 'Master', path: '/colorCorrection/gamma', key: 'luma', min: -4, max: 4, def: 0 }]) },
  { title: 'White (gain)', controls: rgb('/colorCorrection/gain', 0, 16, 1,
    [{ label: 'Master', path: '/colorCorrection/gain', key: 'luma', min: 0, max: 16, def: 1 }]) },
  { title: 'Offset', controls: rgb('/colorCorrection/offset', -8, 8, 0,
    [{ label: 'Master', path: '/colorCorrection/offset', key: 'luma', min: -8, max: 8, def: 0 }]) },
  { title: 'Tone', controls: [
    { label: 'Contrast', path: '/colorCorrection/contrast', key: 'adjust', min: 0, max: 2, def: 1 },
    { label: 'Pivot', path: '/colorCorrection/contrast', key: 'pivot', min: 0, max: 1, def: 0.5 },
    { label: 'Sat', path: '/colorCorrection/color', key: 'saturation', min: 0, max: 2, def: 1 },
    { label: 'Hue', path: '/colorCorrection/color', key: 'hue', min: -1, max: 1, def: 0 },
    { label: 'Luma mix', path: '/colorCorrection/lumaContribution', key: 'lumaContribution', min: 0, max: 1, def: 1 },
  ] },
];
const ALL = SECTIONS.flatMap((s) => s.controls);
const SHADING_PATHS = [...new Set(ALL.filter((c) => c.path.startsWith('/colorCorrection')).map((c) => c.path))];

// ---------- talking to the server ----------
async function api(method, url, body) {
  const res = await fetch(url, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.status === 204 ? null : res.json();
}

// Send to this camera, or to every ganged camera if this one is ganged.
function command(id, method, path, body) {
  const ids = ganged.has(id) ? [...ganged].filter((g) => cams.has(g)) : [id];
  const call = ids.length > 1
    ? api(method, `/api/group/control${path}`, { ids, body })
    : api(method, `/api/cameras/${id}/control${path}`, body);
  return call.catch((e) => console.warn(path, e.message));
}

// At most one request in flight per control while dragging; always send the last value.
const pending = new Map();
function throttled(id, path, key, value) {
  const k = `${id}|${path}|${key}`;
  const p = pending.get(k);
  if (p) { p.next = value; return; }
  const entry = { next: undefined };
  pending.set(k, entry);
  command(id, 'PUT', path, { [key]: value }).finally(() => {
    pending.delete(k);
    if (entry.next !== undefined) throttled(id, path, key, entry.next);
  });
}

// ---------- video previews ----------
// Cameras plugged in over USB-C show up as webcams (PYXIS, Pocket 6K/6K Pro,
// ATEM webcam out). Each strip picks one; streams are shared and cached so
// redrawing a strip does not reopen the device.
const video = {
  enabled: false,
  devices: [],                                   // videoinput devices
  choice: JSON.parse(localStorage.getItem('previewChoice') || '{}'), // camId|'multiview' -> deviceId
  streams: new Map(),                            // deviceId -> Promise<MediaStream>
};

async function enableVideo() {
  try {
    // Ask once so device names become visible, then release that stream.
    const s = await navigator.mediaDevices.getUserMedia({ video: true });
    s.getTracks().forEach((t) => t.stop());
    video.enabled = true;
    localStorage.setItem('videoEnabled', '1');
    await refreshDevices();
  } catch (err) {
    alert(`Video not available: ${err.message}`);
  }
}

async function refreshDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  video.devices = all.filter((d) => d.kind === 'videoinput' && d.deviceId);
  // Drop streams for unplugged devices.
  for (const id of video.streams.keys()) if (!video.devices.some((d) => d.deviceId === id)) video.streams.delete(id);
  document.getElementById('video-btn').classList.toggle('on', video.enabled);
  document.getElementById('video-btn').textContent = video.enabled ? 'Video on' : 'Enable video';
  renderMultiviewPicker();
  renderAll();
}

function getStream(deviceId) {
  if (!video.streams.has(deviceId)) {
    const p = navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    p.catch(() => video.streams.delete(deviceId));
    video.streams.set(deviceId, p);
  }
  return video.streams.get(deviceId);
}

// Release devices no strip or the multiview is using.
function releaseUnused() {
  const used = new Set([video.choice.multiview, ...[...cams.values()].map(effectiveDevice)].filter(Boolean));
  for (const [id, p] of video.streams) {
    if (!used.has(id)) { p.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {}); video.streams.delete(id); }
  }
}

// '' means the user turned this strip's preview off; undefined means "auto-match".
function effectiveDevice(cam) {
  return cam.id in video.choice ? video.choice[cam.id] : defaultDevice(cam);
}

function setChoice(key, deviceId) {
  video.choice[key] = deviceId;
  localStorage.setItem('previewChoice', JSON.stringify(video.choice));
  releaseUnused();
}

// Default: a webcam whose name contains the camera's product or panel name.
function defaultDevice(cam) {
  const names = [cam.capabilities['/system/product']?.productName, cam.name].filter(Boolean).map((s) => s.toLowerCase());
  return video.devices.find((d) => names.some((n) => d.label.toLowerCase().includes(n)))?.deviceId;
}

function attach(el, deviceId, onError) {
  if (!deviceId) { el.srcObject = null; return; }
  getStream(deviceId).then((s) => { el.srcObject = s; }).catch((e) => onError?.(e));
}

function deviceOptions(selected) {
  return [$('option', { value: '' }, 'No preview'),
    ...video.devices.map((d) => $('option', { value: d.deviceId, selected: d.deviceId === selected }, d.label || 'Camera'))];
}

function previewEl(cam) {
  if (!video.enabled) return null;
  const chosen = effectiveDevice(cam);
  const el = $('video', { muted: true, autoplay: true, playsinline: true });
  el.muted = true;
  const hint = $('div', { class: 'hint' }, chosen ? '' : 'No preview');
  const sel = $('select', { title: 'Preview source', onchange: (e) => {
    setChoice(cam.id, e.target.value);
    hint.textContent = e.target.value ? '' : 'No preview';
    attach(el, e.target.value, (err) => { hint.textContent = `Can't open: ${err.message}`; });
  } }, ...deviceOptions(chosen));
  attach(el, chosen, (err) => { hint.textContent = `Can't open: ${err.message}`; });
  return $('div', { class: 'preview' }, el, hint, sel);
}

function renderMultiviewPicker() {
  const sel = document.getElementById('mv-src');
  const chosen = video.choice.multiview;
  sel.replaceChildren($('option', { value: '' }, 'Off'),
    ...video.devices.map((d) => $('option', { value: d.deviceId, selected: d.deviceId === chosen }, d.label || 'Camera')));
  showMultiview(chosen);
}

function showMultiview(deviceId) {
  const box = document.getElementById('multiview');
  box.hidden = !deviceId || !video.enabled;
  attach(box.querySelector('video'), video.enabled ? deviceId : null, (e) => alert(`Can't open multiview: ${e.message}`));
}

document.getElementById('video-btn').addEventListener('click', enableVideo);
document.getElementById('mv-src').addEventListener('change', (e) => {
  setChoice('multiview', e.target.value);
  showMultiview(e.target.value);
});
navigator.mediaDevices?.addEventListener('devicechange', () => video.enabled && refreshDevices());
if (localStorage.getItem('videoEnabled')) {
  // Permission was granted before: device names are readable without asking again.
  navigator.mediaDevices.enumerateDevices().then((all) => {
    if (all.some((d) => d.kind === 'videoinput' && d.label)) { video.enabled = true; refreshDevices(); }
  });
}

// ---------- rendering ----------
const $ = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.filter((k) => k != null));
  return el;
};
const valueOf = (cam, c) => cam.state[c.path]?.[c.key];
const show = (c, v) => (v == null ? '—' : c.fmt ? c.fmt(v) : c.int || c.select ? String(v) : Number(v).toFixed(2));

function controlEl(cam, c) {
  const v = valueOf(cam, c);
  const attrs = { 'data-path': c.path, 'data-key': c.key, class: `ctl ${c.cls || ''}` };
  if (c.select) {
    const opts = c.select(cam) || (v != null ? [v] : []);
    const sel = $('select', { onchange: (e) => command(cam.id, 'PUT', c.path, { [c.key]: Number(e.target.value) }) },
      ...opts.map((o) => $('option', { value: o, selected: o === v }, show(c, o))));
    return $('div', attrs, $('span', {}, c.label), sel);
  }
  const out = $('output', {}, show(c, v));
  const k = `${cam.id}|${c.path}|${c.key}`;
  const input = $('input', {
    type: 'range', min: c.min, max: c.max, step: c.step ?? 0.01, value: v ?? c.def ?? c.min,
    onpointerdown: () => busy.add(k),
    onpointerup: () => busy.delete(k),
    oninput: (e) => {
      const n = c.int ? Math.round(+e.target.value) : +e.target.value;
      out.textContent = show(c, n);
      throttled(cam.id, c.path, c.key, n);
    },
    ondblclick: () => c.def != null && throttled(cam.id, c.path, c.key, c.def),
    title: c.def != null ? 'Double-click to reset' : undefined,
  });
  return $('div', attrs, $('span', {}, c.label), input, out);
}

// ---------- ATEM ----------
let atem = { connected: false, inputs: [], program: [], preview: [], tally: {} };

// Tally from the ATEM when the camera is mapped to an input, else what the camera reports.
const tallyOf = (cam) => (cam.atemInput && atem.connected ? atem.tally[cam.id] : cam.state['/camera/tallyStatus']?.status) || 'None';

function atemRow(cam) {
  if (!atem.host) return null;
  const input = cam.atemInput;
  return $('div', { class: 'row atem-row' },
    $('select', { title: 'ATEM input for this camera', onchange: (e) => api('PATCH', `/api/cameras/${cam.id}`, { atemInput: Number(e.target.value) || null }) },
      $('option', { value: '' }, 'ATEM input…'),
      ...atem.inputs.map((i) => $('option', { value: i.id, selected: i.id === input }, `${i.id}: ${i.name}`))),
    $('button', { class: `pvw ${atem.preview.includes(input) ? 'live' : ''}`, disabled: !input || !atem.connected,
      title: 'Put on preview', onclick: () => api('POST', '/api/atem/preview', { input }).catch((e) => alert(e.message)) }, 'PVW'),
    $('button', { class: `pgm ${atem.program.includes(input) ? 'live' : ''}`, disabled: !input || !atem.connected,
      title: 'Cut straight to program', onclick: () => api('POST', '/api/atem/program', { input }).catch((e) => alert(e.message)) }, 'PGM'));
}

function paintTally() {
  for (const cam of cams.values()) {
    const strip = document.querySelector(`.strip[data-id="${cam.id}"]`);
    if (!strip) continue;
    const t = tallyOf(cam);
    strip.classList.remove('Program', 'Preview');
    if (t !== 'None') strip.classList.add(t);
    strip.querySelector('.tally').className = `tally ${t}`;
    strip.querySelector('button.pvw')?.classList.toggle('live', atem.preview.includes(cam.atemInput));
    strip.querySelector('button.pgm')?.classList.toggle('live', atem.program.includes(cam.atemInput));
  }
}

function paintAtemHeader() {
  const dot = document.getElementById('atem-dot');
  dot.classList.toggle('on', atem.connected);
  dot.title = atem.connected ? 'ATEM connected' : 'ATEM not connected';
  document.getElementById('atem-info').textContent = atem.host
    ? (atem.connected ? `${atem.model || 'ATEM'} · PGM ${atem.program.join('+') || '–'} · PVW ${atem.preview.join('+') || '–'}` : 'Connecting…')
    : '';
  for (const b of ['atem-cut', 'atem-auto']) document.getElementById(b).disabled = !atem.connected;
  const form = document.getElementById('atem');
  if (document.activeElement !== form.host) form.host.value = atem.host || '';
}

document.getElementById('atem').addEventListener('submit', (e) => {
  e.preventDefault();
  api('PUT', '/api/atem', { host: e.target.host.value.trim() }).catch((err) => alert(err.message));
});
document.getElementById('atem-cut').addEventListener('click', () => api('POST', '/api/atem/cut').catch((e) => alert(e.message)));
document.getElementById('atem-auto').addEventListener('click', () => api('POST', '/api/atem/auto').catch((e) => alert(e.message)));

function stripEl(cam) {
  const rec = !!cam.state['/transports/0/record']?.recording;
  const bars = !!cam.state['/camera/colorBars']?.enabled;
  const tally = tallyOf(cam);
  const product = cam.capabilities['/system/product']?.productName;
  return $('section', { class: `strip ${tally !== 'None' ? tally : ''}`, 'data-id': cam.id },
    $('div', { class: `tally ${tally}` }),
    $('div', { class: 'head' },
      $('span', { class: `dot ${cam.connected ? 'on' : ''}`, title: cam.connected ? 'Connected' : 'Not connected' }),
      $('span', { class: 'name', title: cam.host }, cam.name),
      $('label', { class: 'gang', title: 'Ganged cameras move together' },
        $('input', { type: 'checkbox', checked: ganged.has(cam.id), onchange: (e) => {
          e.target.checked ? ganged.add(cam.id) : ganged.delete(cam.id);
          localStorage.setItem('ganged', JSON.stringify([...ganged]));
        } }), 'Gang'),
      $('button', { class: 'x', title: 'Remove camera', onclick: () => confirm(`Remove ${cam.name}?`) && api('DELETE', `/api/cameras/${cam.id}`) }, '×')),
    $('div', { class: 'sub' }, [product, cam.host, cam.note].filter(Boolean).join(' · ')),
    previewEl(cam),
    atemRow(cam),
    $('div', { class: 'row' },
      $('button', { class: `rec ${rec ? 'on' : ''}`, onclick: () => command(cam.id, 'PUT', '/transports/0/record', { recording: !cam.state['/transports/0/record']?.recording }) }, rec ? '■ Stop' : '● Rec'),
      $('button', { class: `bars ${bars ? 'on' : ''}`, onclick: () => command(cam.id, 'PUT', '/camera/colorBars', { enabled: !cam.state['/camera/colorBars']?.enabled }) }, 'Bars'),
      $('button', { onclick: () => command(cam.id, 'PUT', '/video/whiteBalance/doAuto') }, 'AWB')),
    ...SECTIONS.map((s) => {
      const controls = s.controls.filter((c) => !c.needsState || valueOf(cam, c) != null);
      return $('fieldset', {}, $('legend', {}, s.title),
        ...(controls.length ? controls.map((c) => controlEl(cam, c)) : [$('div', { class: 'na' }, 'Not available on this camera/lens')]));
    }),
    $('div', { class: 'row' },
      $('button', { onclick: () => resetShading(cam.id) }, 'Reset shading')));
}

function renderAll() {
  const main = document.getElementById('strips');
  main.replaceChildren(...(cams.size ? [...cams.values()].map(stripEl) : [$('p', { class: 'empty' }, 'No cameras yet. Add one above.')]));
  const src = document.getElementById('copy-src');
  src.replaceChildren(...[...cams.values()].map((c) => $('option', { value: c.id }, c.name)));
}

function rerenderStrip(id) {
  const old = document.querySelector(`.strip[data-id="${id}"]`);
  if (old && cams.has(id)) old.replaceWith(stripEl(cams.get(id)));
}

// Update values in place so sliders being dragged elsewhere are not disturbed.
function updateValues(id, delta) {
  const strip = document.querySelector(`.strip[data-id="${id}"]`);
  const cam = cams.get(id);
  if (!strip) return;
  // Record/tally/bars changed, or a lens control appeared -> redraw the strip
  // (unless the user is dragging one of its sliders).
  const STATUS = ['/transports/0/record', '/camera/colorBars', '/camera/tallyStatus'];
  const LENS = ['/lens/iris', '/lens/focus', '/lens/zoom'];
  const redraw = Object.keys(delta).some((p) =>
    STATUS.includes(p) || (LENS.includes(p) && !strip.querySelector(`[data-path="${p}"]`)));
  if (redraw && ![...busy].some((k) => k.startsWith(id + '|'))) return rerenderStrip(id);
  for (const path of Object.keys(delta)) {
    for (const el of strip.querySelectorAll(`[data-path="${path}"]`)) {
      const c = ALL.find((x) => x.path === path && x.key === el.dataset.key);
      if (!c || busy.has(`${id}|${path}|${c.key}`)) continue;
      const v = valueOf(cam, c);
      if (v == null) continue;
      const input = el.querySelector('input, select');
      input.value = v;
      const out = el.querySelector('output');
      if (out) out.textContent = show(c, v);
    }
  }
}

// ---------- shading helpers ----------
function resetShading(id) {
  for (const path of SHADING_PATHS) {
    const body = {};
    for (const c of ALL.filter((x) => x.path === path)) body[c.key] = c.def;
    command(id, 'PUT', path, body);
  }
}

document.getElementById('copy-btn').addEventListener('click', async () => {
  const src = cams.get(document.getElementById('copy-src').value);
  const targets = [...ganged].filter((g) => g !== src?.id && cams.has(g));
  if (!src || !targets.length) return alert('Pick a source camera and gang at least one other camera.');
  for (const path of SHADING_PATHS) {
    if (src.state[path]) await api('PUT', `/api/group/control${path}`, { ids: targets, body: src.state[path] });
  }
});

document.getElementById('add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try { await api('POST', '/api/cameras', Object.fromEntries(f)); e.target.reset(); }
  catch (err) { alert(err.message); }
});

// ---------- live updates ----------
const events = new EventSource('/api/events');
events.addEventListener('list', (e) => {
  cams.clear();
  for (const c of JSON.parse(e.data)) cams.set(c.id, c);
  renderAll();
});
events.addEventListener('atem', (e) => {
  const next = JSON.parse(e.data);
  const redraw = next.host !== atem.host || next.connected !== atem.connected
    || JSON.stringify(next.inputs) !== JSON.stringify(atem.inputs);
  atem = next;
  paintAtemHeader();
  redraw ? renderAll() : paintTally();
});
events.addEventListener('change', (e) => {
  const { id, state, capabilities, connected, error } = JSON.parse(e.data);
  const cam = cams.get(id);
  if (!cam) return;
  if (error !== undefined) {
    cam.note = error;
    const sub = document.querySelector(`.strip[data-id="${id}"] .sub`);
    if (sub) sub.textContent = [cam.capabilities['/system/product']?.productName, cam.host, error].filter(Boolean).join(' · ');
  }
  if (connected !== undefined) { cam.connected = connected; rerenderStrip(id); }
  if (capabilities) { cam.capabilities = capabilities; rerenderStrip(id); }
  if (state) { Object.assign(cam.state, state); updateValues(id, state); }
});
