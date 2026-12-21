// Hardware control surfaces:
//
//   ATEM camera panels  Blackmagic ATEM Camera Control Panel / Micro Camera Panel (and
//                       ATEM Software Control's camera page) talk to the ATEM. The ATEM
//                       broadcasts each change (CCdP); cameras set to "follow ATEM panel"
//                       get the same change, whatever brand or connection they use.
//   SKAARHOJ            Raw Panel ASCII over TCP (the panel is the server, port 9923).
//                       Buttons/encoders/faders run action strings (same as the Stream
//                       Deck API); LEDs and displays show tally, REC and values.
//   TSL 3.1 tally out   UDP tally for Cyanview RCPs, multiviewers and UMD systems.
//
// Settings live in settings.json under "surfaces".
import net from 'node:net';
import dgram from 'node:dgram';
import { toState, MAP } from './protocol/ccu.js';

const err = (status, message) => Object.assign(new Error(message), { status });

// ---------- ATEM camera-control follower ----------
// Turn one ATEM camera-control message into panel requests for a camera
// (white balance + tint arrive together, so this can be more than one).
export function ccuToRequests(msg) {
  const m = MAP.find((x) => x.category === msg.category && x.parameter === msg.parameter);
  if (!m) return [];
  if (m.action) return [{ method: 'PUT', path: m.path, body: undefined }];
  const delta = toState({ category: msg.category, parameter: msg.parameter, values: msg.values });
  return Object.entries(delta).map(([path, body]) => ({
    method: 'PUT', path, body: path === '/transports/0/record' ? { recording: body.recording } : body,
  }));
}

// ---------- TSL 3.1 ----------
// 18 bytes: 0x80 + address, control (bit0 tally1 … bit3 tally4, bits 4-5 brightness), 16 ASCII chars.
export function tsl31(address, { tally1, tally2, tally3, tally4 }, text = '') {
  const b = Buffer.alloc(18, 0x20);
  b[0] = 0x80 + (address & 0x7f);
  b[1] = (tally1 ? 1 : 0) | (tally2 ? 2 : 0) | (tally3 ? 4 : 0) | (tally4 ? 8 : 0) | (3 << 4);
  b.write(String(text).replace(/[^\x20-\x7e]/g, '').slice(0, 16), 2, 'ascii');
  return b;
}
// Which TSL bit means program/preview for each receiver.
export const TSL_PROFILES = {
  standard: { program: 'tally1', preview: 'tally2' },
  cyanview: { program: 'tally2', preview: 'tally1' }, // Cyanview: tally 1 = green, tally 2 = red
};

// ---------- SKAARHOJ Raw Panel (ASCII v1) ----------
export function parseRawPanel(line) {
  const m = line.trim().match(/^HWC#(\d+)(?:\.(\d+))?=(Down|Up|Enc:(-?\d+)|Abs:(-?\d+)|Speed:(-?\d+))$/);
  if (!m) return null;
  const [, id, edge, what, enc, abs, speed] = m;
  return {
    id: Number(id), edge: edge ? Number(edge) : null,
    kind: what === 'Down' ? 'down' : what === 'Up' ? 'up' : enc !== undefined ? 'enc' : abs !== undefined ? 'abs' : 'speed',
    value: Number(enc ?? abs ?? speed ?? 0),
  };
}
// LED colours: 128 + index, or 192 + 2-bit RGB (rrggbb).
const rgb2 = (r, g, b) => 192 + (r << 4) + (g << 2) + b;
export const SK_COLOR = { off: 0, red: rgb2(3, 0, 0), green: rgb2(0, 3, 0), amber: 128 + 8, white: rgb2(3, 3, 3), blue: rgb2(0, 2, 3) };

class SkaarhojPanel {
  constructor(cfg, deps) {
    Object.assign(this, { cfg, deps });
    this.connected = false;
    this.selected = cfg.selected || 1;
    this.model = null;
    this.lastTriggers = [];
    this.leds = new Map(); // id -> last sent "state|color"
    this.closed = false;
  }
  connect() {
    const [host, port] = this.cfg.host.split(':');
    const sock = net.createConnection({ host, port: Number(port) || 9923 });
    this.sock = sock;
    let rx = '';
    sock.setEncoding('ascii');
    sock.on('connect', () => { this.connected = true; this.leds.clear(); this.send('list'); this.feedback(); this.deps.notify(); });
    sock.on('data', (d) => {
      rx += d;
      let i;
      while ((i = rx.indexOf('\n')) >= 0) { this.onLine(rx.slice(0, i).trim()); rx = rx.slice(i + 1); }
    });
    sock.on('error', (e) => { this.error = e.message; });
    sock.on('close', () => {
      this.connected = false; this.deps.notify();
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 3000);
    });
  }
  close() { this.closed = true; clearTimeout(this.retry); this.sock?.destroy(); }
  send(line) { if (this.connected) this.sock.write(`${line}\n`); }

  onLine(line) {
    if (!line) return;
    if (line === 'ping') return this.send('ack');
    if (line.startsWith('_model=')) { this.model = line.slice(7); this.deps.notify(); return; }
    const t = parseRawPanel(line);
    if (!t) return;
    this.lastTriggers = [{ line, at: Date.now() }, ...this.lastTriggers].slice(0, 8);
    this.deps.notify();
    const key = t.edge != null ? `${t.id}.${t.edge}` : String(t.id);
    const action = this.cfg.map?.[key] ?? this.cfg.map?.[String(t.id)];
    if (!action || t.kind === 'up') return;
    let spec = action;
    let repeat = 1;
    if (t.kind === 'enc') { spec = spec.replace('{dir}', t.value > 0 ? 'up' : 'down'); repeat = Math.min(5, Math.abs(t.value)); }
    if (t.kind === 'abs') spec = spec.replace('{abs}', String(Math.round(t.value / 10))); // 0-1000 -> 0-100
    if (t.kind === 'speed') spec = spec.replace('{speed}', String(t.value / 500));
    const ctx = { selected: this.selected, select: (n) => { this.selected = n; this.feedback(); this.deps.notify(); } };
    (async () => { for (let r = 0; r < repeat; r++) await this.deps.perform(spec, ctx); })()
      .catch((e) => { this.error = e.message; this.deps.notify(); });
  }

  // Light buttons from the current state: tally on PVW/PGM/select keys, REC, selected camera.
  feedback() {
    if (!this.connected) return;
    for (const [key, action] of Object.entries(this.cfg.map || {})) {
      const id = key.split('.')[0];
      const [, , camSel, what] = `x/${action}`.split('/');
      let state = 0, color = SK_COLOR.off, text = null;
      const m = action.match(/^select\/(\d+)/);
      if (m) {
        const cam = this.deps.camAt(Number(m[1]));
        const tally = cam ? this.deps.tallyOf(cam) : 'None';
        state = 4;
        color = tally === 'Program' ? SK_COLOR.red : tally === 'Preview' ? SK_COLOR.green : Number(m[1]) === this.selected ? SK_COLOR.amber : SK_COLOR.white;
        if (Number(m[1]) !== this.selected && tally === 'None') state = 0;
        text = cam ? `|||CAM ${m[1]}|1|${cam.name.slice(0, 10)}|` : null;
      } else if (action.startsWith('cam/')) {
        const cam = camSel === 'sel' ? this.deps.camAt(this.selected) : this.deps.find(camSel);
        if (!cam) continue;
        const st = this.deps.status(cam);
        if (what === 'rec') { state = st.recording ? 4 : 0; color = SK_COLOR.red; }
        else if (what === 'pgm') { state = st.tally === 'Program' ? 4 : 0; color = SK_COLOR.red; }
        else if (what === 'pvw') { state = st.tally === 'Preview' ? 4 : 0; color = SK_COLOR.green; }
        else if (what === 'iso') text = `${st.iso ?? ''}|||ISO|1|`;
        else if (what === 'wb') text = `${st.whiteBalance ?? ''}|||WB K|1|`;
        else if (what === 'iris') text = `${st.iris != null ? Math.round(st.iris * 100) : ''}|||IRIS %|1|`;
        else continue;
      } else continue;
      const sig = `${state}|${color}|${text}`;
      if (this.leds.get(key) === sig) continue;
      this.leds.set(key, sig);
      this.send(`HWC#${id}=${state}`);
      if (color) this.send(`HWCc#${id}=${color}`);
      if (text != null) this.send(`HWCt#${id}=${text}`);
    }
  }
  status() {
    return { host: this.cfg.host, connected: this.connected, model: this.model, selected: this.selected, lastTriggers: this.lastTriggers, error: this.error };
  }
}

// ---------- the surfaces manager ----------
export function createSurfaces({ settings, saveSettings, registry, atem, actions, tallyOf, broadcast }) {
  const cfg = (settings.surfaces ??= { atemFollow: {}, tsl: [], skaarhoj: [] });
  cfg.atemFollow ??= {}; cfg.tsl ??= []; cfg.skaarhoj ??= [];
  const deps = {
    perform: (spec, ctx) => actions.perform(spec, ctx),
    find: (sel) => actions.find(String(sel)),
    camAt: (n) => [...registry.cameras.values()][n - 1],
    status: (cam) => actions.status(cam),
    tallyOf,
    notify: () => broadcast('surfaces', snapshot()),
  };
  let panels = [];
  const lastCcu = []; // recent ATEM camera-control messages, for the UI

  // ATEM follower. Ignore the burst of CCdP the ATEM sends right after connecting.
  let quietUntil = 0;
  atem.on('change', (s) => { if (!s.connected) quietUntil = Date.now() + 4000; });
  atem.on('ccu', async (msg) => {
    if (Date.now() < quietUntil) return;
    const reqs = ccuToRequests(msg);
    lastCcu.unshift({ ...msg, path: reqs.map((r) => r.path).join(' + ') || null, at: Date.now() });
    lastCcu.length = Math.min(lastCcu.length, 8);
    if (!reqs.length) return deps.notify();
    for (const cam of registry.cameras.values()) {
      if (cam.atemInput !== msg.source || !cfg.atemFollow[cam.id]) continue;
      for (const r of reqs) cam.request(r.method, r.path, r.body).catch(() => {});
    }
    deps.notify();
  });

  // TSL tally out, re-sent every second so receivers that start later catch up.
  const udp = dgram.createSocket('udp4');
  const sendTsl = () => {
    if (!cfg.tsl.length) return;
    const cams = [...registry.cameras.values()];
    for (const t of cfg.tsl) {
      const profile = TSL_PROFILES[t.profile] || TSL_PROFILES.standard;
      cams.forEach((cam, i) => {
        const tally = tallyOf(cam);
        const bits = { tally1: false, tally2: false, tally3: false, tally4: false };
        if (tally === 'Program') bits[profile.program] = true;
        if (tally === 'Preview') bits[profile.preview] = true;
        const address = t.addressBy === 'atem' ? cam.atemInput || 0 : i + 1;
        if (!address) return;
        const [host, port] = t.host.split(':');
        udp.send(tsl31(address, bits, cam.name), Number(port) || 4000, host);
      });
    }
  };
  const tslTimer = setInterval(sendTsl, 1000); tslTimer.unref();

  function startPanels() {
    panels.forEach((p) => p.close());
    panels = cfg.skaarhoj.map((c) => { const p = new SkaarhojPanel(c, deps); p.connect(); return p; });
  }
  startPanels();
  // Keep panel LEDs/displays current.
  const refresh = () => { panels.forEach((p) => p.feedback()); sendTsl(); };
  registry.on('change', ({ state }) => { if (state) refresh(); });
  atem.on('change', refresh);

  const snapshot = () => ({
    atemFollow: cfg.atemFollow, tsl: cfg.tsl, skaarhoj: cfg.skaarhoj,
    panels: panels.map((p) => p.status()), lastCcu,
    profiles: Object.keys(TSL_PROFILES),
  });

  const readJson = async (req) => { let raw = ''; for await (const c of req) raw += c; return raw ? JSON.parse(raw) : {}; };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const HOST = /^[A-Za-z0-9.\-]+(:\d{1,5})?$/;

  async function handle(req, res, p) {
    if (p === '/api/surfaces' && req.method === 'GET') return json(res, 200, snapshot()), true;
    if (p === '/api/surfaces' && req.method === 'PUT') {
      const b = await readJson(req);
      if (b.atemFollow) {
        for (const [id, on] of Object.entries(b.atemFollow)) if (registry.cameras.has(id)) cfg.atemFollow[id] = !!on;
      }
      if (b.tsl) {
        if (!Array.isArray(b.tsl) || b.tsl.some((t) => !HOST.test(t.host || '') || (t.profile && !TSL_PROFILES[t.profile]))) throw err(400, 'tsl: [{ host: "ip:port", profile, addressBy }]');
        cfg.tsl = b.tsl.map((t) => ({ host: t.host, profile: t.profile || 'standard', addressBy: t.addressBy === 'atem' ? 'atem' : 'panel' }));
      }
      if (b.skaarhoj) {
        if (!Array.isArray(b.skaarhoj) || b.skaarhoj.some((s) => !HOST.test(s.host || '') || (s.map && typeof s.map !== 'object'))) throw err(400, 'skaarhoj: [{ host: "ip[:port]", map: { "12": "select/1" } }]');
        cfg.skaarhoj = b.skaarhoj.map((s) => ({
          host: s.host,
          map: Object.fromEntries(Object.entries(s.map || {}).filter(([k, v]) => /^\d+(\.\d+)?$/.test(k) && typeof v === 'string' && v.length < 120)),
        }));
        startPanels();
      }
      saveSettings();
      deps.notify();
      refresh();
      return json(res, 200, snapshot()), true;
    }
    return false;
  }

  handle.close = () => {
    clearInterval(tslTimer);
    panels.forEach((p) => p.close());
    panels = [];
    try { udp.close(); } catch { /* already closed */ }
  };
  return handle;
}
