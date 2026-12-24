// Driver for PTZ cameras that speak VISCA over IP.
//   type 'visca'      PTZOptics and most others: raw VISCA over TCP, port 5678
//   type 'visca-sony' Sony SRG/BRC: VISCA over UDP with Sony's 8-byte header, port 52381
// `host` is "ip" or "ip:port". The driver exposes the same canonical paths as the
// Blackmagic drivers, plus /ptz/* for movement and presets.
import { EventEmitter } from 'node:events';
import net from 'node:net';
import dgram from 'node:dgram';
import * as V from '../protocol/visca.js';

const FLAVORS = {
  visca: { port: 5678, transport: 'tcp', product: 'PTZ camera (VISCA)' },
  'visca-sony': { port: 52381, transport: 'sony', product: 'Sony PTZ (VISCA over IP)' },
};
const TIMEOUT = 1500;
// Menu cursor moves are short, slow pan/tilt pulses (the camera treats them as arrow keys).
const MENU_KEYS = { up: [0, 0.05], down: [0, -0.05], left: [-0.05, 0], right: [0.05, 0] };
const POLL_MS = 2000;

export class ViscaCamera extends EventEmitter {
  static MENU = { supported: true, reason: 'VISCA on-screen menu (Sony CAM_Menu command set)' };

  constructor({ id, name, host }, type = 'visca') {
    super();
    const flavor = FLAVORS[type];
    const [addr, port] = host.split(':');
    Object.assign(this, { id, name, host, type, addr, port: Number(port) || flavor.port, flavor });
    this.connected = false;
    this.error = null;
    this.state = {};
    this.zoomMax = 0x4000; // PTZOptics 20X/30X; other models may differ
    this.capabilities = {
      '/system/product': { productName: flavor.product },
      '/video/whiteBalance/description': { whiteBalance: { min: 2500, max: 8000 } },
      ptz: { presets: 16 },
    };
    this.queue = [];      // { bytes, coalesce, resolve, reject }
    this.inflight = null;
    this.rx = Buffer.alloc(0);
    this.seq = 0;
    this.closed = false;
  }

  // ---------- connection ----------
  connect() {
    this.closed = false;
    this.flavor.transport === 'tcp' ? this.connectTcp() : this.connectSony();
    clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => this.poll(), POLL_MS);
    this.poll();
  }

  connectTcp() {
    const sock = net.createConnection({ host: this.addr, port: this.port });
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 5000);
    sock.on('data', (d) => this.onBytes(d));
    sock.on('error', (e) => this.setError(e.code === 'ECONNREFUSED' ? `Refused on port ${this.port}: is VISCA over TCP on?` : e.message));
    sock.on('close', () => {
      this.failInflight('connection closed');
      this.setConnected(false);
      if (!this.closed) this.retryTimer = setTimeout(() => this.connectTcp(), 3000);
    });
    this.write = (bytes) => sock.write(bytes);
  }

  connectSony() {
    const sock = dgram.createSocket('udp4');
    this.sock = sock;
    sock.on('message', (msg) => this.onBytes(V.sonyUnwrap(msg)));
    sock.on('error', (e) => this.setError(e.message));
    this.write = (bytes) => sock.send(V.sonyWrap(bytes, ++this.seq), this.port, this.addr);
    sock.send(V.sonyResetSequence(0), this.port, this.addr);
    this.seq = 0;
  }

  close() {
    this.closed = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.retryTimer);
    this.failInflight('closed');
    try { this.flavor.transport === 'tcp' ? this.sock?.destroy() : this.sock?.close(); } catch { /* already closed */ }
  }

  setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    if (v) this.setError(null);
    this.emit('change', { connected: v });
  }

  setError(error) {
    if (this.error === error) return;
    this.error = error;
    this.emit('change', { error });
  }

  // ---------- command queue: one command on the wire at a time ----------
  send(bytes, { coalesce } = {}) {
    return new Promise((resolve, reject) => {
      if (coalesce) {
        // A newer joystick/zoom move replaces one still waiting to be sent.
        const old = this.queue.find((q) => q.coalesce === coalesce);
        if (old) { old.bytes = bytes; old.resolve(); old.resolve = resolve; old.reject = reject; return; }
      }
      this.queue.push({ bytes, coalesce, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.inflight || !this.queue.length || !this.write) return;
    const item = this.queue.shift();
    this.inflight = item;
    item.timer = setTimeout(() => this.failInflight('no reply'), TIMEOUT);
    try { this.write(item.bytes); } catch (e) { this.failInflight(e.message); }
  }

  failInflight(reason) {
    const item = this.inflight;
    if (!item) return;
    clearTimeout(item.timer);
    this.inflight = null;
    item.reject(Object.assign(new Error(reason), { status: 504 }));
    this.pump();
  }

  onBytes(chunk) {
    this.rx = Buffer.concat([this.rx, chunk]);
    const { packets, rest } = V.splitReplies(this.rx);
    this.rx = Buffer.from(rest);
    for (const p of packets) {
      const item = this.inflight;
      if (!item || p.type === 'ack') continue; // wait for completion
      clearTimeout(item.timer);
      this.inflight = null;
      this.setConnected(true);
      p.type === 'error' ? item.reject(Object.assign(new Error(p.error), { status: 409 })) : item.resolve(p.data);
      this.pump();
    }
  }

  // ---------- live state ----------
  async poll() {
    if (this.inflight || this.queue.length > 2) return; // don't fight the operator
    try {
      const pw = V.INQ.power.parse(await this.send(V.INQ.power.bytes));
      const z = V.INQ.zoom.parse(await this.send(V.INQ.zoom.bytes));
      const f = V.INQ.focusMode.parse(await this.send(V.INQ.focusMode.bytes));
      // White balance mode feeds the strip's colour status. Some models refuse it; that is fine.
      const wb = await this.send(V.INQ.wbMode.bytes).then((d) => V.INQ.wbMode.parse(d), () => null);
      this.apply({
        '/ptz/power': { on: pw.on },
        '/lens/zoom': { normalised: Math.min(1, z.position / this.zoomMax) },
        '/lens/focus/auto': { enabled: f.auto },
        ...(wb ? { '/video/whiteBalance/mode': { mode: V.WB_MODE_NAMES[wb.mode] ?? `mode ${wb.mode}` } } : {}),
      });
    } catch (e) {
      if (!this.connected) this.setError(`No reply from ${this.addr}:${this.port}`);
      if (e.message === 'no reply') this.setConnected(false);
    }
  }

  apply(delta) {
    const changed = {};
    for (const [p, v] of Object.entries(delta)) {
      const merged = { ...this.state[p], ...v };
      if (JSON.stringify(merged) !== JSON.stringify(this.state[p])) { this.state[p] = merged; changed[p] = merged; }
    }
    if (Object.keys(changed).length) this.emit('change', { state: changed });
  }

  // ---------- canonical paths ----------
  async request(method, path, body = {}) {
    if (method === 'GET') return this.state[path] ?? null;
    let m;
    switch (path) {
      case '/ptz/move': {
        const jobs = [];
        if ('pan' in body || 'tilt' in body) {
          const pan = +body.pan || 0, tilt = +body.tilt || 0;
          jobs.push(this.send(pan || tilt ? V.panTilt(pan, tilt) : V.panTiltStop(), { coalesce: 'pt' }));
        }
        if ('zoom' in body) jobs.push(this.send(V.zoom(+body.zoom || 0), { coalesce: 'zoom' }));
        await Promise.all(jobs);
        return null;
      }
      case '/ptz/stop':
        await Promise.all([this.send(V.panTiltStop(), { coalesce: 'pt' }), this.send(V.zoom(0), { coalesce: 'zoom' })]);
        return null;
      case '/ptz/focus': return this.send(V.focus(+body.speed || 0), { coalesce: 'focus' }).then(() => null);
      case '/ptz/home': return this.send(V.home()).then(() => null);
      case '/ptz/power': await this.send(V.power(!!body.on)); this.apply({ '/ptz/power': { on: !!body.on } }); return null;
      case '/lens/zoom':
        await this.send(V.zoomDirect(Math.round((+body.normalised || 0) * this.zoomMax)), { coalesce: 'zoom' });
        this.apply({ '/lens/zoom': { normalised: +body.normalised || 0 } });
        return null;
      case '/lens/focus/doAutoFocus': return this.send(V.focusOnePush()).then(() => null);
      case '/lens/focus/auto':
        await this.send(V.focusAuto(!!body.enabled));
        this.apply({ '/lens/focus/auto': { enabled: !!body.enabled } });
        return null;
      case '/video/whiteBalance': {
        const k = Math.round((+body.whiteBalance || 5600) / 100) * 100;
        await this.send(V.wbMode('colorTemp'));
        await this.send(V.colorTemp(k));
        this.apply({ '/video/whiteBalance': { whiteBalance: k } });
        return null;
      }
      case '/video/whiteBalance/doAuto':
        await this.send(V.wbMode('onePush'));
        await this.send(V.wbOnePushTrigger());
        return null;
      case '/camera/menu': {
        // Open, close and drive the camera's own on-screen menu.
        const action = String(body.action || '');
        const open = !!this.state['/camera/menu']?.open;
        if (action === 'open' || action === 'close') {
          await this.send(V.menu(action === 'open'));
          this.apply({ '/camera/menu': { open: action === 'open' } });
          return null;
        }
        if (!(action in MENU_KEYS) && action !== 'enter') throw Object.assign(new Error('Unknown menu action'), { status: 400 });
        // Cursor keys are pan/tilt commands: without the menu up they would move the camera.
        if (!open) throw Object.assign(new Error('Open the camera menu first'), { status: 409 });
        if (action === 'enter') return this.send(V.menuEnter()).then(() => null);
        await this.send(V.panTilt(...MENU_KEYS[action]), { coalesce: 'pt' });
        await this.send(V.panTiltStop(), { coalesce: 'pt' });
        return null;
      }
      case '/camera/tallyStatus':
        await this.send(V.tally(body.status === 'Program'));
        this.apply({ '/camera/tallyStatus': { status: body.status } });
        return null;
    }
    if ((m = path.match(/^\/ptz\/presets\/(\d{1,3})\/(recall|store)$/))) {
      const n = Number(m[1]);
      // PTZOptics reserves presets 90–99 for menu functions (95 opens the on-screen menu).
      if (n < 1 || n > 89) throw Object.assign(new Error('Preset must be 1–89'), { status: 400 });
      await this.send(m[2] === 'recall' ? V.presetRecall(n) : V.presetStore(n));
      this.apply({ '/ptz/presets/last': { preset: n, action: m[2], at: Date.now() } });
      return null;
    }
    throw Object.assign(new Error(`Not available on VISCA cameras: ${path}`), { status: 501 });
  }

  toJSON() {
    const { id, name, host, type, connected, state, capabilities, error } = this;
    return { id, name, host, type, kind: 'ptz', connected, state, capabilities, note: error };
  }
}
