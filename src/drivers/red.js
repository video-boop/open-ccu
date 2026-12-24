// Driver for RED DSMC3 cameras (KOMODO, KOMODO-X, V-RAPTOR, V-RAPTOR XL) over RCP2:
// JSON messages on a WebSocket at ws://<camera>:9998.
//
// Protocol behaviour (handshake, session keep-alive, parameter names, value
// encodings) as implemented in Bitfocus' MIT-licensed companion-module-red-rcp2.
// RED's own RCP2 documents are available from RED under their terms; this driver
// does not use them. Items marked UNVERIFIED have not been tried on a camera.
import { EventEmitter } from 'node:events';

const PORT = 9998;

// RCP2 parameters we follow, and how they map to the panel's canonical paths.
// read(v, str, raw) -> panel value object; write(body) -> RCP2 value.
const PARAMS = {
  RECORD_STATE: { path: '/transports/0/record', read: (v) => ({ recording: v === 1 || v === 3, state: v }),
    write: (b) => (b.recording ? 1 : 0) },                    // set: 1 start, 0 stop, 2 toggle
  ISO: { path: '/video/iso', read: (v) => ({ iso: v }), write: (b) => b.iso },
  COLOR_TEMPERATURE: { path: '/video/whiteBalance', read: (v) => ({ whiteBalance: v }), write: (b) => b.whiteBalance },
  TINT: { path: '/video/whiteBalanceTint', scaled: true, read: (v) => ({ whiteBalanceTint: v }), write: (b) => b.whiteBalanceTint }, // UNVERIFIED scale
  EXPOSURE_DISPLAY: { path: '/red/shutter', text: true },
  APERTURE: { path: '/red/aperture', scaled: true, text: true },
  ND: { path: '/red/nd', text: true },
  SENSOR_FRAME_RATE: { path: '/red/fps', text: true },
  RECORD_FORMAT: { path: '/red/format', text: true },
  RECORD_CODEC: { path: '/red/codec', text: true },
  TIMECODE: { path: '/red/timecode', text: true },
  CLIP_DURATION: { path: '/red/clipDuration', text: true },
  MEDIA_REMAINING: { path: '/red/media', text: true },        // UNVERIFIED name
  ENABLE_CAMERA_LUT_SDI_1: { path: '/monitoring/MainSDI/displayLUT', read: (v) => ({ enabled: v === 1 }), write: (b) => (b.enabled ? 1 : 0) },
  ENABLE_CAMERA_LUT_SDI_2: { path: '/monitoring/SDI2/displayLUT', read: (v) => ({ enabled: v === 1 }), write: (b) => (b.enabled ? 1 : 0) },
  APPLIED_CAMERA_LUT: { path: '/red/lut', text: true },
  EXTERNAL_TALLY_STATE: { path: '/camera/tallyStatus', read: (v) => ({ status: ['None', 'Program', 'Preview', 'None'][v] ?? 'None' }),
    write: (b) => ({ Program: 1, Preview: 2 }[b.status] ?? 0) },
};
const BY_PATH = Object.fromEntries(Object.entries(PARAMS).filter(([, p]) => p.write).map(([id, p]) => [p.path, id]));
const RED = 12517376, GREEN = 48896; // tally colours as RCP2 integers

// ISO steps RED offers (from the Bitfocus module's list).
const ISOS = [100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1280, 1600, 2000, 2560, 3200, 4000, 5120, 6400, 8000, 10240, 12800, 16000, 20480, 25600];

export class RedCamera extends EventEmitter {
  static MENU = { supported: false, reason: 'RED RCP2 does not expose the camera menu to remote panels' };

  constructor({ id, name, host }) {
    super();
    Object.assign(this, { id, name, host, type: 'red', connected: false, error: null });
    this.state = {};
    this.divider = {};   // RCP2 id -> divider from edit_info (fixed-point values)
    this.capabilities = {
      '/system/product': { productName: 'RED camera' },
      '/video/supportedISOs': { supportedISOs: ISOS },
      '/video/whiteBalance/description': { whiteBalance: { min: 1700, max: 10000 } },
      '/video/whiteBalanceTint/description': { whiteBalanceTint: { min: -100, max: 100 } },
    };
    this.closed = false;
    this.tallyColoursSet = false;
  }

  send(msg) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  connect() {
    this.closed = false;
    const target = this.host.includes(':') ? this.host : `${this.host}:${PORT}`;
    const ws = new WebSocket(`ws://${target}`);
    this.ws = ws;
    ws.onopen = () => {
      // Handshake: announce the client first; the camera waits for it.
      this.send({ type: 'rcp_config', strings_decoded: 1, json_minified: 1, include_cacheable_flags: 0, encoding_type: 'legacy',
        client: { name: 'Open CCU', version: '0.1' } });
      this.send({ type: 'rcp_get_types' });
      this.send({ type: 'rcp_get', id: 'CAMERA_INFO' });
      for (const id of Object.keys(PARAMS)) {
        this.send({ type: 'rcp_subscribe', id, on_off: true });
        this.send({ type: 'rcp_get', id });
      }
      this.setError(null);
      this.setConnected(true);
    };
    ws.onmessage = (e) => { try { this.onMessage(JSON.parse(e.data)); } catch { /* ignore malformed */ } };
    ws.onerror = () => this.setError(`Can't reach ${target}. Is the camera on the network?`);
    ws.onclose = () => {
      this.setConnected(false);
      this.tallyColoursSet = false;
      if (!this.closed) this.retryTimer = setTimeout(() => this.connect(), 3000);
    };
  }

  onMessage(msg) {
    // Keep-alive: the camera drops clients that don't echo the session data.
    if (msg.type === 'rcp_session') {
      if (msg.status === 'open' && msg.data !== undefined) this.send({ type: 'rcp_session', data: msg.data });
      return;
    }
    if (msg.type === 'rcp_cur_cam_info') {
      const product = [msg.camera_type?.str, msg.version?.str && `fw ${msg.version.str}`].filter(Boolean).join(' · ');
      if (product) {
        this.capabilities['/system/product'] = { productName: product };
        this.emit('change', { capabilities: this.capabilities });
      }
      return;
    }
    const p = PARAMS[msg.id];
    if (!p || !msg.type?.startsWith('rcp_cur')) return;
    if (typeof msg.edit_info?.divider === 'number' && msg.edit_info.divider > 0) this.divider[msg.id] = msg.edit_info.divider;
    const raw = msg.cur?.val;
    const str = msg.display?.str;
    let value;
    if (p.text) {
      value = { text: str ?? (typeof raw === 'number' ? String(p.scaled ? raw / (this.divider[msg.id] || 1) : raw) : '') };
    } else if (typeof raw === 'number') {
      value = p.read(p.scaled ? raw / (this.divider[msg.id] || 1) : raw);
    } else return;
    this.apply({ [p.path]: value });
  }

  apply(delta) {
    for (const [k, v] of Object.entries(delta)) this.state[k] = { ...this.state[k], ...v };
    this.emit('change', { state: delta });
  }

  setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    this.emit('change', { connected: v });
  }

  setError(error) {
    if (this.error === error) return;
    this.error = error;
    this.emit('change', { error });
  }

  async request(method, path, body = {}) {
    if (method === 'GET') return this.state[path] ?? null;
    if (!this.connected) throw Object.assign(new Error('Camera not connected'), { status: 503 });
    const id = BY_PATH[path];
    if (!id) throw Object.assign(new Error(`Not available on RED cameras: ${path}`), { status: 501 });
    if (id === 'EXTERNAL_TALLY_STATE' && !this.tallyColoursSet) {
      // Tally 1 = red (program), tally 2 = green (preview). UNVERIFIED on hardware.
      this.send({ type: 'rcp_set', id: 'EXTERNAL_TALLY_1_COLOR', value: RED });
      this.send({ type: 'rcp_set', id: 'EXTERNAL_TALLY_2_COLOR', value: GREEN });
      this.tallyColoursSet = true;
    }
    const p = PARAMS[id];
    let value = p.write(body);
    if (p.scaled) value = Math.round(value * (this.divider[id] || 1));
    if (!Number.isFinite(value)) throw Object.assign(new Error('Bad value'), { status: 400 });
    this.send({ type: 'rcp_set', id, value });
    return null;
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
  }

  toJSON() {
    const { id, name, host, type, connected, state, capabilities, error } = this;
    return { id, name, host, type, kind: 'red', connected, state, capabilities, note: error };
  }
}
