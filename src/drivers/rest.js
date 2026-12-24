// Driver for Blackmagic cameras that expose the Camera Control REST API
// (PYXIS 6K/12K, Cinema Camera 6K, URSA Broadcast G2, Studio Cameras, ...).
// Writes go over HTTP; live state comes from the notification websocket.
import { EventEmitter } from 'node:events';

// Properties the CCU panel shows. The camera reports only those it supports.
export const WATCHED = [
  '/camera/tallyStatus', '/camera/colorBars', '/camera/power', '/camera/id',
  '/transports/0/record',
  '/video/iso', '/video/gain', '/video/shutter', '/video/whiteBalance', '/video/whiteBalanceTint',
  '/video/autoExposure', '/video/ndFilter',
  '/lens/iris', '/lens/focus', '/lens/zoom',
  '/colorCorrection/lift', '/colorCorrection/gamma', '/colorCorrection/gain', '/colorCorrection/offset',
  '/colorCorrection/contrast', '/colorCorrection/color', '/colorCorrection/lumaContribution',
  '/presets', '/presets/active', '/media/workingset',
  '/monitoring/LCD/displayLUT', '/monitoring/MainSDI/displayLUT', '/monitoring/FrontUSBC/displayLUT', '/monitoring/Stream/displayLUT',
  '/monitoring/HDMI/displayLUT', '/monitoring/ViewFinder/displayLUT',
];

// Read once over HTTP: ranges and choices for the controls.
const CAPABILITIES = [
  '/system/product', '/video/supportedISOs', '/video/supportedGains', '/video/supportedShutters',
  '/video/whiteBalance/description', '/video/whiteBalanceTint/description',
];

export class RestCamera extends EventEmitter {
  static MENU = { supported: false, reason: 'The Blackmagic camera REST API has no command to open or navigate the camera menu' };

  constructor({ id, name, host }) {
    super();
    this.id = id;
    this.name = name;
    this.host = host;
    this.type = 'rest';
    this.connected = false;
    this.state = {};
    this.capabilities = {};
    this.ws = null;
    this.retryMs = 1000;
    this.closed = false;
  }

  get base() { return `http://${this.host}/control/api/v1`; }

  async request(method, path, body) {
    const res = await fetch(this.base + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  // Binary transfers (camera preset .cset files).
  async requestRaw(method, path, { body, headers = {} } = {}) {
    const res = await fetch(this.base + path, { method, headers, body, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path} -> ${res.status}`), { status: res.status === 404 ? 404 : 502 });
    return Buffer.from(await res.arrayBuffer());
  }

  async loadCapabilities() {
    await Promise.all(CAPABILITIES.map(async (p) => {
      try { this.capabilities[p] = await this.request('GET', p); } catch { /* unsupported */ }
    }));
    this.emit('change', { capabilities: this.capabilities });
  }

  connect() {
    this.closed = false;
    this.loadCapabilities();
    const ws = new WebSocket(`ws://${this.host}/control/api/v1/event/websocket`);
    this.ws = ws;
    ws.onmessage = (e) => this.onMessage(JSON.parse(e.data));
    ws.onclose = () => {
      this.setConnected(false);
      if (this.closed) return;
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 15000);
    };
    ws.onerror = () => {}; // onclose handles retry
  }

  onMessage(msg) {
    const d = msg.data || {};
    if (d.action === 'websocketOpened') {
      this.retryMs = 1000;
      this.setConnected(true);
      // One unknown property fails the whole subscribe, so ask what this model has first.
      this.ws.send(JSON.stringify({ type: 'request', data: { action: 'listProperties' } }));
    } else if (d.action === 'listProperties' && d.properties) {
      const available = new Set(d.properties);
      const props = WATCHED.filter((p) => available.has(p));
      this.ws.send(JSON.stringify({ type: 'request', data: { action: 'subscribe', properties: props } }));
    } else if (msg.type === 'response' && d.success === false) {
      this.emit('change', { error: d.errorMessage });
    } else if (d.action === 'subscribe' && d.values) {
      for (const [p, v] of Object.entries(d.values)) this.state[p] = v;
      this.emit('change', { state: d.values });
    } else if (d.action === 'propertyValueChanged') {
      this.state[d.property] = d.value;
      this.emit('change', { state: { [d.property]: d.value } });
    }
  }

  setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    this.emit('change', { connected: v });
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
  }

  toJSON() {
    return {
      id: this.id, name: this.name, host: this.host, type: this.type,
      connected: this.connected, state: this.state, capabilities: this.capabilities,
    };
  }
}
