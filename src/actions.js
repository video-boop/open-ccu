// Button-friendly actions for Stream Deck / Bitfocus Companion / any HTTP client.
// One short POST per button press, cameras addressed by panel number, id or name:
//
//   POST /api/cam/{camera}/{action}[/{arg}]    e.g. /api/cam/2/rec/toggle, /api/cam/Pulpit/preset/3
//   POST /api/cam/all/{action}                 same action on every camera (rec, bars, awb, look)
//   GET  /api/status                           JSON for feedback (tally, REC, ISO…)
//   GET  /api/cam/{camera}/status              one camera
//
// See docs/STREAMDECK.md for the full list.
const err = (status, message) => Object.assign(new Error(message), { status });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const PAN = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0], upleft: [-1, 1], upright: [1, 1], downleft: [-1, -1], downright: [1, -1] };
const OUTPUTS = { lcd: 'LCD', sdi: 'MainSDI', sdi2: 'SDI2', hdmi: 'HDMI', usb: 'FrontUSBC', vf: 'ViewFinder', stream: 'Stream' };

export function createActions(registry, atem, tallyOf) {
  const list = () => [...registry.cameras.values()];

  function find(sel) {
    const cams = list();
    const s = decodeURIComponent(sel).toLowerCase();
    if (/^\d+$/.test(s)) return cams[Number(s) - 1] || null;
    return cams.find((c) => c.id === s) || cams.find((c) => c.name.toLowerCase() === s) || null;
  }

  const get = (cam, path, key) => cam.state[path]?.[key];
  const put = (cam, path, body) => cam.request('PUT', path, body);

  // Step through the camera's list of allowed values (ISO, shutter).
  function stepList(cam, listPath, listKey, valuePath, key, dir) {
    const values = cam.capabilities[listPath]?.[listKey];
    if (!values?.length) throw err(501, `${cam.name} has no ${key} list`);
    const v = get(cam, valuePath, key);
    const i = values.indexOf(v);
    const idx = i >= 0 ? i + dir : dir > 0 ? values.findIndex((x) => x > v) : values.findLastIndex((x) => x < v);
    return put(cam, valuePath, { [key]: values[clamp(idx < 0 ? (dir > 0 ? values.length - 1 : 0) : idx, 0, values.length - 1)] });
  }
  const nudge = (cam, path, key, step, lo, hi, fallback) =>
    put(cam, path, { [key]: +clamp((get(cam, path, key) ?? fallback) + step, lo, hi).toFixed(4) });
  const dirOf = (arg) => {
    if (arg === 'up' || arg === 'in' || arg === 'plus') return 1;
    if (arg === 'down' || arg === 'out' || arg === 'minus') return -1;
    throw err(400, 'Use up or down');
  };
  const toggle = (arg, current) => (arg === 'on' || arg === 'start' ? true : arg === 'off' || arg === 'stop' ? false : !current);

  async function run(cam, action, args, query) {
    const [a1, a2] = args;
    switch (action) {
      case 'rec': return put(cam, '/transports/0/record', { recording: toggle(a1, get(cam, '/transports/0/record', 'recording')) });
      case 'bars': return put(cam, '/camera/colorBars', { enabled: toggle(a1, get(cam, '/camera/colorBars', 'enabled')) });
      case 'awb': return put(cam, '/video/whiteBalance/doAuto');
      case 'af': return cam.request('PUT', '/lens/focus/doAutoFocus');
      case 'iso': return stepList(cam, '/video/supportedISOs', 'supportedISOs', '/video/iso', 'iso', dirOf(a1));
      case 'shutter': return stepList(cam, '/video/supportedShutters', 'shutterAngles', '/video/shutter', 'shutterAngle', dirOf(a1));
      case 'wb': return nudge(cam, '/video/whiteBalance', 'whiteBalance', dirOf(a1) * (Number(query.get('step')) || 100), 2500, 10000, 5600);
      case 'tint': return nudge(cam, '/video/whiteBalanceTint', 'whiteBalanceTint', dirOf(a1) * (Number(query.get('step')) || 1), -50, 50, 0);
      case 'iris':
        if (/^\d+(\.\d+)?$/.test(a1)) return put(cam, '/lens/iris', { normalised: clamp(Number(a1) / 100, 0, 1) });
        return nudge(cam, '/lens/iris', 'normalised', dirOf(a1) * (Number(query.get('step')) || 0.05), 0, 1, 0.5);
      case 'black': return nudge(cam, '/colorCorrection/lift', 'luma', dirOf(a1) * (Number(query.get('step')) || 0.02), -2, 2, 0);
      case 'gain': return nudge(cam, '/colorCorrection/gain', 'luma', dirOf(a1) * (Number(query.get('step')) || 0.05), 0, 16, 1);
      case 'pvw': if (!cam.atemInput) throw err(409, `${cam.name} has no ATEM input set`); return atem.setPreview(cam.atemInput);
      case 'pgm': if (!cam.atemInput) throw err(409, `${cam.name} has no ATEM input set`); return atem.setProgram(cam.atemInput);
      case 'preset': {
        const n = Number(a1);
        if (!Number.isInteger(n)) throw err(400, 'Preset number required');
        if (a2 === 'store') return cam.request('POST', `/ptz/presets/${n}/store`);
        if (query.get('live') !== 'ok' && tallyOf(cam) === 'Program') throw err(409, `${cam.name} is live on program (add ?live=ok to move anyway)`);
        return cam.request('POST', `/ptz/presets/${n}/recall`);
      }
      case 'ptz': {
        if (a1 === 'stop') return cam.request('PUT', '/ptz/move', { pan: 0, tilt: 0 });
        const d = PAN[a1];
        if (!d) throw err(400, `Direction: ${Object.keys(PAN).join(', ')}, stop`);
        const speed = clamp(Number(query.get('speed')) || 0.5, 0.05, 1);
        return cam.request('PUT', '/ptz/move', { pan: d[0] * speed, tilt: d[1] * speed });
      }
      case 'zoom': {
        if (a1 === 'stop') return cam.request('PUT', '/ptz/move', { zoom: 0 });
        const speed = clamp(Number(query.get('speed')) || 0.5, 0.05, 1);
        return cam.request('PUT', '/ptz/move', { zoom: dirOf(a1) * speed });
      }
      case 'home':
        if (query.get('live') !== 'ok' && tallyOf(cam) === 'Program') throw err(409, `${cam.name} is live on program (add ?live=ok to move anyway)`);
        return cam.request('POST', '/ptz/home');
      case 'look': {
        if (!a1) throw err(400, 'Preset name required');
        const name = /\.cset$/i.test(a1) ? a1 : `${a1}.cset`;
        return cam.request('PUT', '/presets/active', { preset: name });
      }
      case 'lut': {
        const out = OUTPUTS[(a1 || '').toLowerCase()];
        if (!out) throw err(400, `Output: ${Object.keys(OUTPUTS).join(', ')}`);
        const path = `/monitoring/${out}/displayLUT`;
        return put(cam, path, { enabled: toggle(a2, get(cam, path, 'enabled')) });
      }
      default: throw err(404, `Unknown action "${action}". See docs/STREAMDECK.md`);
    }
  }

  const ALL_OK = new Set(['rec', 'bars', 'awb', 'look', 'lut']);

  function status(cam, n) {
    const s = (p, k) => cam.state[p]?.[k] ?? null;
    return {
      n, id: cam.id, name: cam.name, type: cam.type, connected: cam.connected,
      tally: tallyOf(cam), atemInput: cam.atemInput ?? null,
      recording: s('/transports/0/record', 'recording'),
      iso: s('/video/iso', 'iso'), shutter: s('/video/shutter', 'shutterAngle') != null ? s('/video/shutter', 'shutterAngle') / 100 : null,
      whiteBalance: s('/video/whiteBalance', 'whiteBalance'), iris: s('/lens/iris', 'normalised'),
      zoom: s('/lens/zoom', 'normalised'), look: s('/presets/active', 'preset'),
    };
  }

  // Returns true when handled.
  async function handle(req, res, url) {
    const p = url.pathname;
    const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (p === '/api/status' && req.method === 'GET') {
      const { program, preview, connected } = atem.status();
      return json(200, { atem: { connected, program, preview }, cameras: list().map((c, i) => status(c, i + 1)) }), true;
    }
    const m = p.match(/^\/api\/cam\/([^/]+)\/([a-z]+)((?:\/[^/]+){0,2})$/);
    if (!m) return false;
    const [, sel, action, rest] = m;
    const args = rest.split('/').filter(Boolean).map(decodeURIComponent);
    if (action === 'status' && req.method === 'GET') {
      const cam = find(sel);
      if (!cam) throw err(404, `No camera "${decodeURIComponent(sel)}"`);
      return json(200, status(cam, list().indexOf(cam) + 1)), true;
    }
    if (req.method !== 'POST') throw err(405, 'Use POST for actions');
    if (sel === 'all') {
      if (!ALL_OK.has(action)) throw err(400, `"all" works with: ${[...ALL_OK].join(', ')}`);
      const cams = list().filter((c) => c.connected);
      const results = await Promise.allSettled(cams.map((c) => run(c, action, args, url.searchParams)));
      const out = { ok: [], skipped: [], failed: [] };
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') out.ok.push(cams[i].name);
        else if (r.reason.status === 501) out.skipped.push(cams[i].name); // camera can't do this (e.g. PTZ has no record)
        else out.failed.push(`${cams[i].name}: ${r.reason.message}`);
      });
      return json(out.failed.length ? 207 : 200, out), true;
    }
    const cam = find(sel);
    if (!cam) throw err(404, `No camera "${decodeURIComponent(sel)}"`);
    await run(cam, action, args, url.searchParams);
    return json(200, { ok: true, camera: cam.name, action: [action, ...args].join('/') }), true;
  };

  // Run an action string from a hardware panel mapping, e.g. "cam/2/iso/up",
  // "cam/sel/black/down?step=0.01", "atem/cut", "select/3". "sel" means the
  // camera currently selected on that panel.
  handle.perform = async (spec, ctx = {}) => {
    const [pathPart, qs] = String(spec).split('?');
    const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
    const query = new URLSearchParams(qs || '');
    if (parts[0] === 'select') return ctx.select?.(Number(parts[1]));
    if (parts[0] === 'atem') {
      const a = parts[1];
      if (a === 'cut') return atem.cut();
      if (a === 'auto') return atem.auto();
      if (a === 'pvw' || a === 'pgm') return a === 'pvw' ? atem.setPreview(Number(parts[2])) : atem.setProgram(Number(parts[2]));
      throw err(400, `Unknown ATEM action ${a}`);
    }
    if (parts[0] !== 'cam') throw err(400, `Unknown action "${spec}"`);
    const sel = parts[1] === 'sel' ? String(ctx.selected ?? '') : parts[1];
    if (sel === 'all') {
      const cams = list().filter((c) => c.connected);
      return Promise.allSettled(cams.map((c) => run(c, parts[2], parts.slice(3), query)));
    }
    const cam = find(sel);
    if (!cam) throw err(404, `No camera "${sel}"`);
    return run(cam, parts[2], parts.slice(3), query);
  };
  handle.find = find;
  handle.status = (cam) => status(cam, list().indexOf(cam) + 1);
  return handle;
}
