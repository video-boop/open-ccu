// Keeps the camera list, creates a driver per camera, and saves the list to disk.
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { RestCamera } from './drivers/rest.js';
import { BleCamera } from './drivers/ble.js';
import { ViscaCamera } from './drivers/visca.js';
import { RedCamera } from './drivers/red.js';

const DRIVERS = {
  rest: RestCamera,
  ble: BleCamera,
  red: RedCamera,
  visca: class extends ViscaCamera { constructor(o) { super(o, 'visca'); } },
  'visca-sony': class extends ViscaCamera { constructor(o) { super(o, 'visca-sony'); } },
};

// Whether the panel can open this camera's own on-screen menu, and why not.
export const menuSupport = (cam) => cam.constructor.MENU || { supported: false, reason: 'This camera type has no remote menu' };

export class Registry extends EventEmitter {
  constructor(file, { load = true } = {}) {
    super();
    this.file = file;
    this.cameras = new Map();
    if (!load) return;
    const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    for (const c of saved) this.start(c);
  }

  start({ id, name, host, type = 'rest', atemInput = null, virtual = false }) {
    const Driver = DRIVERS[type];
    if (!Driver) throw new Error(`Unknown camera type: ${type}`);
    const cam = new Driver({ id, name, host });
    cam.atemInput = atemInput;
    cam.virtual = virtual;
    cam.on('change', (delta) => this.emit('change', { id, ...delta }));
    this.cameras.set(id, cam);
    cam.connect();
    return cam;
  }

  add({ name, host, type }) {
    // Network: IP or hostname. Bluetooth: the camera's name (may contain spaces) or address.
    const valid = type === 'ble' ? /^[\w .:\-()]{1,64}$/ : /^[A-Za-z0-9.\-:]+$/;
    if (!valid.test(host || '')) throw new Error(type === 'ble' ? 'Invalid Bluetooth name' : 'Invalid host');
    const cam = this.start({ id: randomUUID().slice(0, 8), name: name || host, host, type });
    this.save();
    this.emit('list');
    return cam;
  }

  // Change panel-side settings: display name, ATEM input.
  update(id, { name, atemInput } = {}) {
    const cam = this.cameras.get(id);
    if (!cam) throw Object.assign(new Error('No such camera'), { status: 404 });
    if (typeof name === 'string' && name.trim()) cam.name = name.trim().slice(0, 40);
    if (atemInput !== undefined) cam.atemInput = Number.isInteger(atemInput) && atemInput > 0 ? atemInput : null;
    this.save();
    this.emit('list');
    return this.describe(cam);
  }

  remove(id) {
    this.cameras.get(id)?.close();
    this.cameras.delete(id);
    this.save();
    this.emit('list');
  }

  save() {
    // Virtual demo cameras stay in memory so a later start with real hardware
    // is not stuck talking to the simulator ports.
    const list = [...this.cameras.values()]
      .filter((c) => !c.virtual)
      .map(({ id, name, host, type, atemInput }) => ({ id, name, host, type, atemInput }));
    try { writeFileSync(this.file, JSON.stringify(list, null, 2)); } catch { /* hosted filesystem may be read-only */ }
  }

  describe(cam) {
    return { ...cam.toJSON(), name: cam.name, atemInput: cam.atemInput ?? null, virtual: !!cam.virtual, menu: menuSupport(cam) };
  }

  list() { return [...this.cameras.values()].map((c) => this.describe(c)); }

  closeAll() {
    for (const cam of this.cameras.values()) cam.close();
    this.cameras.clear();
  }
}
