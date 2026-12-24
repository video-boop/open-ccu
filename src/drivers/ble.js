// Driver for Blackmagic cameras controlled over Bluetooth LE:
// Pocket Cinema Camera 4K / 6K / 6K G2 / 6K Pro (and URSA Mini Pro / Broadcast).
// It speaks the Camera Control protocol (src/protocol/ccu.js) and exposes the
// same paths and state as the network driver, so the panel treats both alike.
//
// Pair the camera once in Windows Settings > Bluetooth (the camera shows a PIN).
// `host` is the camera's Bluetooth name (e.g. "A:Pocket 6K Pro") or its address.
import { EventEmitter } from 'node:events';
import { decode, toPacket, toState } from '../protocol/ccu.js';

const id = (uuid) => uuid.replace(/-/g, '').toLowerCase();
const SERVICE = id('291d567a-6d75-11e6-8b77-86f30ca893d3');
const OUTGOING = id('5dd3465f-1aee-4299-8493-d2eca2f8e1bb');
const INCOMING = id('b864e140-76a0-416a-bf30-5876504537d9');
const STATUS = id('7fe8691d-95dc-4fc5-8abd-ca74339b51b9');
const DEVICE_NAME = id('ffac0c52-c9fb-41a0-b063-cc76282eb89c');
const INFO_SERVICE = '180a';
const MODEL = '2a24';

// Choices the panel offers (the camera does not report these over Bluetooth).
const CAPABILITIES = {
  '/video/supportedISOs': { supportedISOs: [100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 8000, 10000, 12800, 16000, 20000, 25600] },
  '/video/supportedShutters': { shutterAngles: [1125, 1500, 2250, 3000, 3750, 4500, 6000, 7200, 7500, 9000, 10800, 12000, 14400, 15000, 17280, 18000, 21600, 27000, 32400, 36000] },
  '/video/whiteBalance/description': { whiteBalance: { min: 2500, max: 10000 } },
  '/video/whiteBalanceTint/description': { whiteBalanceTint: { min: -50, max: 50 } },
};

let noblePromise;
function getNoble() {
  noblePromise ??= import('@stoprocent/noble').then((m) => m.default || m);
  return noblePromise;
}

export class BleCamera extends EventEmitter {
  static MENU = { supported: false, reason: 'The Blackmagic Camera Control protocol (Bluetooth) has no menu commands' };

  constructor({ id: camId, name, host }) {
    super();
    Object.assign(this, { id: camId, name, host, type: 'ble', connected: false, error: null });
    this.state = {};
    this.capabilities = { ...CAPABILITIES };
    this.closed = false;
    this.peripheral = null;
    this.out = null;
    this.queue = Promise.resolve(); // one write at a time
  }

  setError(error) {
    if (this.error === error) return;
    this.error = error;
    this.emit('change', { error });
  }

  setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    this.emit('change', { connected: v });
  }

  async connect() {
    this.closed = false;
    try {
      const noble = await getNoble().catch(() => { throw new Error('Bluetooth library missing: run npm install in bm-ccu'); });
      await noble.waitForPoweredOnAsync(5000).catch(() => { throw new Error('No Bluetooth adapter found or Bluetooth is off'); });
      this.setError(`Searching for "${this.host}"…`);
      const peripheral = await this.find(noble);
      this.setError('Connecting…');
      await peripheral.connectAsync();
      this.peripheral = peripheral;
      peripheral.once('disconnect', () => this.onDisconnect());

      const { characteristics } = await peripheral.discoverSomeServicesAndCharacteristicsAsync(
        [SERVICE, INFO_SERVICE], [OUTGOING, INCOMING, STATUS, DEVICE_NAME, MODEL]);
      const ch = Object.fromEntries(characteristics.map((c) => [c.uuid, c]));
      if (!ch[OUTGOING] || !ch[INCOMING]) throw new Error('Not a Blackmagic camera, or not paired');
      this.out = ch[OUTGOING];

      ch[INCOMING].on('data', (buf) => this.onData(buf));
      await ch[INCOMING].subscribeAsync();
      if (ch[MODEL]) {
        const model = (await ch[MODEL].readAsync().catch(() => Buffer.from(''))).toString('utf8');
        this.capabilities['/system/product'] = { productName: model };
        this.emit('change', { capabilities: this.capabilities });
      }
      // Shows "Open CCU" in the camera's Bluetooth menu.
      await ch[DEVICE_NAME]?.writeAsync(Buffer.from('Open CCU'), false).catch(() => {});

      this.setError(null);
      this.setConnected(true);
    } catch (err) {
      this.setError(err.message);
      this.retry(err.message.startsWith('Bluetooth library') ? 60000 : 10000);
    }
  }

  // Scan until a camera with our name or address advertises the Blackmagic service.
  find(noble) {
    const want = this.host.toLowerCase();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(new Error(`Camera "${this.host}" not found. Is it on, with Bluetooth enabled?`)), 20000);
      const onDiscover = (p) => {
        const names = [p.advertisement?.localName, p.address, p.id].filter(Boolean).map((s) => s.toLowerCase());
        if (names.includes(want)) done(null, p);
      };
      const done = (err, p) => {
        clearTimeout(timer);
        noble.removeListener('discover', onDiscover);
        noble.stopScanningAsync().catch(() => {});
        err ? reject(err) : resolve(p);
      };
      noble.on('discover', onDiscover);
      noble.startScanningAsync([SERVICE], false).catch(done);
    });
  }

  onData(buf) {
    const delta = {};
    for (const cmd of decode(buf)) Object.assign(delta, toState(cmd));
    this.applyState(delta);
  }

  applyState(delta) {
    for (const [p, v] of Object.entries(delta)) this.state[p] = { ...this.state[p], ...v };
    if (Object.keys(delta).length) this.emit('change', { state: delta });
  }

  onDisconnect() {
    this.out = null;
    this.peripheral = null;
    this.setConnected(false);
    this.retry(3000);
  }

  retry(ms) {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), ms);
  }

  async request(method, path, body) {
    if (method === 'GET') return this.state[path] ?? null;
    const packet = toPacket(path, body || {}, this.state);
    if (!packet) throw Object.assign(new Error(`Not available over Bluetooth: ${path}`), { status: 501 });
    if (!this.out) throw Object.assign(new Error('Camera not connected'), { status: 503 });
    const write = this.queue.then(() => this.out.writeAsync(packet, false));
    this.queue = write.catch(() => {});
    await write;
    // The camera does not always echo changes back, so update our copy now.
    this.onData(packet);
    return null;
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.peripheral?.disconnectAsync().catch(() => {});
  }

  toJSON() {
    const { id: camId, name, host, type, connected, state, capabilities, error } = this;
    return { id: camId, name, host, type, connected, state, capabilities, note: error };
  }
}
