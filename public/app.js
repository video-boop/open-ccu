import { parseCube, attachLut } from './lut.js';
import { statusReadouts, settingId, syncTargets, commandTargets, orderIds, moveId, waveform, vectorscope, vectorTargets } from './rcp.js';
import { tracePixels } from './scopes.js';
import { createScopeView } from './scopeview.js';
// Open CCU panel. Each camera is drawn as a remote control panel (RCP) strip.
// Every control maps to one camera API path and one field of its JSON body.
const cams = new Map();        // id -> camera JSON from the server
const ganged = new Set(JSON.parse(localStorage.getItem('ganged') || '[]'));
const busy = new Set();        // "id|path|key" being dragged; ignore echoes
const paintTab = new Map();    // camId -> open paint page
const locks = new Set(JSON.parse(localStorage.getItem('settingLocks') || '[]')); // "camId|path|key" that follow to linked cameras
let stripOrder = JSON.parse(localStorage.getItem('stripOrder') || '[]');         // camIds, left to right
const scopesOn = new Set(JSON.parse(localStorage.getItem('scopes') || '[]'));    // camIds showing scopes

// Paint pages: four knobs each. Ranges are the practical paint range
// (the camera accepts more; values outside still show in the readout).
const CH = [['red', 'R', 'r'], ['green', 'G', 'g'], ['blue', 'B', 'b'], ['luma', 'M', 'm']];
const rgbm = (path, min, max, def) => CH.map(([key, label, cls]) => ({ path, key, label, cls, min, max, def }));
const PAINT = [
  { id: 'black', title: 'BLACK', controls: rgbm('/colorCorrection/lift', -1, 1, 0) },
  { id: 'gamma', title: 'GAMMA', controls: rgbm('/colorCorrection/gamma', -1, 1, 0) },
  { id: 'white', title: 'WHITE', controls: rgbm('/colorCorrection/gain', 0, 2, 1) },
  { id: 'offset', title: 'OFFSET', controls: rgbm('/colorCorrection/offset', -1, 1, 0) },
  { id: 'tone', title: 'TONE', controls: [
    { path: '/colorCorrection/contrast', key: 'adjust', label: 'CONT', min: 0, max: 2, def: 1 },
    { path: '/colorCorrection/contrast', key: 'pivot', label: 'PIVOT', min: 0, max: 1, def: 0.5 },
    { path: '/colorCorrection/color', key: 'saturation', label: 'SAT', min: 0, max: 2, def: 1 },
    { path: '/colorCorrection/color', key: 'hue', label: 'HUE', min: -1, max: 1, def: 0 },
  ] },
];

const C = {
  iso: { path: '/video/iso', key: 'iso', label: 'ISO', list: (c) => c.capabilities['/video/supportedISOs']?.supportedISOs },
  shutter: { path: '/video/shutter', key: 'shutterAngle', label: 'SHUTTER',
    list: (c) => c.capabilities['/video/supportedShutters']?.shutterAngles, fmt: (v) => `${+(v / 100).toFixed(2)}°` },
  kelvin: { path: '/video/whiteBalance', key: 'whiteBalance', label: 'WB', min: 2500, max: 10000, step: 100, def: 5600, fmt: (v) => `${v}K` },
  tint: { path: '/video/whiteBalanceTint', key: 'whiteBalanceTint', label: 'TINT', min: -50, max: 50, step: 1, def: 0, fmt: (v) => (v > 0 ? `+${v}` : `${v}`) },
  iris: { path: '/lens/iris', key: 'normalised', label: 'IRIS', min: 0, max: 1, fmt: (v) => `${Math.round(v * 100)}%` },
  focus: { path: '/lens/focus', key: 'normalised', label: 'FOCUS', min: 0, max: 1 },
  zoom: { path: '/lens/zoom', key: 'normalised', label: 'ZOOM', min: 0, max: 1 },
  masterBlack: { path: '/colorCorrection/lift', key: 'luma', label: 'M.BLACK', min: -1, max: 1, def: 0, cls: 'm' },
  masterWhite: { path: '/colorCorrection/gain', key: 'luma', label: 'M.GAIN', min: 0, max: 2, def: 1, fmt: (v) => `×${v.toFixed(2)}` },
};

// What "Paint reset" sends.
const PAINT_RESET = {
  '/colorCorrection/lift': { red: 0, green: 0, blue: 0, luma: 0 },
  '/colorCorrection/gamma': { red: 0, green: 0, blue: 0, luma: 0 },
  '/colorCorrection/gain': { red: 1, green: 1, blue: 1, luma: 1 },
  '/colorCorrection/offset': { red: 0, green: 0, blue: 0, luma: 0 },
  '/colorCorrection/contrast': { adjust: 1, pivot: 0.5 },
  '/colorCorrection/color': { hue: 0, saturation: 1 },
  '/colorCorrection/lumaContribution': { lumaContribution: 1 },
};
const SHADING_PATHS = Object.keys(PAINT_RESET);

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
// A locked setting on a camera that is not linked also goes to the linked cameras.
function command(id, method, path, body) {
  const ids = commandTargets(id, path, body, ganged, locks, cams);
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
  getStream(deviceId).then((s) => { el.srcObject = s; el.play?.().catch(() => {}); }).catch((e) => onError?.(e));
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

  // Viewing LUT: drawn over the video in the browser only.
  const canvas = $('canvas', { class: 'lut-canvas' });
  const scopeBtn = $('button', { type: 'button', class: `scope-btn ${scopesOn.has(cam.id) ? 'on' : ''}`, title: 'Waveform and vectorscope beside this strip',
    onclick: () => setScope(cam.id, !scopesOn.has(cam.id)) }, 'SCOPE');
  const wrap = $('div', { class: 'preview' }, el, canvas, hint, sel, scopeBtn);
  let handle = null;
  // Preview shows: this camera's LUT, then the GLOBAL LUT on top (if "show in previews").
  const [camLut, globalLut] = previewLuts(cam);
  const applyLut = async () => {
    handle?.stop();
    handle = null;
    wrap.classList.toggle('graded', !!(camLut || globalLut));
    badge.textContent = [camLut && `CAM: ${short(camLut)}`, globalLut && `GLOBAL: ${short(globalLut)}`].filter(Boolean).join(' + ');
    if (!camLut && !globalLut) return;
    try {
      const [a, b] = await Promise.all([camLut && loadLut(camLut), globalLut && loadLut(globalLut)]);
      handle = attachLut(el, canvas, [a || null, b || null]);
    } catch (e) {
      wrap.classList.remove('graded');
      badge.textContent = `LUT error: ${e.message}`;
    }
  };
  const badge = $('div', { class: 'lut-badge' });
  const current = lutState.cameras[cam.id]?.lut || '';
  const lutSel = $('select', { class: 'lut-sel', title: 'This camera\'s LUT (where it is applied is set in the LUTs panel)', onchange: (e) => {
    api('PUT', `/api/lut/camera/${cam.id}`, { lut: e.target.value || null, enabled: true }).catch((err) => alert(err.message));
  } }, $('option', { value: '' }, 'No LUT'),
  ...library.luts.map((l) => $('option', { value: l.name, selected: l.name === current }, short(l.name))));
  wrap.append(badge, lutSel);
  applyLut();
  return wrap;
}

// ---------- LUT and look library ----------
const library = { looks: [], luts: [] };
const lutCache = new Map(); // name -> Promise<parsed LUT>
const short = (name) => name.replace(/\.cube$/i, '');

// LUT routing from the server: global (master) layer + per-camera layer.
let lutState = { global: {}, cameras: {}, devices: [], status: {}, types: {} };
function previewLuts(cam) {
  const c = lutState.cameras[cam.id];
  const g = lutState.global;
  return [c?.enabled !== false && c?.lut ? c.lut : null, g.enabled && g.showInPreview && g.lut ? g.lut : null];
}

function deviceSelect(value, onchange, title) {
  return $('select', { title, onchange: (e) => onchange(e.target.value || null) },
    $('option', { value: '' }, 'Preview only'),
    ...lutState.devices.map((d) => $('option', { value: d.id, selected: d.id === value }, `${d.name} (${lutState.types[d.type] || d.type})`)));
}
function lutSelect(value, onchange, disabled) {
  return $('select', { disabled, onchange: (e) => onchange(e.target.value || null) },
    $('option', { value: '' }, 'No LUT'),
    ...library.luts.map((l) => $('option', { value: l.name, selected: l.name === value }, short(l.name))));
}
function deviceBadge(id) {
  if (!id) return null;
  const s = lutState.status[id];
  if (!s) return $('span', { class: 'dim' }, '…');
  if (!s.online) return $('span', { class: 'lut-err', title: s.error }, icon('warn'), 'offline');
  return $('span', { class: 'dim', title: 'What the device reports' }, `${s.enabled ? 'ON' : 'off'}${s.lut ? ` · ${s.lut}` : ''}`);
}
const putLut = (url, body) => api('PUT', url, body).catch((e) => alert(`LUT device: ${e.message}`));

function renderLutPanel() {
  const panel = document.getElementById('lut-panel');
  if (panel.hidden) return;
  const g = lutState.global;
  const gDev = lutState.devices.find((d) => d.id === g.device);
  const fixed = gDev?.type === 'hyperdeck';
  panel.replaceChildren(
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'GLOBAL / MASTER LUT'),
      $('div', { class: 'lut-row global' },
        deviceSelect(g.device, (device) => putLut('/api/lut/global', { device }), 'Where the master LUT is applied'),
        lutSelect(g.lut, (lut) => putLut('/api/lut/global', { lut })),
        fixed ? $('span', { class: 'dim' }, 'HyperDeck uses its own loaded LUT; this .cube is only mirrored in previews') : null,
        key(g.enabled ? 'ON' : 'OFF', { cls: 'link', on: g.enabled, title: 'Master LUT on/off', onclick: () => putLut('/api/lut/global', { enabled: !g.enabled }) }),
        $('label', { class: 'dim chk' }, $('input', { type: 'checkbox', checked: g.showInPreview, onchange: (e) => putLut('/api/lut/global', { showInPreview: e.target.checked }) }), 'Show in previews'),
        deviceBadge(g.device))),
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'PER CAMERA'),
      ...[...cams.values()].map((cam) => {
        const c = lutState.cameras[cam.id] || { target: 'preview', lut: null, enabled: true };
        const url = `/api/lut/camera/${cam.id}`;
        const dev = c.target === 'device' ? c.device : null;
        return $('div', { class: 'lut-row' },
          $('span', { class: 'lut-cam' }, cam.name),
          deviceSelect(dev, (device) => putLut(url, device ? { target: 'device', device } : { target: 'preview', device: null }), 'Where this camera\'s LUT is applied'),
          lutSelect(c.lut, (lut) => putLut(url, { lut })),
          key(c.enabled !== false ? 'ON' : 'OFF', { cls: 'link', on: c.enabled !== false, onclick: () => putLut(url, { enabled: c.enabled === false }) }),
          deviceBadge(dev));
      })),
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'LUT DEVICES'),
      ...lutState.devices.map((d) => $('div', { class: 'lut-row' },
        $('span', { class: 'lut-cam' }, d.name), $('span', { class: 'dim' }, `${lutState.types[d.type] || d.type} · ${d.host}`), deviceBadge(d.id),
        $('button', { class: 'x', title: 'Remove device', onclick: () => confirm(`Remove ${d.name}?`) && api('DELETE', `/api/lut/devices/${d.id}`) }, icon('x')))),
      $('form', { class: 'lut-row', onsubmit: (e) => {
        e.preventDefault();
        const f = Object.fromEntries(new FormData(e.target));
        api('POST', '/api/lut/devices', f).then(() => e.target.reset()).catch((err) => alert(err.message));
      } },
        $('input', { name: 'name', placeholder: 'Name (Master ColorBox)', size: 16 }),
        $('select', { name: 'type' }, ...Object.entries(lutState.types).map(([k, v]) => $('option', { value: k }, v))),
        $('input', { name: 'host', placeholder: 'IP address', required: true, size: 12 }),
        $('button', {}, 'Add LUT device'))));
}

async function refreshLuts(state) {
  const layers = () => JSON.stringify([lutState.global, lutState.cameras]);
  const before = layers();
  lutState = state || await api('GET', '/api/lut');
  renderLutPanel();
  // The server re-sends LUT state every 15 s. Rebuild the strips only when a preview
  // layer really changed, so previews don't blink and a control being dragged isn't dropped.
  if (layers() !== before) renderAll(); // previews pick up the new layers
}
document.getElementById('lut-btn').addEventListener('click', () => {
  const panel = document.getElementById('lut-panel');
  panel.hidden = !panel.hidden;
  document.getElementById('lut-btn').classList.toggle('on', !panel.hidden);
  renderLutPanel();
});

function loadLut(name) {
  if (!lutCache.has(name)) {
    const p = fetch(`/api/luts/${encodeURIComponent(name)}`)
      .then((r) => { if (!r.ok) throw new Error(`can't load ${name}`); return r.text(); })
      .then(parseCube);
    p.catch(() => lutCache.delete(name));
    lutCache.set(name, p);
  }
  return lutCache.get(name);
}

async function refreshLibrary(kind) {
  for (const k of kind ? [kind] : ['looks', 'luts']) {
    library[k] = await api('GET', `/api/${k}`).catch(() => []);
    if (k === 'luts') lutCache.clear();
  }
  const src = document.getElementById('look-src');
  src.replaceChildren(...(library.looks.length
    ? library.looks.map((l) => $('option', { value: l.name }, l.name.replace(/\.cset$/i, '')))
    : [$('option', { value: '' }, 'No looks yet')]));
  if (!kind || kind === 'luts') renderAll();
}

document.getElementById('lib-import').addEventListener('change', async (e) => {
  for (const file of e.target.files) {
    const kind = /\.cube$/i.test(file.name) ? 'luts' : /\.cset$/i.test(file.name) ? 'looks' : null;
    if (!kind) { alert(`${file.name}: only .cube (viewing LUT) and .cset (camera look) files`); continue; }
    await fetch(`/api/${kind}`, { method: 'POST', headers: { 'X-Filename': encodeURIComponent(file.name) }, body: file })
      .then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); })
      .catch((err) => alert(`${file.name}: ${err.message}`));
  }
  e.target.value = '';
});

document.getElementById('look-apply').addEventListener('click', async () => {
  const name = document.getElementById('look-src').value;
  const targets = [...ganged].map((id) => cams.get(id)).filter((c) => c && c.type === 'rest');
  if (!name) return alert('Import or capture a look first.');
  if (!targets.length) return alert('Press LINK on the Blackmagic network cameras that should get this look.');
  const live = targets.filter((c) => tallyOf(c) === 'Program').map((c) => c.name);
  const msg = `Apply look "${name.replace(/\.cset$/i, '')}" to ${targets.map((c) => c.name).join(', ')}?` +
    `\nThis loads the preset on the camera and replaces its current settings.` +
    (live.length ? `\n\n${live.join(', ')} ${live.length > 1 ? 'are' : 'is'} LIVE on program.` : '');
  if (!confirm(msg)) return;
  const results = await api('POST', `/api/looks/${encodeURIComponent(name)}/apply`, { ids: targets.map((c) => c.id) });
  const failed = results.filter((r) => !r.ok);
  if (failed.length) alert(failed.map((r) => `${cams.get(r.id)?.name}: ${r.error}`).join('\n'));
});

// Display LUT keys and camera presets on Blackmagic network cameras.
const OUTPUTS = [['LCD', 'LCD'], ['MainSDI', 'SDI'], ['HDMI', 'HDMI'], ['FrontUSBC', 'USB'], ['ViewFinder', 'VF'], ['Stream', 'STRM']];
function lookPanel(cam) {
  if (cam.type !== 'rest') return null;
  const outs = OUTPUTS.filter(([d]) => cam.state[`/monitoring/${d}/displayLUT`]);
  const presets = cam.state['/presets']?.presets || [];
  const active = cam.state['/presets/active']?.preset;
  if (!outs.length && !cam.connected) return null;
  const presetUrl = (name, action) => `/api/cameras/${cam.id}/presets/${encodeURIComponent(name)}/${action}`;
  const sel = $('select', { title: 'Camera preset (look) stored on the camera', onchange: (e) => {
    if (!e.target.value) return;
    if (tallyOf(cam) === 'Program' && !confirm(`${cam.name} is LIVE. Load preset "${e.target.value}" anyway?`)) return rerenderStrip(cam.id);
    api('POST', presetUrl(e.target.value, 'recall')).catch((err) => alert(err.message));
  } }, $('option', { value: '' }, presets.length ? 'Camera presets…' : 'No presets on camera'),
  ...presets.map((p) => $('option', { value: p, selected: p === active }, p.replace(/\.cset$/i, ''))));
  return $('div', { class: 'panel looks' },
    outs.length ? $('div', { class: 'lbl preset-title' }, 'DISPLAY LUT') : null,
    outs.length ? $('div', { class: 'keys' }, ...outs.map(([d, label]) => {
      const on = !!cam.state[`/monitoring/${d}/displayLUT`]?.enabled;
      return key(label, { cls: 'link', on, title: `${label} output: display LUT ${on ? 'on' : 'off'}`,
        onclick: () => command(cam.id, 'PUT', `/monitoring/${d}/displayLUT`, { enabled: !on }) });
    })) : null,
    $('div', { class: 'lbl preset-title', style: 'margin-top:6px' }, 'LOOK (CAMERA PRESET)'),
    $('div', { class: 'look-row' }, sel,
      key('SAVE', { title: 'Save the camera\'s current settings as a preset on the camera', onclick: () => {
        let name = prompt('Preset name (saved on the camera):', active && active !== 'default' ? active.replace(/\.cset$/i, '') : '');
        if (!name) return;
        name = name.trim().replace(/\.cset$/i, '') + '.cset';
        api('POST', presetUrl(name, 'save')).catch((err) => alert(err.message));
      } }),
      key([icon('arrow'), 'LIB'], { title: 'Copy the selected camera preset into the Open CCU look library', onclick: () => {
        const name = sel.value || active;
        if (!name || name === 'default') return alert('Pick a camera preset first.');
        api('POST', presetUrl(name, 'capture')).then(() => alert(`"${name}" added to the look library.`)).catch((err) => alert(err.message));
      } })));
}

function renderMultiviewPicker() {
  const sel = document.getElementById('mv-src');
  const chosen = video.choice.multiview;
  sel.replaceChildren($('option', { value: '' }, 'Off'),
    ...video.devices.map((d) => $('option', { value: d.deviceId, selected: d.deviceId === chosen }, d.label || 'Camera')));
  sel.closest('.tool-field')?.classList.toggle('on', !!chosen);
  showMultiview(chosen);
}

function showMultiview(deviceId) {
  const box = document.getElementById('multiview');
  // Hide when off, or when the chosen device isn't plugged in right now.
  box.hidden = !deviceId || !video.enabled || !video.devices.some((d) => d.deviceId === deviceId);
  if (box.hidden) deviceId = null;
  attach(box.querySelector('video'), video.enabled ? deviceId : null, (e) => alert(`Can't open multiview: ${e.message}`));
}

document.getElementById('video-btn').addEventListener('click', enableVideo);
document.getElementById('mv-src').addEventListener('change', (e) => {
  setChoice('multiview', e.target.value);
  e.target.closest('.tool-field')?.classList.toggle('on', !!e.target.value);
  showMultiview(e.target.value);
});
navigator.mediaDevices?.addEventListener('devicechange', () => video.enabled && refreshDevices());
if (localStorage.getItem('videoEnabled')) {
  // Permission was granted before: device names are readable without asking again.
  navigator.mediaDevices.enumerateDevices().then((all) => {
    if (all.some((d) => d.kind === 'videoinput' && d.label)) { video.enabled = true; refreshDevices(); }
  });
}

// ---------- rendering helpers ----------
const $ = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== false && v !== null) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.filter((k) => k != null));
  return el;
};
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
// 14px stroke icons. Drawn as SVG so nothing depends on the OS symbol or emoji font.
const ICONS = {
  x: 'M3.5 3.5l7 7M10.5 3.5l-7 7',
  left: 'M8.5 3.5L5 7l3.5 3.5',
  right: 'M5.5 3.5L9 7l-3.5 3.5',
  arrow: 'M2.5 7h9M8 3.5L11.5 7 8 10.5',
  warn: 'M7 2.2l5.4 9.4H1.6zM7 6v2.6M7 10.2v.1',
  up: 'M3.5 8.5L7 5l3.5 3.5',
  down: 'M3.5 5.5L7 9l3.5-3.5',
  sync: 'M2.5 5h8M8.5 3l2 2-2 2M11.5 9h-8M5.5 7l-2 2 2 2',
  lock: 'M4 6.5h6a1 1 0 0 1 1 1V11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7.5a1 1 0 0 1 1-1zM5 6.5V5a2 2 0 0 1 4 0v1.5',
};
const icon = (name) => {
  const s = svg('svg', { viewBox: '0 0 14 14', class: `ic ic-${name}`, 'aria-hidden': 'true' });
  s.append(svg('path', { d: ICONS[name] }));
  return s;
};
const valueOf = (cam, c) => cam.state[c.path]?.[c.key];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmtNum = (c, v) => (v == null ? '—' : c.fmt ? c.fmt(v) : Math.abs(v) < 10 ? v.toFixed(2) : String(Math.round(v)));

// Drag-to-change behaviour shared by knobs and the lever.
// getValue/setValue work in camera units; `pixels` is the travel for the full range.
function draggable(el, cam, c, { pixels = 220, fromPoint } = {}) {
  const key = `${cam.id}|${c.path}|${c.key}`;
  let start = null;
  const send = (v) => {
    v = clamp(v, c.min, c.max);
    if (c.int || c.step >= 1) v = Math.round(v);
    el._set(v);
    throttled(cam.id, c.path, c.key, v);
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    busy.add(key);
    el.classList.add('active');
    start = { y: e.clientY, v: el._value ?? c.def ?? c.min };
    if (fromPoint) send(fromPoint(e));
  });
  el.addEventListener('pointermove', (e) => {
    if (!start) return;
    const fine = e.shiftKey ? 0.2 : 1;
    if (fromPoint && !e.shiftKey) return send(fromPoint(e));
    send(start.v + ((start.y - e.clientY) / pixels) * (c.max - c.min) * fine);
  });
  const end = () => { start = null; busy.delete(key); el.classList.remove('active'); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = (c.max - c.min) / (e.shiftKey ? 400 : 100);
    send((el._value ?? c.def ?? c.min) + (e.deltaY < 0 ? step : -step));
  }, { passive: false });
  el.addEventListener('dblclick', () => c.def != null && send(c.def));
  if (c.def != null) el.title = `${c.label}: drag, scroll or double-click to reset (Shift = fine)`;
}

// ---------- per-setting Sync and Lock ----------
// Two small buttons in the corners of a control. They float over the control, so the
// strip layout does not move. Sync copies this one value to the other linked cameras;
// Lock makes later changes to it follow on the linked cameras.
const settingName = (c) => (c.path.startsWith('/colorCorrection/') && c.label.length === 1
  ? `${c.path.split('/').pop()} ${c.label}` : c.label);
const lockKey = (camId, c) => `${camId}|${settingId(c.path, c.key)}`;

function syncSetting(strip, c, btn) {
  const cam = cams.get(strip.id) || strip; // the strip may have been drawn from an older snapshot
  const v = valueOf(cam, c);
  const targets = syncTargets(cam.id, c.path, ganged, cams);
  if (v == null) return alert(`${cam.name} has not reported ${settingName(c)} yet.`);
  if (!targets.length) return alert(`Press LINK on the cameras that should get ${settingName(c)} from ${cam.name}.`);
  const live = targets.map((id) => cams.get(id)).filter((t) => tallyOf(t) === 'Program').map((t) => t.name);
  if (live.length && !confirm(`${live.join(', ')} ${live.length > 1 ? 'are' : 'is'} LIVE on program. Copy ${settingName(c)} anyway?`)) return;
  api('PUT', `/api/group/control${c.path}`, { ids: targets, body: { [c.key]: v } }).then((results) => {
    const failed = results.filter((r) => !r.ok);
    if (failed.length) return alert(failed.map((r) => `${cams.get(r.id)?.name}: ${r.error}`).join('\n'));
    btn.classList.add('done');
    setTimeout(() => btn.classList.remove('done'), 700);
  }).catch((e) => alert(e.message));
}

function syncLock(cam, c, el) {
  const name = settingName(c);
  const k = lockKey(cam.id, c);
  const linked = ganged.has(cam.id);
  const locked = locks.has(k);
  const stop = (e) => e.stopPropagation(); // keep knob drags and double-click reset out of it
  const sync = $('button', { type: 'button', class: 'sl sync', title: `Sync ${name}: copy this value to the other linked cameras`,
    onpointerdown: stop, ondblclick: stop, onclick: (e) => { e.stopPropagation(); syncSetting(cam, c, sync); } }, icon('sync'));
  const lock = $('button', { type: 'button', class: `sl lock ${locked ? 'on' : ''} ${linked ? 'implied' : ''}`, 'aria-pressed': String(locked),
    title: linked ? `${name}: LINK is on, so every change already follows on the linked cameras${locked ? ' (lock kept for when LINK is off)' : ''}`
      : `Lock ${name}: ${locked ? 'on. Changes here follow on the linked cameras' : 'off. Click so changes here follow on the linked cameras'}`,
    onpointerdown: stop, ondblclick: stop, onclick: (e) => {
      e.stopPropagation();
      locks.has(k) ? locks.delete(k) : locks.add(k);
      localStorage.setItem('settingLocks', JSON.stringify([...locks]));
      rerenderStrip(cam.id);
    } }, icon('lock'));
  el.classList.add('has-sl');
  if (locked) el.classList.add('locked');
  el.append(sync, lock);
}

// Rotary knob: 270° sweep, coloured arc from the default (or minimum) to the value.
function knob(cam, c) {
  const R = 19.5, CX = 24, CY = 24, A0 = 135, SWEEP = 270;
  const pt = (deg, r = R) => [CX + r * Math.cos((deg * Math.PI) / 180), CY + r * Math.sin((deg * Math.PI) / 180)];
  const arcPath = (a, b) => {
    const [x1, y1] = pt(a), [x2, y2] = pt(b);
    return `M${x1} ${y1} A${R} ${R} 0 ${Math.abs(b - a) > 180 ? 1 : 0} ${b > a ? 1 : 0} ${x2} ${y2}`;
  };
  const angle = (v) => A0 + (clamp((v - c.min) / (c.max - c.min), 0, 1)) * SWEEP;
  const s = svg('svg', { viewBox: '0 0 48 48', class: 'knob-svg' });
  s.append(svg('path', { d: arcPath(A0, A0 + SWEEP), class: 'track' }));
  const arc = svg('path', { class: `arc ${c.cls || ''}` });
  const cap = svg('circle', { cx: CX, cy: CY, r: 13, class: 'cap', fill: 'url(#knob-cap)' });
  const tick = svg('line', { class: 'tick' });
  s.append(arc, cap, tick);
  const readout = $('output', {}, '—');
  const el = $('div', { class: `knob ${c.cls || ''}`, 'data-path': c.path, 'data-key': c.key }, s, $('span', { class: 'lbl' }, c.label), readout);
  el._ctl = c;
  el._set = (v) => {
    el._value = v;
    if (v == null) { readout.textContent = '—'; return; }
    const a = angle(v), a0 = angle(c.def ?? c.min);
    arc.setAttribute('d', Math.abs(a - a0) < 0.5 ? '' : arcPath(Math.min(a, a0), Math.max(a, a0)));
    const [x1, y1] = pt(a, 5), [x2, y2] = pt(a, 12);
    tick.setAttribute('x1', x1); tick.setAttribute('y1', y1); tick.setAttribute('x2', x2); tick.setAttribute('y2', y2);
    readout.textContent = fmtNum(c, v);
    el.classList.toggle('moved', c.def != null && Math.abs(v - c.def) > 1e-3);
  };
  el._set(valueOf(cam, c));
  draggable(el, cam, c);
  syncLock(cam, c, el);
  return el;
}

// Iris lever: tall fader with an LCD readout, like the joystick on an RCP.
function lever(cam, c) {
  const capEl = $('div', { class: 'lever-cap' });
  const fill = $('div', { class: 'lever-fill' });
  const track = $('div', { class: 'lever-track' }, fill, capEl,
    ...[0, 0.25, 0.5, 0.75, 1].map((t) => $('i', { class: 'mark', style: `bottom:${t * 100}%` })));
  const readout = $('div', { class: 'lcd big' }, '—');
  const el = $('div', { class: 'lever', 'data-path': c.path, 'data-key': c.key },
    $('span', { class: 'lbl' }, c.label), readout, track);
  el._ctl = c;
  el._set = (v) => {
    el._value = v;
    readout.textContent = fmtNum(c, v);
    const t = v == null ? 0 : clamp((v - c.min) / (c.max - c.min), 0, 1);
    capEl.style.bottom = `calc(${t * 100}% - 12px)`;
    fill.style.height = `${t * 100}%`;
  };
  el._set(valueOf(cam, c));
  draggable(track, cam, c, {
    fromPoint: (e) => {
      const r = track.getBoundingClientRect();
      return c.min + clamp((r.bottom - e.clientY) / r.height, 0, 1) * (c.max - c.min);
    },
  });
  track._set = el._set; // drags update the readout too
  Object.defineProperty(track, '_value', { get: () => el._value });
  syncLock(cam, c, el);
  return el;
}

// LCD readout with step buttons (ISO, shutter, white balance, tint).
function stepper(cam, c) {
  const lcd = $('div', { class: 'lcd' }, '—');
  const step = (dir) => {
    const v = el._value;
    let next;
    if (c.list) {
      const list = c.list(cam) || [];
      if (!list.length) return;
      // Next entry in the camera's list (works even if the current value isn't in it).
      const i = list.indexOf(v);
      const idx = i >= 0 ? i + dir : dir > 0 ? list.findIndex((x) => x > v) : list.findLastIndex((x) => x < v);
      next = list[clamp(idx < 0 ? (dir > 0 ? list.length - 1 : 0) : idx, 0, list.length - 1)];
    } else {
      next = clamp((v ?? c.def) + dir * c.step, c.min, c.max);
    }
    el._set(next);
    throttled(cam.id, c.path, c.key, next);
  };
  const el = $('div', { class: 'stepper', 'data-path': c.path, 'data-key': c.key },
    $('span', { class: 'lbl' }, c.label),
    $('button', { class: 'key sm', title: `${c.label} down`, onclick: () => step(-1) }, icon('left')),
    lcd,
    $('button', { class: 'key sm', title: `${c.label} up`, onclick: () => step(1) }, icon('right')));
  el._ctl = c;
  el._set = (v) => { el._value = v; lcd.textContent = fmtNum(c, v); };
  el._set(valueOf(cam, c));
  lcd.addEventListener('dblclick', () => { if (c.def != null) { el._set(c.def); throttled(cam.id, c.path, c.key, c.def); } });
  syncLock(cam, c, el);
  return el;
}

// Lit push button (REC, BARS, LINK…).
const key = (label, { cls = '', on = false, title, onclick, disabled } = {}) =>
  $('button', { class: `key ${cls} ${on ? 'on' : ''}`, title, onclick, disabled }, ...[label].flat());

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

function tallyBadge(tally) {
  const label = tally === 'Program' ? 'PGM' : tally === 'Preview' ? 'PVW' : '';
  return $('span', { class: `tally-badge ${tally !== 'None' ? tally : ''}`, title: `Tally: ${tally}` }, label);
}

function stripHead(cam, number, tally, product) {
  return $('div', { class: 'strip-head', draggable: 'true', title: 'Drag to reorder strips (or select the strip and press Alt+←/→)' },
    $('div', { class: `tally ${tally}`, title: `Tally: ${tally}` }, String(number)),
    $('div', { class: 'ident' },
      $('div', { class: 'name', title: cam.host }, cam.name),
      $('div', { class: 'sub' }, [product, cam.note].filter(Boolean).join(' · ') || cam.host)),
    tallyBadge(tally),
    $('span', { class: `led ${cam.connected ? 'on' : 'off'}`, title: cam.connected ? 'Connected' : 'Not connected' }),
    $('button', { class: 'x', title: 'Remove camera', onclick: () => confirm(`Remove ${cam.name}?`) && api('DELETE', `/api/cameras/${cam.id}`) }, icon('x')));
}

// ---------- status readouts and the camera's own menu ----------
// Paths whose changes alter the status row.
const STATUS_PATHS = ['/camera/power', '/media/workingset', '/colorCorrection/color', '/red/media', '/red/lut',
  '/video/whiteBalance/mode', '/video/whiteBalance', '/transports/0/record'];

function statusRow(cam) {
  const st = statusReadouts(cam);
  const cell = (label, r) => $('div', { class: `st ${r.na ? 'na' : ''} ${r.low ? 'low' : ''}`, title: r.title },
    $('span', { class: 'lbl' }, label), $('span', { class: 'st-v' }, r.text));
  const menu = cam.menu || { supported: false, reason: 'This camera type has no remote menu' };
  const open = !!cam.state['/camera/menu']?.open;
  const btn = key(open ? ['MENU', icon('x')] : 'MENU', {
    cls: 'menu-key link', on: open, disabled: !menu.supported || !cam.connected,
    title: menu.supported ? (open ? 'Close the camera\'s on-screen menu' : 'Open the camera\'s on-screen menu (it shows on the camera\'s video output)') : `Camera menu unavailable: ${menu.reason}`,
    onclick: () => {
      if (!open && tallyOf(cam) === 'Program' && !confirm(`${cam.name} is LIVE on program. The camera menu will appear on its video output. Open it anyway?`)) return;
      cameraMenu(cam, open ? 'close' : 'open');
    },
  });
  // Disabled buttons show no tooltip in some browsers, so the reason also sits on the wrapper.
  return $('div', { class: 'rcp-status' }, cell('BATT', st.battery), cell('MEDIA', st.media), cell('COLOR', st.color),
    $('span', { class: 'menu-wrap', title: btn.title }, btn));
}

function cameraMenu(cam, action) {
  return api('PUT', `/api/cameras/${cam.id}/control/camera/menu`, { action }).catch((e) => alert(`Camera menu: ${e.message}`));
}

// Arrow pad shown while the camera's menu is open.
function menuPad(cam) {
  if (!cam.menu?.supported || !cam.state['/camera/menu']?.open) return null;
  const k = (label, action, title) => key(label, { cls: 'sm', title, onclick: () => cameraMenu(cam, action) });
  return $('div', { class: 'panel menu-pad' },
    $('div', { class: 'lbl preset-title' }, 'CAMERA MENU'),
    $('div', { class: 'pad' },
      $('i'), k(icon('up'), 'up', 'Menu up'), $('i'),
      k(icon('left'), 'left', 'Menu left'), k('OK', 'enter', 'Menu enter'), k(icon('right'), 'right', 'Menu right'),
      $('i'), k(icon('down'), 'down', 'Menu down'), $('i')),
    key('CLOSE MENU', { cls: 'wide', title: 'Close the camera\'s on-screen menu', onclick: () => cameraMenu(cam, 'close') }));
}

function refreshStatus(id) {
  const cam = cams.get(id);
  const old = document.querySelector(`.strip[data-id="${id}"] .rcp-status`);
  if (cam && old) old.replaceWith(statusRow(cam));
}

let selectedCam = null;
function markSelected(id) {
  selectedCam = id;
  for (const strip of document.querySelectorAll('.strip')) strip.classList.toggle('selected', strip.dataset.id === id);
  scopeView.refresh();
}

function paintTally() {
  for (const cam of cams.values()) {
    const strip = document.querySelector(`.strip[data-id="${cam.id}"]`);
    if (!strip) continue;
    const t = tallyOf(cam);
    strip.classList.remove('Program', 'Preview');
    if (t !== 'None') strip.classList.add(t);
    strip.querySelector('.tally').className = `tally ${t}`;
    const badge = strip.querySelector('.tally-badge');
    if (badge) {
      badge.className = `tally-badge ${t !== 'None' ? t : ''}`;
      badge.title = `Tally: ${t}`;
      badge.textContent = t === 'Program' ? 'PGM' : t === 'Preview' ? 'PVW' : '';
    }
    strip.querySelector('button.pvw')?.classList.toggle('live', atem.preview.includes(cam.atemInput));
    strip.querySelector('button.pgm')?.classList.toggle('live', atem.program.includes(cam.atemInput));
  }
  scopeView.refresh();
}

function paintBridge(connected) {
  const dot = document.getElementById('bridge-dot');
  const label = document.getElementById('bridge-label');
  if (!dot || !label) return;
  dot.classList.toggle('on', connected);
  label.textContent = connected ? 'Bridge connected' : 'Bridge offline';
  document.getElementById('bridge-pill')?.classList.toggle('on', connected);
}

function paintAtemHeader() {
  const dot = document.getElementById('atem-dot');
  dot.classList.toggle('on', atem.connected);
  dot.title = atem.connected ? 'ATEM connected' : 'ATEM not connected';
  document.getElementById('atem-info').textContent = atem.host
    ? (atem.connected ? `${atem.host} · PGM ${atem.program.join('+') || '–'} · PVW ${atem.preview.join('+') || '–'}` : 'Connecting…')
    : '';
  document.getElementById('atem')?.classList.toggle('on', atem.connected);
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

// ---------- the RCP strip ----------
function stripEl(cam) {
  if (cam.kind === 'ptz') return ptzStripEl(cam);
  if (cam.kind === 'red') return redStripEl(cam);
  const rec = !!cam.state['/transports/0/record']?.recording;
  const bars = !!cam.state['/camera/colorBars']?.enabled;
  const tally = tallyOf(cam);
  const product = cam.capabilities['/system/product']?.productName;
  const number = [...cams.keys()].indexOf(cam.id) + 1;
  const hasIris = valueOf(cam, C.iris) != null;
  const hasFocus = valueOf(cam, C.focus) != null;
  const hasZoom = valueOf(cam, C.zoom) != null;
  const tab = PAINT.find((p) => p.id === (paintTab.get(cam.id) || 'black'));
  const linked = ganged.has(cam.id);

  return $('section', { class: `strip ${tally !== 'None' ? tally : ''}${selectedCam === cam.id ? ' selected' : ''}`, 'data-id': cam.id },
    stripHead(cam, number, tally, product),
    statusRow(cam),

    previewEl(cam),
    atemRow(cam),
    menuPad(cam),

    // Camera settings readouts
    $('div', { class: 'panel lcd-grid' },
      stepper(cam, C.iso), stepper(cam, C.shutter), stepper(cam, C.kelvin), stepper(cam, C.tint)),

    // Function keys
    $('div', { class: 'keys' },
      key(rec ? 'STOP' : 'REC', { cls: 'rec', on: rec, title: 'Record', onclick: () => command(cam.id, 'PUT', '/transports/0/record', { recording: !rec }) }),
      key('BARS', { cls: 'bars', on: bars, title: 'Colour bars', onclick: () => command(cam.id, 'PUT', '/camera/colorBars', { enabled: !bars }) }),
      key('AWB', { title: 'Auto white balance', onclick: () => command(cam.id, 'PUT', '/video/whiteBalance/doAuto') }),
      key('AF', { title: 'One-push autofocus', disabled: !hasFocus, onclick: () => command(cam.id, 'PUT', '/lens/focus/doAutoFocus') })),

    lookPanel(cam),

    // Paint: page keys + four knobs
    $('div', { class: 'panel paint' },
      $('div', { class: 'tabs' }, ...PAINT.map((p) => $('button', {
        class: `tab ${p.id === tab.id ? 'on' : ''}`,
        onclick: () => { paintTab.set(cam.id, p.id); rerenderStrip(cam.id); },
      }, p.title))),
      $('div', { class: 'knobs' }, ...tab.controls.map((c) => knob(cam, c)))),

    // Lever + master knobs
    $('div', { class: 'panel lever-area' },
      lever(cam, hasIris ? C.iris : C.masterWhite),
      $('div', { class: 'lever-side' },
        knob(cam, C.masterBlack),
        hasIris ? knob(cam, C.masterWhite) : null,
        hasFocus ? knob(cam, C.focus) : null,
        hasZoom ? knob(cam, C.zoom) : null)),

    // Footer
    $('div', { class: 'keys' },
      key('LINK', { cls: 'link', on: linked, title: 'Linked cameras move together', onclick: () => {
        linked ? ganged.delete(cam.id) : ganged.add(cam.id);
        localStorage.setItem('ganged', JSON.stringify([...ganged]));
        rerenderStrip(cam.id);
      } }),
      key('PAINT RESET', { cls: 'wide', title: 'Reset all paint to defaults', onclick: () => {
        if (confirm(`Reset all paint on ${cam.name}?`)) resetShading(cam.id);
      } })));
}

// Strips left to right: the operator's saved order, new cameras at the end.
// Camera numbers stay with the camera (they match tally and panel addressing).
const orderedCams = () => orderIds([...cams.keys()], stripOrder).map((id) => cams.get(id));

function renderAll() {
  const main = document.getElementById('strips');
  main.replaceChildren(...(cams.size
    ? orderedCams().flatMap((cam) => [stripEl(cam), scopePanel(cam)]).filter(Boolean)
    : [$('p', { class: 'empty' }, 'No cameras yet. Add one above.')]));
  const src = document.getElementById('copy-src');
  src.replaceChildren(...[...cams.values()].map((c) => $('option', { value: c.id }, c.name)));
  if (selectedCam && cams.has(selectedCam)) markSelected(selectedCam);
  scopeView.refresh();
}

document.getElementById('strips').addEventListener('pointerdown', (e) => {
  const strip = e.target.closest('.strip');
  if (strip) markSelected(strip.dataset.id);
});

// ---------- drag strips to reorder ----------
function saveOrder(order) {
  stripOrder = order;
  localStorage.setItem('stripOrder', JSON.stringify(order));
  renderAll();
}
const stripsEl = document.getElementById('strips');
let dragId = null;
const clearDrop = () => stripsEl.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
// The strip the pointer is in front of (by horizontal midpoint), or null for "at the end".
function dropBefore(x) {
  return [...stripsEl.querySelectorAll('.strip')].find((el) => {
    const r = el.getBoundingClientRect();
    return x < r.left + r.width / 2;
  }) || null;
}
stripsEl.addEventListener('dragstart', (e) => {
  const head = e.target.closest?.('.strip-head');
  if (!head) return;
  const strip = head.closest('.strip');
  dragId = strip.dataset.id;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragId);
  e.dataTransfer.setDragImage?.(strip, 20, 20);
  requestAnimationFrame(() => strip.classList.add('dragging'));
});
stripsEl.addEventListener('dragover', (e) => {
  if (!dragId) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  clearDrop();
  const before = dropBefore(e.clientX);
  if (before) before.classList.add('drop-before');
  else [...stripsEl.querySelectorAll('.strip')].pop()?.classList.add('drop-after');
});
stripsEl.addEventListener('drop', (e) => {
  if (!dragId) return;
  e.preventDefault();
  const before = dropBefore(e.clientX)?.dataset.id ?? null;
  const id = dragId;
  dragId = null;
  clearDrop();
  if (before !== id) saveOrder(moveId(orderedCams().map((c) => c.id), id, before));
});
stripsEl.addEventListener('dragend', () => {
  dragId = null;
  clearDrop();
  stripsEl.querySelectorAll('.dragging').forEach((el) => el.classList.remove('dragging'));
});
// Keyboard: Alt+Left/Right moves the selected strip.
document.addEventListener('keydown', (e) => {
  if (!e.altKey || !selectedCam || !cams.has(selectedCam) || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName)) return;
  e.preventDefault();
  const order = orderedCams().map((c) => c.id);
  const i = order.indexOf(selectedCam);
  const j = clamp(i + (e.key === 'ArrowLeft' ? -1 : 1), 0, order.length - 1);
  if (i === j) return;
  order.splice(i, 1);
  order.splice(j, 0, selectedCam);
  saveOrder(order);
});

// ---------- scopes (waveform + vectorscope beside a strip) ----------
// Computed in this browser from the strip's preview, a few times a second. Optional:
// the SCOPE button on a preview opens them; nothing runs while none are open.
const SCOPE = { w: 160, h: 90, wfmW: 200, wfmH: 100, vec: 120 };
const scopeSample = document.createElement('canvas');
scopeSample.width = SCOPE.w; scopeSample.height = SCOPE.h;
const scopeCtx = scopeSample.getContext('2d', { willReadFrequently: true });
let scopeTimer = null;

function setScope(id, on) {
  on ? scopesOn.add(id) : scopesOn.delete(id);
  localStorage.setItem('scopes', JSON.stringify([...scopesOn]));
  const strip = document.querySelector(`.strip[data-id="${id}"]`);
  document.querySelector(`.scopes[data-for="${id}"]`)?.remove();
  const panel = cams.has(id) ? scopePanel(cams.get(id)) : null;
  if (strip && panel) strip.after(panel);
  strip?.querySelector('.scope-btn')?.classList.toggle('on', on);
}

function scopePanel(cam) {
  if (!scopesOn.has(cam.id) || !video.enabled) return null;
  const wfm = $('canvas', { class: 'wfm', width: SCOPE.wfmW, height: SCOPE.wfmH });
  const vec = $('canvas', { class: 'vec', width: SCOPE.vec, height: SCOPE.vec });
  const panel = $('aside', { class: 'scopes', 'data-for': cam.id },
    $('div', { class: 'scopes-head' },
      $('span', { class: 'lbl' }, 'SCOPES'), $('span', { class: 'scopes-cam' }, cam.name),
      $('button', { class: 'x', title: 'Close scopes', onclick: () => setScope(cam.id, false) }, icon('x'))),
    $('div', { class: 'lbl scope-title' }, 'WAVEFORM (LUMA)'), wfm,
    $('div', { class: 'lbl scope-title' }, 'VECTORSCOPE'), vec,
    $('div', { class: 'dim scope-note' }, 'Preview picture, before LUT'));
  if (!scopeTimer) scopeTimer = setInterval(drawScopes, 200);
  return panel;
}

function drawScopes() {
  const panels = document.querySelectorAll('.scopes');
  if (!panels.length) { clearInterval(scopeTimer); scopeTimer = null; return; }
  if (document.hidden) return;
  for (const panel of panels) {
    // Look the preview up each time: strips are redrawn often.
    const src = document.querySelector(`.strip[data-id="${panel.dataset.for}"] .preview video`);
    const note = panel.querySelector('.scope-note');
    if (!src || src.readyState < 2 || !src.videoWidth) { note.textContent = 'No picture: pick a preview source'; continue; }
    try {
      scopeCtx.drawImage(src, 0, 0, SCOPE.w, SCOPE.h);
      const px = scopeCtx.getImageData(0, 0, SCOPE.w, SCOPE.h).data;
      paintWaveform(panel.querySelector('.wfm'), waveform(px, SCOPE.w, SCOPE.h, SCOPE.wfmW, SCOPE.wfmH));
      paintVector(panel.querySelector('.vec'), vectorscope(px, SCOPE.w, SCOPE.h, SCOPE.vec));
      note.textContent = 'Preview picture, before LUT';
    } catch (e) {
      note.textContent = `Scope unavailable: ${e.message}`;
    }
  }
}

// Hit counts -> brightness. Log scale so faint detail still shows.
function paintBins(ctx, bins, w, h, colour) {
  const img = ctx.createImageData(w, h);
  tracePixels(bins, colour, img.data);
  ctx.clearRect(0, 0, w, h);
  ctx.putImageData(img, 0, 0);
}

function paintWaveform(canvas, bins) {
  const ctx = canvas.getContext('2d');
  const { wfmW: w, wfmH: h } = SCOPE;
  paintBins(ctx, bins, w, h, [150, 230, 170]);
  ctx.strokeStyle = 'rgba(244,243,240,.18)';
  ctx.fillStyle = 'rgba(244,243,240,.45)';
  ctx.font = '8px "Geist Mono", ui-monospace, monospace';
  ctx.lineWidth = 1;
  for (const pct of [0, 25, 50, 75, 100]) {
    const y = Math.round((1 - pct / 100) * (h - 1)) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    if (pct) ctx.fillText(String(pct), 2, y + (pct === 100 ? 8 : -2));
  }
}

function paintVector(canvas, bins) {
  const ctx = canvas.getContext('2d');
  const n = SCOPE.vec, c = n / 2;
  paintBins(ctx, bins, n, n, [244, 243, 240]);
  ctx.strokeStyle = 'rgba(244,243,240,.2)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(c, c, c - 1, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(c, 2); ctx.lineTo(c, n - 2); ctx.moveTo(2, c); ctx.lineTo(n - 2, c); ctx.stroke();
  // Skin-tone line (about 123° on a vectorscope).
  ctx.strokeStyle = 'rgba(255,162,109,.35)';
  ctx.beginPath(); ctx.moveTo(c, c); ctx.lineTo(c - Math.cos(Math.PI * 0.317) * (c - 2), c - Math.sin(Math.PI * 0.317) * (c - 2)); ctx.stroke();
  ctx.fillStyle = 'rgba(244,243,240,.5)';
  ctx.strokeStyle = 'rgba(244,243,240,.4)';
  ctx.font = '8px "Geist Mono", ui-monospace, monospace';
  for (const t of vectorTargets(n)) {
    ctx.strokeRect(t.x - 3, t.y - 3, 6, 6);
    ctx.fillText(t.label, t.x + 4, t.y - 3);
  }
}

// ---------- scopes view (large scopes beside the strips) ----------
const scopeView = createScopeView({
  $, icon, video, enableVideo, openStream: getStream,
  cameras: () => orderedCams(),
  selected: () => selectedCam,
  tally: tallyOf,
  deviceOf: effectiveDevice,
  // Picking a camera on the scopes selects its strip and brings it into view.
  select: (id) => {
    markSelected(id);
    const strip = stripsEl.querySelector(`.strip[data-id="${id}"]`);
    if (strip) stripsEl.scrollTo({ left: strip.offsetLeft - stripsEl.offsetLeft - 12, behavior: 'smooth' });
  },
});

function rerenderStrip(id) {
  const old = document.querySelector(`.strip[data-id="${id}"]`);
  if (old && cams.has(id)) old.replaceWith(stripEl(cams.get(id)));
}

// Update values in place so a control being dragged is not disturbed.
function updateValues(id, delta) {
  const strip = document.querySelector(`.strip[data-id="${id}"]`);
  const cam = cams.get(id);
  if (!strip) return;
  // Record/bars/tally changed, or a lens control appeared -> redraw the strip
  // (unless the user is dragging one of its controls).
  const STATUS = ['/transports/0/record', '/camera/colorBars', '/camera/tallyStatus', '/camera/menu'];
  const LENS = ['/lens/iris', '/lens/focus', '/lens/zoom'];
  const redraw = Object.keys(delta).some((p) =>
    STATUS.includes(p) || /^\/monitoring\/\w+\/displayLUT$|^\/presets/.test(p)
    || (LENS.includes(p) && delta[p]?.normalised != null && !strip.querySelector(`[data-path="${p}"]`)));
  scopeView.refresh();
  if (redraw && ![...busy].some((k) => k.startsWith(id + '|'))) return rerenderStrip(id);
  if (Object.keys(delta).some((p) => STATUS_PATHS.includes(p))) refreshStatus(id);
  for (const path of Object.keys(delta)) {
    for (const el of strip.querySelectorAll(`[data-path="${path}"]`)) {
      const c = el._ctl;
      if (!c || busy.has(`${id}|${path}|${c.key}`)) continue;
      const v = valueOf(cam, c);
      if (v != null) el._set(v);
    }
  }
}

// ---------- paint helpers ----------
function resetShading(id) {
  for (const [path, body] of Object.entries(PAINT_RESET)) command(id, 'PUT', path, body);
}

document.getElementById('copy-btn').addEventListener('click', async () => {
  const src = cams.get(document.getElementById('copy-src').value);
  const targets = [...ganged].filter((g) => g !== src?.id && cams.has(g));
  if (!src || !targets.length) return alert('Pick a source camera and LINK at least one other camera.');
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
let lastLive = 0;
function applyList(list) {
  const same = list.length === cams.size && list.every((c) => cams.has(c.id));
  if (!same) {
    cams.clear();
    for (const c of list) cams.set(c.id, c);
    renderAll();
  } else {
    for (const c of list) {
      const prev = cams.get(c.id);
      cams.set(c.id, c);
      if (c.connected !== prev.connected) { rerenderStrip(c.id); continue; }
      // A poll snapshot is the whole camera state. Updating in place keeps the
      // preview <video> alive; treating it like a status delta would rebuild the strip.
      const strip = document.querySelector(`.strip[data-id="${c.id}"]`);
      if (!strip) continue;
      if (!!c.state?.['/camera/menu']?.open !== !!prev.state?.['/camera/menu']?.open) { rerenderStrip(c.id); continue; }
      refreshStatus(c.id);
      for (const path of Object.keys(c.state || {})) {
        for (const el of strip.querySelectorAll(`[data-path="${path}"]`)) {
          const ctl = el._ctl;
          if (!ctl || busy.has(`${c.id}|${path}|${ctl.key}`)) continue;
          const v = valueOf(c, ctl);
          if (v != null) el._set(v);
        }
      }
    }
    paintTally();
  }
  if (demoVideoWanted) startDemoVideo();
}
function applyAtem(next) {
  if (!next.tally) {
    next = { ...next, tally: Object.fromEntries([...cams.values()].map((c) => {
      if (!c.atemInput || !next.connected) return [c.id, 'None'];
      if (next.program?.includes(c.atemInput)) return [c.id, 'Program'];
      if (next.preview?.includes(c.atemInput)) return [c.id, 'Preview'];
      return [c.id, 'None'];
    })) };
  }
  const redraw = next.host !== atem.host || next.connected !== atem.connected
    || JSON.stringify(next.inputs) !== JSON.stringify(atem.inputs);
  atem = next;
  paintAtemHeader();
  redraw ? renderAll() : paintTally();
}
async function refreshSnapshot() {
  try {
    const [list, atemStatus, mode] = await Promise.all([
      api('GET', '/api/cameras'),
      api('GET', '/api/atem'),
      api('GET', '/api/mode'),
    ]);
    const pill = document.getElementById('demo-pill');
    if (pill) pill.hidden = !mode.demo;
    if (mode.demo) startDemoVideo();
    applyList(list);
    applyAtem(atemStatus);
    paintBridge(true);
  } catch {
    paintBridge(false);
  }
}
const events = new EventSource('/api/events');
events.addEventListener('open', () => paintBridge(true));
events.addEventListener('error', () => paintBridge(false));
paintBridge(events.readyState === EventSource.OPEN);
events.addEventListener('mode', (e) => {
  lastLive = Date.now();
  const { demo } = JSON.parse(e.data);
  const pill = document.getElementById('demo-pill');
  if (pill) pill.hidden = !demo;
  if (demo) startDemoVideo();
});
events.addEventListener('list', (e) => {
  lastLive = Date.now();
  applyList(JSON.parse(e.data));
});
events.addEventListener('atem', (e) => {
  lastLive = Date.now();
  applyAtem(JSON.parse(e.data));
});
refreshSnapshot();
setInterval(() => { if (Date.now() - lastLive > 1500) refreshSnapshot(); }, 800);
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

// ---------- PTZ strip (PTZOptics, Sony and other VISCA cameras) ----------
const ptzSpeed = new Map(JSON.parse(localStorage.getItem('ptzSpeed') || '[]')); // camId -> 0.1…1
const storeMode = new Set();                                                       // camIds in STORE mode

// Movement sender: only the newest move is sent while one is on the wire,
// and a stop is always delivered.
const moves = new Map(); // camId -> { busy, next }
function sendMove(id, body) {
  let m = moves.get(id);
  if (!m) moves.set(id, (m = { busy: false, next: null }));
  m.next = { ...m.next, ...body };
  if (m.busy) return;
  const run = () => {
    const b = m.next; m.next = null;
    if (!b) { m.busy = false; return; }
    m.busy = true;
    api('PUT', `/api/cameras/${id}/control/ptz/move`, b).catch((e) => console.warn('move', e.message)).finally(run);
  };
  run();
}
const curve = (v) => Math.sign(v) * v * v; // finer control near the centre

function joystick(cam) {
  const puck = $('div', { class: 'puck' });
  const pad = $('div', { class: 'joy', title: 'Drag to pan and tilt' }, $('i', { class: 'cross h' }), $('i', { class: 'cross v' }), puck);
  let active = false;
  const speed = () => ptzSpeed.get(cam.id) ?? 0.6;
  const move = (e) => {
    const r = pad.getBoundingClientRect();
    const x = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
    const y = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
    puck.style.left = `${(x + 1) * 50}%`; puck.style.top = `${(y + 1) * 50}%`;
    sendMove(cam.id, { pan: +(curve(x) * speed()).toFixed(3), tilt: +(-curve(y) * speed()).toFixed(3) });
  };
  const stop = () => {
    if (!active) return;
    active = false; pad.classList.remove('active');
    puck.style.left = '50%'; puck.style.top = '50%';
    sendMove(cam.id, { pan: 0, tilt: 0 });
  };
  pad.addEventListener('pointerdown', (e) => { e.preventDefault(); active = true; pad.classList.add('active'); pad.setPointerCapture(e.pointerId); move(e); });
  pad.addEventListener('pointermove', (e) => active && move(e));
  pad.addEventListener('pointerup', stop);
  pad.addEventListener('pointercancel', stop);
  pad.addEventListener('lostpointercapture', stop);
  return pad;
}

// Spring-loaded zoom rocker: push up for tele, down for wide; snaps back to stop.
function zoomRocker(cam) {
  const cap = $('div', { class: 'rocker-cap' });
  const el = $('div', { class: 'rocker', title: 'Zoom: drag up for tele, down for wide' }, $('span', { class: 't' }, 'T'), cap, $('span', { class: 'w' }, 'W'));
  let active = false;
  const move = (e) => {
    const r = el.getBoundingClientRect();
    const y = clamp(1 - ((e.clientY - r.top) / r.height) * 2, -1, 1);
    cap.style.top = `${(1 - y) * 50}%`;
    sendMove(cam.id, { zoom: +curve(y).toFixed(3) });
  };
  const stop = () => { if (!active) return; active = false; cap.style.top = '50%'; sendMove(cam.id, { zoom: 0 }); };
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); active = true; el.setPointerCapture(e.pointerId); move(e); });
  el.addEventListener('pointermove', (e) => active && move(e));
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
  el.addEventListener('lostpointercapture', stop);
  return el;
}

// Button that runs while held (focus near/far).
function holdKey(label, onStart, onStop, title) {
  const b = key(label, { title });
  let held = false;
  const stop = () => { if (held) { held = false; b.classList.remove('on'); onStop(); } };
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); held = true; b.classList.add('on'); b.setPointerCapture(e.pointerId); onStart(); });
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointercancel', stop);
  b.addEventListener('lostpointercapture', stop);
  return b;
}

function presetGrid(cam) {
  const count = Math.min(cam.capabilities.ptz?.presets || 12, 16);
  const last = cam.state['/ptz/presets/last']?.preset;
  const storing = storeMode.has(cam.id);
  const press = (n) => {
    if (storing) {
      if (!confirm(`Store the current shot as preset ${n} on ${cam.name}?`)) return;
      storeMode.delete(cam.id);
      return api('POST', `/api/cameras/${cam.id}/control/ptz/presets/${n}/store`).then(() => rerenderStrip(cam.id)).catch((e) => alert(e.message));
    }
    if (tallyOf(cam) === 'Program' && !confirm(`${cam.name} is LIVE on program. Move it anyway?`)) return;
    api('POST', `/api/cameras/${cam.id}/control/ptz/presets/${n}/recall`).catch((e) => alert(e.message));
  };
  return $('div', { class: `presets ${storing ? 'storing' : ''}` },
    ...Array.from({ length: count }, (_, i) => i + 1).map((n) =>
      $('button', { class: `key preset ${n === last ? 'last' : ''}`, title: storing ? `Store preset ${n}` : `Recall preset ${n}`, onclick: () => press(n) }, String(n))));
}

// Read-only LCD that follows live camera state.
function readout(cam, c) {
  const lcd = $('div', { class: 'lcd' }, '—');
  const el = $('div', { class: 'stepper readout', 'data-path': c.path, 'data-key': c.key }, $('span', { class: 'lbl' }, c.label), lcd);
  el._ctl = c;
  el._set = (v) => { el._value = v; lcd.textContent = fmtNum(c, v); };
  el._set(valueOf(cam, c));
  return el;
}

function ptzStripEl(cam) {
  const tally = tallyOf(cam);
  const product = cam.capabilities['/system/product']?.productName;
  const number = [...cams.keys()].indexOf(cam.id) + 1;
  const af = !!cam.state['/lens/focus/auto']?.enabled;
  const power = cam.state['/ptz/power']?.on;
  const storing = storeMode.has(cam.id);
  const speed = ptzSpeed.get(cam.id) ?? 0.6;
  const kelvin = { ...C.kelvin, max: cam.capabilities['/video/whiteBalance/description']?.whiteBalance?.max ?? 8000 };

  return $('section', { class: `strip ptz ${tally !== 'None' ? tally : ''}${selectedCam === cam.id ? ' selected' : ''}`, 'data-id': cam.id },
    stripHead(cam, number, tally, product),
    statusRow(cam),

    previewEl(cam),
    atemRow(cam),
    menuPad(cam),

    // Pan/tilt joystick + zoom rocker
    $('div', { class: 'panel ptz-drive' },
      joystick(cam),
      zoomRocker(cam)),
    $('div', { class: 'panel ptz-info' },
      readout(cam, { ...C.zoom, fmt: (v) => `${Math.round(v * 100)}%` }),
      $('label', { class: 'speed' }, $('span', { class: 'lbl' }, `SPEED ${Math.round(speed * 100)}%`),
        $('input', { type: 'range', min: 0.1, max: 1, step: 0.05, value: speed, oninput: (e) => {
          ptzSpeed.set(cam.id, +e.target.value);
          localStorage.setItem('ptzSpeed', JSON.stringify([...ptzSpeed]));
          e.target.previousSibling.textContent = `SPEED ${Math.round(e.target.value * 100)}%`;
        } }))),

    // Focus
    $('div', { class: 'keys' },
      holdKey('NEAR', () => api('PUT', `/api/cameras/${cam.id}/control/ptz/focus`, { speed: -0.5 }), () => api('PUT', `/api/cameras/${cam.id}/control/ptz/focus`, { speed: 0 }), 'Hold to focus near'),
      holdKey('FAR', () => api('PUT', `/api/cameras/${cam.id}/control/ptz/focus`, { speed: 0.5 }), () => api('PUT', `/api/cameras/${cam.id}/control/ptz/focus`, { speed: 0 }), 'Hold to focus far'),
      key('AF', { cls: 'link', on: af, title: 'Continuous autofocus', onclick: () => command(cam.id, 'PUT', '/lens/focus/auto', { enabled: !af }) }),
      key('1-PUSH', { title: 'One-push autofocus', onclick: () => command(cam.id, 'PUT', '/lens/focus/doAutoFocus') })),

    // Presets
    $('div', { class: 'panel' },
      $('div', { class: 'lbl preset-title' }, storing ? 'TAP A PRESET TO STORE' : 'PRESETS'),
      presetGrid(cam),
      $('div', { class: 'keys', style: 'margin-top:6px' },
        key('STORE', { cls: 'rec', on: storing, title: 'Store mode: the next preset you tap saves the current shot', onclick: () => {
          storing ? storeMode.delete(cam.id) : storeMode.add(cam.id);
          rerenderStrip(cam.id);
        } }),
        key('HOME', { title: 'Go to home position', onclick: () => {
          if (tallyOf(cam) === 'Program' && !confirm(`${cam.name} is LIVE on program. Move it anyway?`)) return;
          command(cam.id, 'POST', '/ptz/home');
        } }))),

    // Colour
    $('div', { class: 'panel lcd-grid' },
      stepper(cam, kelvin),
      $('div', { class: 'stepper' }, $('span', { class: 'lbl' }, 'WHITE BAL'),
        key('AWB', { title: 'One-push white balance (point at something white first)', onclick: () => command(cam.id, 'PUT', '/video/whiteBalance/doAuto') }))),

    $('div', { class: 'keys' },
      key(power === false ? 'POWER ON' : 'STANDBY', { cls: 'wide', title: 'Camera power', onclick: () => {
        if (power !== false && !confirm(`Put ${cam.name} into standby?`)) return;
        command(cam.id, 'PUT', '/ptz/power', { on: power === false });
      } })));
}

events.addEventListener('library', (e) => refreshLibrary(JSON.parse(e.data).kind).then(renderLutPanel));
events.addEventListener('lut', (e) => refreshLuts(JSON.parse(e.data)));
refreshLibrary().then(() => refreshLuts());

// ---------- RED strip (KOMODO, KOMODO-X, V-RAPTOR over RCP2) ----------
function redStripEl(cam) {
  const tally = tallyOf(cam);
  const product = cam.capabilities['/system/product']?.productName;
  const number = [...cams.keys()].indexOf(cam.id) + 1;
  const rec = !!cam.state['/transports/0/record']?.recording;
  // Live text readouts (updated in place, so timecode ticks don't redraw the strip).
  const info = (label, path) => readout(cam, { path, key: 'text', label, fmt: (v) => v || '—' });
  const lut = (label, d) => {
    const path = `/monitoring/${d}/displayLUT`;
    if (!cam.state[path]) return null;
    const on = !!cam.state[path].enabled;
    return key(label, { cls: 'link', on, title: `${label}: camera LUT ${on ? 'on' : 'off'}`, onclick: () => command(cam.id, 'PUT', path, { enabled: !on }) });
  };
  const kelvin = { ...C.kelvin, min: 1700 };
  const tint = { ...C.tint, min: -100, max: 100 };

  return $('section', { class: `strip red ${tally !== 'None' ? tally : ''}${selectedCam === cam.id ? ' selected' : ''}`, 'data-id': cam.id },
    stripHead(cam, number, tally, product),
    statusRow(cam),

    previewEl(cam),
    atemRow(cam),
    menuPad(cam),

    // Record status: timecode and clip length, lit while recording
    $('div', { class: `panel red-rec ${rec ? 'on' : ''}` },
      $('div', { class: 'lbl' }, rec ? $('i', { class: 'rec-dot' }) : null, rec ? 'RECORDING' : 'STANDBY'),
      info('TIMECODE', '/red/timecode'),
      $('div', { class: 'red-meta' }, info('CLIP', '/red/clipDuration'), info('FPS', '/red/fps'), info('FORMAT', '/red/format'))),

    // Settings you can change
    $('div', { class: 'panel lcd-grid' },
      stepper(cam, C.iso), stepper(cam, kelvin), stepper(cam, tint), info('SHUTTER', '/red/shutter')),

    // Lens and look (read-only from the camera)
    $('div', { class: 'panel lcd-grid' },
      info('APERTURE', '/red/aperture'), info('ND', '/red/nd'), info('CODEC', '/red/codec'), info('LUT', '/red/lut')),

    $('div', { class: 'keys' },
      key(rec ? 'STOP' : 'REC', { cls: 'rec', on: rec, title: 'Record', onclick: () => command(cam.id, 'PUT', '/transports/0/record', { recording: !rec }) }),
      lut('LUT SDI1', 'MainSDI'),
      lut('LUT SDI2', 'SDI2')));
}

// ---------- Demo mode ----------
// Virtual demo previews: real Bethel Church production stills, graded live by CCU paint.
const BETHEL_STILLS = [
  '/assets/bethel/cam1-wide.jpg',
  '/assets/bethel/cam2-lead.jpg',
  '/assets/bethel/cam3-band.jpg',
  '/assets/bethel/cam4-vocals.jpg',
  '/assets/bethel/cam5-crowd.jpg',
  '/assets/bethel/cam6-stage.jpg',
];
const DEMO_IRIS_REF = 0.42;
const DEMO_ISO_REF = 800;
const DEMO_KELVIN_REF = 5600;

function loadStill(src) {
  const img = new Image();
  img.decoding = 'async';
  img.src = src;
  return img;
}

function channelValues(state, path, fallback) {
  const v = state?.[path] || {};
  return {
    r: v.red ?? fallback, g: v.green ?? fallback, b: v.blue ?? fallback, m: v.luma ?? fallback,
  };
}

function kelvinRgb(kelvin) {
  const t = Math.max(1000, Math.min(40000, kelvin)) / 100;
  let r, g, b;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * ((t - 60) ** -0.1332047592);
    g = 288.1221695283 * ((t - 60) ** -0.0755148492);
    b = 255;
  }
  return [clamp(r, 0, 255) / 255, clamp(g, 0, 255) / 255, clamp(b, 0, 255) / 255];
}

function demoGradeParams(cam) {
  const state = cam?.state || {};
  const iris = state['/lens/iris']?.normalised;
  const iso = state['/video/iso']?.iso;
  const kelvin = state['/video/whiteBalance']?.whiteBalance ?? DEMO_KELVIN_REF;
  const tint = state['/video/whiteBalanceTint']?.whiteBalanceTint ?? 0;
  const lift = channelValues(state, '/colorCorrection/lift', 0);
  const gamma = channelValues(state, '/colorCorrection/gamma', 0);
  const gain = channelValues(state, '/colorCorrection/gain', 1);
  const offset = channelValues(state, '/colorCorrection/offset', 0);
  const contrast = state['/colorCorrection/contrast']?.adjust ?? 1;
  const pivot = state['/colorCorrection/contrast']?.pivot ?? 0.5;
  const sat = state['/colorCorrection/color']?.saturation ?? 1;
  const hue = state['/colorCorrection/color']?.hue ?? 0;
  const exposure = (iris == null ? 1 : Math.max(0.02, iris / DEMO_IRIS_REF))
    * (iso == null ? 1 : Math.max(0.05, iso / DEMO_ISO_REF));
  // Camera white balance: lower Kelvin assumes tungsten and cools the preview.
  const src = kelvinRgb(kelvin);
  const ref = kelvinRgb(DEMO_KELVIN_REF);
  return {
    exposure,
    wbR: (ref[0] / Math.max(0.05, src[0])),
    wbG: (ref[1] / Math.max(0.05, src[1])),
    wbB: (ref[2] / Math.max(0.05, src[2])),
    tint,
    liftR: lift.r + lift.m, liftG: lift.g + lift.m, liftB: lift.b + lift.m,
    gammaR: gamma.r + gamma.m, gammaG: gamma.g + gamma.m, gammaB: gamma.b + gamma.m,
    gainR: gain.r * gain.m, gainG: gain.g * gain.m, gainB: gain.b * gain.m,
    offR: offset.r + offset.m, offG: offset.g + offset.m, offB: offset.b + offset.m,
    contrast, pivot, sat, hue,
  };
}

function gradeIsIdentity(p) {
  return Math.abs(p.exposure - 1) < 0.001
    && Math.abs(p.wbR - 1) < 0.01 && Math.abs(p.wbG - 1) < 0.01 && Math.abs(p.wbB - 1) < 0.01
    && p.tint === 0
    && p.liftR === 0 && p.liftG === 0 && p.liftB === 0
    && p.gammaR === 0 && p.gammaG === 0 && p.gammaB === 0
    && p.gainR === 1 && p.gainG === 1 && p.gainB === 1
    && p.offR === 0 && p.offG === 0 && p.offB === 0
    && p.contrast === 1 && p.sat === 1 && p.hue === 0;
}

function applyDemoGrade(imageData, p) {
  const d = imageData.data;
  const gR = 1 / Math.max(0.05, 1 + p.gammaR);
  const gG = 1 / Math.max(0.05, 1 + p.gammaG);
  const gB = 1 / Math.max(0.05, 1 + p.gammaB);
  const tintR = 1 + p.tint * 0.006;
  const tintG = 1 - p.tint * 0.008;
  const tintB = 1 + p.tint * 0.006;
  const hue = p.hue * Math.PI;
  const cosH = Math.cos(hue), sinH = Math.sin(hue);
  for (let i = 0; i < d.length; i += 4) {
    let r = (d[i] / 255) * p.exposure * p.wbR * tintR;
    let g = (d[i + 1] / 255) * p.exposure * p.wbG * tintG;
    let b = (d[i + 2] / 255) * p.exposure * p.wbB * tintB;
    r = (r + p.offR + p.liftR * (1 - r)) * p.gainR;
    g = (g + p.offG + p.liftG * (1 - g)) * p.gainG;
    b = (b + p.offB + p.liftB * (1 - b)) * p.gainB;
    r = r > 0 ? r ** gR : 0;
    g = g > 0 ? g ** gG : 0;
    b = b > 0 ? b ** gB : 0;
    r = (r - p.pivot) * p.contrast + p.pivot;
    g = (g - p.pivot) * p.contrast + p.pivot;
    b = (b - p.pivot) * p.contrast + p.pivot;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = y + (r - y) * p.sat;
    g = y + (g - y) * p.sat;
    b = y + (b - y) * p.sat;
    if (p.hue) {
      const nr = r * (0.213 + cosH * 0.787 - sinH * 0.213) + g * (0.715 - cosH * 0.715 - sinH * 0.715) + b * (0.072 - cosH * 0.072 + sinH * 0.928);
      const ng = r * (0.213 - cosH * 0.213 + sinH * 0.143) + g * (0.715 + cosH * 0.285 + sinH * 0.140) + b * (0.072 - cosH * 0.072 - sinH * 0.283);
      const nb = r * (0.213 - cosH * 0.213 - sinH * 0.787) + g * (0.715 - cosH * 0.715 + sinH * 0.715) + b * (0.072 + cosH * 0.928 + sinH * 0.072);
      r = nr; g = ng; b = nb;
    }
    d[i] = clamp(r, 0, 1) * 255;
    d[i + 1] = clamp(g, 0, 1) * 255;
    d[i + 2] = clamp(b, 0, 1) * 255;
  }
  return imageData;
}

let demoVideoWanted = new URLSearchParams(location.search).has('demo');
let demoVideoReady = false;
function startDemoVideo() {
  demoVideoWanted = true;
  if (demoVideoReady || !navigator.mediaDevices) return;
  demoVideoReady = true;
  const scenes = new Map();
  const stills = BETHEL_STILLS.map(loadStill);
  const camByLabel = (label) => [...cams.values()].find((c) => c.name === label);
  const scene = (label, i) => {
    if (scenes.has(label)) return scenes.get(label);
    const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
    // Browsers only produce stream frames from a canvas that is on the page; keep it tiny and invisible.
    c.style.cssText = 'position:fixed;right:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
    document.body.append(c);
    const g = c.getContext('2d', { willReadFrequently: true });
    const still = stills[i % stills.length];
    let cacheKey = '';
    let graded = null;
    const draw = () => {
      const cam = camByLabel(label);
      const bars = !!cam?.state['/camera/colorBars']?.enabled;
      const tally = cam ? tallyOf(cam) : 'None';
      g.filter = 'none';
      if (bars) {
        const cols = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'];
        cols.forEach((col, k) => { g.fillStyle = col; g.fillRect(k * (1280 / 7), 0, 1280 / 7 + 1, 720); });
        cacheKey = '';
      } else if (still.complete && still.naturalWidth) {
        const params = demoGradeParams(cam);
        const key = JSON.stringify(params);
        if (key !== cacheKey || !graded) {
          g.drawImage(still, 0, 0, 1280, 720);
          if (!gradeIsIdentity(params)) {
            graded = applyDemoGrade(g.getImageData(0, 0, 1280, 720), params);
            g.putImageData(graded, 0, 0);
          } else {
            graded = true;
          }
          cacheKey = key;
        } else if (graded !== true) {
          g.putImageData(graded, 0, 0);
        } else {
          g.drawImage(still, 0, 0, 1280, 720);
        }
      } else {
        g.fillStyle = '#0b0b0f';
        g.fillRect(0, 0, 1280, 720);
      }
      if (tally === 'Program') { g.fillStyle = '#ff5a5a'; g.fillRect(0, 0, 1280, 14); }
      if (tally === 'Preview') { g.fillStyle = '#3dce78'; g.fillRect(0, 0, 1280, 14); }
      g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(16, 18, 280, 40);
      g.fillStyle = '#fff'; g.font = '600 26px Geist, system-ui'; g.fillText(label, 28, 46);
    };
    setInterval(draw, 1000 / 25); draw();
    still.addEventListener('load', draw);
    const s = c.captureStream(25);
    scenes.set(label, s);
    return s;
  };
  const devices = () => [...cams.values()].map((c, i) => ({ kind: 'videoinput', deviceId: `demo-${c.id}`, label: c.name, groupId: '', _i: i }));
  navigator.mediaDevices.enumerateDevices = async () => devices();
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const id = constraints?.video?.deviceId?.exact;
    const d = devices().find((x) => x.deviceId === id) || devices()[0];
    return scene(d?.label || 'Camera', d?._i || 0);
  };
  const start = () => { video.enabled = true; refreshDevices(); };
  setTimeout(start, 200);
  if (new URLSearchParams(location.search).get('panel') === 'luts') setTimeout(() => document.getElementById('lut-btn').click(), 800);
}
if (demoVideoWanted) startDemoVideo();
fetch('/api/mode').then((r) => r.json()).then((m) => {
  const pill = document.getElementById('demo-pill');
  if (pill) pill.hidden = !m.demo;
  if (m.demo) startDemoVideo();
}).catch(() => {});

// ---------- Hardware panels (Panels button) ----------
let surf = { atemFollow: {}, tsl: [], skaarhoj: [], panels: [], lastCcu: [], profiles: [] };
const putSurf = (body) => api('PUT', '/api/surfaces', body).catch((e) => alert(e.message));

// Example SKAARHOJ mapping: camera select keys, PVW/PGM, REC, encoders for paint.
const SKAARHOJ_EXAMPLE = {
  1: 'select/1', 2: 'select/2', 3: 'select/3', 4: 'select/4', 5: 'select/5', 6: 'select/6',
  10: 'cam/sel/pvw', 11: 'cam/sel/pgm', 12: 'atem/cut', 13: 'cam/sel/rec/toggle',
  20: 'cam/sel/iso/{dir}', 21: 'cam/sel/wb/{dir}', 22: 'cam/sel/black/{dir}', 23: 'cam/sel/gain/{dir}',
  30: 'cam/sel/iris/{abs}', 40: 'cam/sel/awb', 41: 'cam/sel/af',
};

function renderPanelsPanel() {
  const panel = document.getElementById('panels-panel');
  if (panel.hidden) return;
  // Don't redraw while someone is typing a mapping or an address.
  if (panel.contains(document.activeElement) && /TEXTAREA|INPUT/.test(document.activeElement.tagName)) return;
  const row = (...kids) => $('div', { class: 'lut-row' }, ...kids);
  panel.replaceChildren(
    // Blackmagic ATEM camera panels
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'BLACKMAGIC ATEM CAMERA PANELS'),
      $('div', { class: 'dim' }, 'ATEM Camera Control Panel, Micro Camera Panel and ATEM Software Control talk to the ATEM. Cameras ticked here follow their moves over their own connection (IP, RED, PTZ, Bluetooth). Leave SDI-connected Blackmagic cameras unticked: the ATEM already controls them.'),
      ...[...cams.values()].map((cam) => row(
        $('span', { class: 'lut-cam' }, cam.name),
        $('span', { class: 'dim' }, cam.atemInput ? `ATEM input ${cam.atemInput}` : 'set an ATEM input on the strip first'),
        $('label', { class: 'chk' }, $('input', { type: 'checkbox', disabled: !cam.atemInput, checked: !!surf.atemFollow[cam.id],
          onchange: (e) => putSurf({ atemFollow: { [cam.id]: e.target.checked } }) }), 'Follow ATEM panel'))),
      surf.lastCcu.length ? $('div', { class: 'dim mono' }, 'Last from ATEM: ' + surf.lastCcu.slice(0, 4).map((c) => `in ${c.source} ${c.category}.${c.parameter}→${c.path || '–'}`).join('  ·  ')) : null),

    // SKAARHOJ
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'SKAARHOJ (RAW PANEL)'),
      $('div', { class: 'dim' }, 'Put the panel in Raw Panel mode. Map hardware component numbers (HWC) to actions: select/N, cam/sel/…, cam/2/…, atem/cut. Encoders: {dir}. Faders: {abs} (0–100). Press a key to see its number below.'),
      ...surf.skaarhoj.map((s, i) => {
        const st = surf.panels[i] || {};
        const ta = $('textarea', { rows: 6, cols: 60, spellcheck: false }, JSON.stringify(s.map || {}, null, 1));
        return $('div', { class: 'surf-card' },
          row($('span', { class: `dot ${st.connected ? 'on' : ''}` }), $('span', { class: 'lut-cam' }, s.host),
            $('span', { class: 'dim' }, [st.model, st.connected ? `selected CAM ${st.selected}` : 'not connected', st.error].filter(Boolean).join(' · ')),
            $('button', { class: 'x', title: 'Remove panel', onclick: () => confirm(`Remove ${s.host}?`) && putSurf({ skaarhoj: surf.skaarhoj.filter((_, j) => j !== i) }) }, icon('x'))),
          ta,
          row(
            $('button', { onclick: () => {
              let map;
              try { map = JSON.parse(ta.value); } catch { return alert('Mapping is not valid JSON'); }
              putSurf({ skaarhoj: surf.skaarhoj.map((x, j) => (j === i ? { ...x, map } : x)) });
            } }, 'Save mapping'),
            $('button', { onclick: () => { ta.value = JSON.stringify(SKAARHOJ_EXAMPLE, null, 1); } }, 'Load example'),
            $('span', { class: 'dim mono' }, (st.lastTriggers || []).slice(0, 4).map((t) => t.line).join('  ') || 'No triggers yet')));
      }),
      $('form', { class: 'lut-row', onsubmit: (e) => {
        e.preventDefault();
        const host = e.target.host.value.trim();
        putSurf({ skaarhoj: [...surf.skaarhoj, { host, map: SKAARHOJ_EXAMPLE }] }).then(() => e.target.reset());
      } }, $('input', { name: 'host', placeholder: 'Panel IP (port 9923)', required: true, size: 18 }), $('button', {}, 'Add SKAARHOJ panel'))),

    // TSL tally out (Cyanview, multiviewers)
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'TALLY OUT (TSL 3.1 UDP): CYANVIEW, MULTIVIEWERS, UMD'),
      ...surf.tsl.map((t, i) => row($('span', { class: 'lut-cam' }, t.host), $('span', { class: 'dim' }, `${t.profile} · address = ${t.addressBy === 'atem' ? 'ATEM input' : 'camera number'}`),
        $('button', { class: 'x', title: 'Remove tally target', onclick: () => putSurf({ tsl: surf.tsl.filter((_, j) => j !== i) }) }, icon('x')))),
      $('form', { class: 'lut-row', onsubmit: (e) => {
        e.preventDefault();
        const f = Object.fromEntries(new FormData(e.target));
        putSurf({ tsl: [...surf.tsl, f] }).then(() => e.target.reset());
      } },
        $('input', { name: 'host', placeholder: 'ip:port (e.g. RCP IP:4000)', required: true, size: 22 }),
        $('select', { name: 'profile' }, ...surf.profiles.map((p) => $('option', { value: p }, p === 'cyanview' ? 'Cyanview (green=tally 1, red=tally 2)' : 'Standard (red=tally 1, green=tally 2)'))),
        $('select', { name: 'addressBy' }, $('option', { value: 'panel' }, 'Address = camera number'), $('option', { value: 'atem' }, 'Address = ATEM input')),
        $('button', {}, 'Add tally target'))),

    // Browser-side: MIDI and gamepad
    $('div', { class: 'lut-section' },
      $('div', { class: 'lbl' }, 'MIDI CONTROLLERS (THIS BROWSER)'),
      row(
        key(midi.access ? 'MIDI ON' : 'ENABLE MIDI', { cls: 'link', on: !!midi.access, onclick: enableMidi }),
        key(midi.learn ? 'MOVE A CONTROL…' : 'LEARN', { cls: 'rec', on: !!midi.learn, disabled: !midi.access, onclick: startLearn,
          title: 'Click, move a knob/fader/button on the MIDI device, then click the panel control it should drive' }),
        $('span', { class: 'dim' }, midi.access ? `${midi.inputs.join(', ') || 'no MIDI devices'} · ${Object.keys(midi.bindings).length} mapped` : 'X-Touch Mini, nanoKONTROL, any class-compliant MIDI controller (Chrome/Edge)')),
      ...Object.entries(midi.bindings).map(([src, b]) => row($('span', { class: 'dim mono' }, src), $('span', { class: 'map-to' }, icon('arrow'), `${cams.get(b.camId)?.name || '?'} · ${b.label}`),
        $('button', { class: 'x', title: 'Remove MIDI mapping', onclick: () => { delete midi.bindings[src]; saveMidi(); renderPanelsPanel(); } }, icon('x')))),
      $('div', { class: 'lbl' }, 'GAMEPAD / JOYSTICK PTZ (THIS BROWSER)'),
      row(
        $('select', { onchange: (e) => { pad.camId = e.target.value; localStorage.setItem('padCam', pad.camId); } },
          $('option', { value: '' }, 'Gamepad off'),
          ...[...cams.values()].filter((c) => c.kind === 'ptz').map((c) => $('option', { value: c.id, selected: c.id === pad.camId }, c.name))),
        $('span', { class: 'dim' }, `${pad.name || 'Press a button on the gamepad to connect'} · left stick pan/tilt, right stick zoom, A/B/X/Y presets 1–4, LB/RB change camera`))));
}

async function refreshSurfaces(state) {
  surf = state || await api('GET', '/api/surfaces');
  renderPanelsPanel();
}
document.getElementById('panels-btn').addEventListener('click', () => {
  const p = document.getElementById('panels-panel');
  p.hidden = !p.hidden;
  document.getElementById('panels-btn').classList.toggle('on', !p.hidden);
  renderPanelsPanel();
});
events.addEventListener('surfaces', (e) => refreshSurfaces(JSON.parse(e.data)));
refreshSurfaces();

// ---------- MIDI (Web MIDI) with learn ----------
const midi = { access: null, inputs: [], learn: null, bindings: JSON.parse(localStorage.getItem('midiBindings') || '{}'), last: {} };
const saveMidi = () => localStorage.setItem('midiBindings', JSON.stringify(midi.bindings));

async function enableMidi() {
  if (!navigator.requestMIDIAccess) return alert('This browser has no Web MIDI. Use Chrome or Edge.');
  try {
    midi.access = await navigator.requestMIDIAccess();
    const hook = () => {
      midi.inputs = [];
      for (const input of midi.access.inputs.values()) { input.onmidimessage = onMidi; midi.inputs.push(input.name); }
      renderPanelsPanel();
    };
    midi.access.onstatechange = hook;
    hook();
  } catch (e) { alert(`MIDI not available: ${e.message}`); }
}

function startLearn() { midi.learn = { src: null }; renderPanelsPanel(); }

// Learn, step 2: the next click on a panel control becomes the target.
document.addEventListener('click', (e) => {
  if (!midi.learn?.src) return;
  const strip = e.target.closest('.strip');
  const ctlEl = e.target.closest('[data-path][data-key]');
  const btn = e.target.closest('button.key, .atem-row button, .stepper button:not(.sl)');
  if (!strip || (!ctlEl && !btn)) return;
  e.preventDefault(); e.stopPropagation();
  const camId = strip.dataset.id;
  const b = ctlEl && ctlEl._ctl && !btn
    ? { kind: 'ctl', camId, path: ctlEl.dataset.path, key: ctlEl.dataset.key, label: ctlEl._ctl.label }
    : { kind: 'button', camId, title: btn.title || '', text: btn.textContent, label: btn.title || btn.textContent };
  midi.bindings[midi.learn.src] = b;
  saveMidi();
  midi.learn = null;
  renderPanelsPanel();
}, true);

function onMidi(msg) {
  const [st, d1, d2 = 0] = msg.data;
  const type = st & 0xf0, ch = (st & 0x0f) + 1;
  const src = type === 0xb0 ? `CC ${ch}/${d1}` : type === 0x90 || type === 0x80 ? `NOTE ${ch}/${d1}` : null;
  if (!src) return;
  const on = type === 0x90 && d2 > 0;
  if (midi.learn && !midi.learn.src) {
    if (type === 0x80 || (type === 0x90 && !on)) return; // learn on press, not release
    midi.learn.src = src;
    document.querySelector('#panels-panel .key.rec')?.replaceChildren('NOW CLICK A CONTROL');
    return;
  }
  const b = midi.bindings[src];
  if (!b) return;
  const strip = document.querySelector(`.strip[data-id="${b.camId}"]`);
  if (!strip) return;
  if (b.kind === 'button') {
    if (type === 0xb0 ? d2 < 64 : !on) return; // press only
    const btn = [...strip.querySelectorAll('button')].find((x) => (b.title && x.title === b.title) || x.textContent === b.text);
    btn?.click();
    return;
  }
  const el = strip.querySelector(`[data-path="${b.path}"][data-key="${b.key}"]`);
  const c = el?._ctl;
  if (!c) return;
  if (c.list || el.classList.contains('stepper')) {
    // Steppers (ISO, shutter, WB): turning up/down steps through values.
    const prev = midi.last[src] ?? d2; midi.last[src] = d2;
    if (d2 === prev) return;
    el.querySelector(d2 > prev ? 'button[title$="up"]' : 'button[title$="down"]')?.click();
    return;
  }
  const v = c.min + (d2 / 127) * (c.max - c.min);
  el._set(v);
  throttled(b.camId, b.path, b.key, +v.toFixed(4));
}

// ---------- Gamepad / joystick PTZ ----------
const pad = { camId: localStorage.getItem('padCam') || '', name: '', last: { pan: 0, tilt: 0, zoom: 0 }, buttons: [] };
const dz = (v) => (Math.abs(v) < 0.12 ? 0 : (v - Math.sign(v) * 0.12) / 0.88);
function pollPad() {
  const gp = [...(navigator.getGamepads?.() || [])].find(Boolean);
  if (gp && pad.name !== gp.id) { pad.name = gp.id; renderPanelsPanel(); }
  if (gp && pad.camId && cams.has(pad.camId)) {
    const speed = ptzSpeed.get(pad.camId) ?? 0.6;
    const now = { pan: +(dz(gp.axes[0] || 0) * speed).toFixed(2), tilt: +(-dz(gp.axes[1] || 0) * speed).toFixed(2), zoom: +(-dz(gp.axes[3] || 0)).toFixed(2) };
    const moved = ['pan', 'tilt', 'zoom'].filter((k) => Math.abs(now[k] - pad.last[k]) >= 0.05 || (now[k] === 0 && pad.last[k] !== 0));
    if (moved.length) { sendMove(pad.camId, Object.fromEntries(moved.map((k) => [k, now[k]]))); moved.forEach((k) => { pad.last[k] = now[k]; }); }
    gp.buttons.forEach((b, i) => {
      if (b.pressed && !pad.buttons[i]) {
        if (i <= 3) api('POST', `/api/cameras/${pad.camId}/control/ptz/presets/${i + 1}/recall`).catch(() => {});
        if (i === 4 || i === 5) {
          const ptz = [...cams.values()].filter((c) => c.kind === 'ptz');
          const at = ptz.findIndex((c) => c.id === pad.camId);
          pad.camId = ptz[(at + (i === 5 ? 1 : -1) + ptz.length) % ptz.length]?.id || pad.camId;
          localStorage.setItem('padCam', pad.camId); renderPanelsPanel();
        }
      }
      pad.buttons[i] = b.pressed;
    });
  }
  requestAnimationFrame(pollPad);
}
window.addEventListener('gamepadconnected', () => renderPanelsPanel());
requestAnimationFrame(pollPad);
