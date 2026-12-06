// LUT routing: a GLOBAL (master) layer and a per-camera layer.
//
//   global:  one LUT for the whole show, applied on a master device (ColorBox,
//            HyperDeck) and optionally shown on every preview.
//   cameras: each camera's own LUT, applied in the panel preview only, or on a
//            LUT device in that camera's path (e.g. a ColorBox per input).
//
// Saved in luts.json next to server.js.
//
//   GET    /api/lut                         routing + devices + device status
//   PUT    /api/lut/global                  { device, lut, enabled, showInPreview }
//   PUT    /api/lut/camera/:id              { target: 'preview'|'device', device, lut, enabled }
//   POST   /api/lut/devices                 { name, type, host, uploadSlot }
//   DELETE /api/lut/devices/:id
//   POST   /api/lut/devices/:id/refresh
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { LUT_DEVICE_TYPES } from './lutdevices.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const LUT_NAME = /^[\w\- ().]{1,80}\.cube$/i;

export function createLutRouting(root, registry, onChange) {
  const file = join(root, 'luts.json');
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  data.global ??= { device: null, lut: null, enabled: false, showInPreview: true };
  data.cameras ??= {};
  data.devices ??= [];
  const status = {}; // deviceId -> last status or error
  const save = () => writeFileSync(file, JSON.stringify(data, null, 2));
  const snapshot = () => ({ ...data, status, types: Object.fromEntries(Object.entries(LUT_DEVICE_TYPES).map(([k, v]) => [k, v.label])) });
  const notify = () => onChange(snapshot());

  const device = (id) => {
    const cfg = data.devices.find((d) => d.id === id);
    if (!cfg) throw err(404, 'No such LUT device');
    return LUT_DEVICE_TYPES[cfg.type].create(cfg, root);
  };
  async function refresh(id) {
    try { status[id] = await device(id).status(); } catch (e) { status[id] = { online: false, error: e.message }; }
  }
  async function push(id, layer) {
    if (!id) return;
    try { status[id] = await device(id).apply(layer); } catch (e) { status[id] = { online: false, error: e.message }; throw e; }
  }
  // A LUT device applies one LUT, so it can serve the global layer or one camera, not both.
  function checkFree(id, owner) {
    if (!id) return;
    if (owner !== 'global' && data.global.device === id) throw err(409, 'That device is already the global/master LUT device');
    for (const [camId, c] of Object.entries(data.cameras)) {
      if (camId !== owner && c.target === 'device' && c.device === id) {
        throw err(409, `That device is already used by ${registry.cameras.get(camId)?.name || 'another camera'}`);
      }
    }
  }
  const checkLut = (lut) => { if (lut != null && !LUT_NAME.test(lut)) throw err(400, 'Unknown LUT name'); return lut ?? null; };

  // Forget routing for cameras that were removed from the panel.
  registry.on('list', () => {
    let changed = false;
    for (const id of Object.keys(data.cameras)) if (!registry.cameras.has(id)) { delete data.cameras[id]; changed = true; }
    if (changed) { save(); notify(); }
  });

  // Refresh device status now and every 15 s.
  const refreshAll = () => Promise.all(data.devices.map((d) => refresh(d.id))).then(notify);
  refreshAll();
  setInterval(refreshAll, 15000).unref();

  async function readJson(req) { let raw = ''; for await (const c of req) raw += c; return raw ? JSON.parse(raw) : {}; }
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };

  return async function handle(req, res, p) {
    if (!p.startsWith('/api/lut')) return false;
    let m;
    if (p === '/api/lut' && req.method === 'GET') return json(res, 200, snapshot()), true;

    if (p === '/api/lut/global' && req.method === 'PUT') {
      const b = await readJson(req);
      const g = data.global;
      const prevDevice = g.device;
      // Validate everything before changing anything.
      if ('device' in b) { if (b.device && !data.devices.some((d) => d.id === b.device)) throw err(404, 'No such LUT device'); checkFree(b.device, 'global'); }
      const lut = 'lut' in b ? checkLut(b.lut) : g.lut;
      if ('device' in b) g.device = b.device || null;
      g.lut = lut;
      if ('enabled' in b) g.enabled = !!b.enabled;
      if ('showInPreview' in b) g.showInPreview = !!b.showInPreview;
      save();
      let pushError = null;
      if (prevDevice && prevDevice !== g.device) await push(prevDevice, { lut: null, enabled: false }).catch(() => {});
      await push(g.device, g).catch((e) => { pushError = e.message; });
      notify();
      return json(res, pushError ? 502 : 200, pushError ? { error: pushError } : snapshot()), true;
    }

    if ((m = p.match(/^\/api\/lut\/camera\/([\w-]+)$/)) && req.method === 'PUT') {
      if (!registry.cameras.has(m[1])) throw err(404, 'No such camera');
      const b = await readJson(req);
      const old = data.cameras[m[1]] || { target: 'preview', device: null, lut: null, enabled: true };
      const prevDevice = old.target === 'device' ? old.device : null;
      // Build the new settings and validate them before saving anything.
      const c = { ...old };
      if ('target' in b) { if (!['preview', 'device'].includes(b.target)) throw err(400, 'target: preview or device'); c.target = b.target; }
      if ('device' in b) { if (b.device && !data.devices.some((d) => d.id === b.device)) throw err(404, 'No such LUT device'); c.device = b.device || null; }
      if ('lut' in b) c.lut = checkLut(b.lut);
      if ('enabled' in b) c.enabled = !!b.enabled;
      if (c.target === 'device') { if (!c.device) throw err(400, 'Pick a LUT device'); checkFree(c.device, m[1]); }
      data.cameras[m[1]] = c;
      save();
      let pushError = null;
      const nowDevice = c.target === 'device' ? c.device : null;
      if (prevDevice && prevDevice !== nowDevice) await push(prevDevice, { lut: null, enabled: false }).catch(() => {});
      if (nowDevice) await push(nowDevice, c).catch((e) => { pushError = e.message; });
      notify();
      return json(res, pushError ? 502 : 200, pushError ? { error: pushError } : snapshot()), true;
    }

    if (p === '/api/lut/devices' && req.method === 'POST') {
      const b = await readJson(req);
      if (!LUT_DEVICE_TYPES[b.type]) throw err(400, `type: ${Object.keys(LUT_DEVICE_TYPES).join(', ')}`);
      if (!/^[A-Za-z0-9.\-:]+$/.test(b.host || '')) throw err(400, 'Invalid host');
      const d = { id: randomUUID().slice(0, 8), name: String(b.name || b.host).slice(0, 40), type: b.type, host: b.host };
      if (Number.isInteger(b.uploadSlot)) d.uploadSlot = b.uploadSlot;
      data.devices.push(d);
      save();
      await refresh(d.id);
      notify();
      return json(res, 201, d), true;
    }
    if ((m = p.match(/^\/api\/lut\/devices\/([\w-]+)(\/refresh)?$/))) {
      if (m[2] && req.method === 'POST') { await refresh(m[1]); notify(); return json(res, 200, status[m[1]]), true; }
      if (!m[2] && req.method === 'DELETE') {
        data.devices = data.devices.filter((d) => d.id !== m[1]);
        if (data.global.device === m[1]) data.global.device = null;
        for (const c of Object.values(data.cameras)) if (c.device === m[1]) c.device = null;
        delete status[m[1]];
        save();
        notify();
        return json(res, 204), true;
      }
    }
    return false;
  };
}
