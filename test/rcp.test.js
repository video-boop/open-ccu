import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../src/protocol/visca.js';
import { ViscaCamera } from '../src/drivers/visca.js';
import { RestCamera } from '../src/drivers/rest.js';
import { RedCamera } from '../src/drivers/red.js';
import { BleCamera } from '../src/drivers/ble.js';
import { menuSupport } from '../src/registry.js';
import { startMockPtz } from '../tools/mockptz.mjs';
import { startMockCam } from '../tools/mockcam.mjs';
import { startMockRed } from '../tools/mockred.mjs';
import {
  statusReadouts, syncTargets, commandTargets, orderIds, moveId, waveform, vectorscope, vectorTargets,
} from '../public/rcp.js';

const hex = (b) => Buffer.from(b).toString('hex').match(/../g).join(' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(20); }
  throw new Error('timed out');
};
const port = (server) => server.address().port;
const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

// ---------- remote camera menu ----------
test('VISCA menu commands', () => {
  assert.equal(hex(V.menu(true)), '81 01 06 06 02 ff');
  assert.equal(hex(V.menu(false)), '81 01 06 06 03 ff');
  assert.equal(hex(V.menuEnter()), '81 01 7e 01 02 00 01 ff');
  assert.equal(V.WB_MODE_NAMES[0x20], 'colorTemp');
});

test('only VISCA cameras offer a remote menu, the others say why', () => {
  const visca = new (class extends ViscaCamera {})({ id: 'p', name: 'p', host: '127.0.0.1:1' });
  assert.equal(menuSupport(visca).supported, true);
  for (const Cam of [RestCamera, RedCamera, BleCamera]) {
    const cam = new Cam({ id: 'x', name: 'x', host: '127.0.0.1' });
    const m = menuSupport(cam);
    assert.equal(m.supported, false);
    assert.match(m.reason, /menu/i);
  }
});

test('VISCA driver opens, drives and closes the menu, and refuses cursor keys while it is closed', async () => {
  const mock = await quiet(() => startMockPtz(0));
  const cam = new ViscaCamera({ id: 'p', name: 'PTZ', host: `127.0.0.1:${port(mock)}` });
  try {
    await quiet(async () => {
      cam.connect();
      await until(() => cam.connected);
      await assert.rejects(cam.request('PUT', '/camera/menu', { action: 'up' }), (e) => e.status === 409);
      await assert.rejects(cam.request('PUT', '/camera/menu', { action: 'bogus' }), (e) => e.status === 400);
      await cam.request('PUT', '/camera/menu', { action: 'open' });
      assert.equal(cam.state['/camera/menu'].open, true);
      await cam.request('PUT', '/camera/menu', { action: 'down' });
      await cam.request('PUT', '/camera/menu', { action: 'enter' });
      await cam.request('PUT', '/camera/menu', { action: 'close' });
      assert.equal(cam.state['/camera/menu'].open, false);
      // The poll reports white balance mode for the colour status.
      await until(() => cam.state['/video/whiteBalance/mode']);
      assert.equal(cam.state['/video/whiteBalance/mode'].mode, 'auto');
    });
  } finally {
    cam.close();
    mock.close();
  }
});

// ---------- status readouts ----------
test('Blackmagic network camera reports media and power; status reads them', async () => {
  const mock = await quiet(() => startMockCam(0, 'Cinema Camera 6K', { power: { source: 'Battery', batteries: [{ chargeRemainingPercent: 18 }] } }));
  const cam = new RestCamera({ id: 'b', name: 'B', host: `127.0.0.1:${port(mock)}` });
  try {
    cam.connect();
    await until(() => cam.state['/media/workingset'] && cam.state['/camera/power']);
    const st = statusReadouts({ ...cam.toJSON() });
    assert.equal(st.battery.text, '18%');
    assert.equal(st.battery.low, true);
    assert.equal(st.media.text, 'SD1 1h12');
    assert.equal(st.color.text, 'MTX STD');
  } finally {
    cam.close();
    mock.close();
  }
});

test('RED camera media remaining and LUT reach the status row', async () => {
  const mock = await quiet(() => startMockRed(0));
  const cam = new RedCamera({ id: 'r', name: 'R', host: `127.0.0.1:${port(mock)}` });
  try {
    cam.connect();
    await until(() => cam.state['/red/media'] && cam.state['/red/lut']);
    const st = statusReadouts(cam.toJSON());
    assert.equal(st.media.text, '58 min');
    assert.match(st.color.text, /REC709/);
    assert.equal(st.battery.na, true);
  } finally {
    cam.close();
    mock.close();
  }
});

test('status shows n/a with a reason where the camera reports nothing', () => {
  const ptz = statusReadouts({ kind: 'ptz', type: 'visca', state: { '/video/whiteBalance/mode': { mode: 'colorTemp' }, '/video/whiteBalance': { whiteBalance: 4300 } } });
  assert.equal(ptz.battery.text, 'n/a');
  assert.equal(ptz.media.text, 'n/a');
  assert.equal(ptz.color.text, 'WB 4300K');
  const bare = statusReadouts({ type: 'rest', state: {} });
  for (const r of Object.values(bare)) { assert.equal(r.text, 'n/a'); assert.ok(r.title); }
  assert.equal(statusReadouts({ type: 'rest', state: { '/camera/power': { source: 'AC' } } }).battery.text, 'AC');
  // Bluetooth: active card from the transport flags.
  const ble = statusReadouts({ type: 'ble', state: { '/transports/0/record': { raw: [0, 0, 0x20, 1, 0] } } });
  assert.equal(ble.media.text, 'SD1');
  assert.equal(ble.battery.na, true);
  const painted = statusReadouts({ type: 'rest', state: { '/colorCorrection/color': { saturation: 1.2, hue: 0.05 } } });
  assert.equal(painted.color.text, 'S1.20 H+9');
});

// ---------- per-setting sync and lock ----------
const camsOf = (...list) => new Map(list.map(([id, state]) => [id, { id, state }]));

test('sync goes to the other linked cameras that have the setting', () => {
  const cams = camsOf(['a', { '/video/whiteBalance': {} }], ['b', { '/video/whiteBalance': {} }], ['c', {}], ['d', { '/video/whiteBalance': {} }]);
  assert.deepEqual(syncTargets('a', '/video/whiteBalance', new Set(['a', 'b', 'c']), cams), ['b']);
  assert.deepEqual(syncTargets('d', '/video/whiteBalance', new Set(['a', 'b']), cams), ['a', 'b']);
});

test('lock sends one setting from an unlinked camera to the linked cameras; LINK still moves everything', () => {
  const st = { '/video/whiteBalance': {}, '/video/iso': {} };
  const cams = camsOf(['a', st], ['b', st], ['c', st]);
  const ganged = new Set(['b', 'c']);
  const locks = new Set(['a|/video/whiteBalance|whiteBalance']);
  assert.deepEqual(commandTargets('a', '/video/whiteBalance', { whiteBalance: 4300 }, ganged, locks, cams), ['a', 'b', 'c']);
  assert.deepEqual(commandTargets('a', '/video/iso', { iso: 800 }, ganged, locks, cams), ['a']);
  assert.deepEqual(commandTargets('a', '/video/whiteBalance/doAuto', undefined, ganged, locks, cams), ['a']);
  assert.deepEqual(commandTargets('b', '/video/iso', { iso: 800 }, ganged, new Set(), cams), ['b', 'c']);
});

// ---------- strip order ----------
test('strip order keeps the saved order, drops gone cameras and appends new ones', () => {
  assert.deepEqual(orderIds(['a', 'b', 'c', 'd'], ['c', 'x', 'a']), ['c', 'a', 'b', 'd']);
  assert.deepEqual(orderIds(['a', 'b'], []), ['a', 'b']);
  assert.deepEqual(moveId(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
  assert.deepEqual(moveId(['a', 'b', 'c'], 'a', null), ['b', 'c', 'a']);
  assert.deepEqual(moveId(['a', 'b', 'c'], 'a', 'c'), ['b', 'a', 'c']);
});

// ---------- scopes ----------
test('waveform puts black at the bottom and white at the top of each column', () => {
  // 2×1 picture: left black, right white.
  const px = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
  const bins = waveform(px, 2, 1, 2, 10);
  assert.equal(bins[9 * 2 + 0], 1); // black, left column, bottom row
  assert.equal(bins[0 * 2 + 1], 1); // white, right column, top row
  assert.equal(bins.reduce((a, b) => a + b, 0), 2);
});

test('vectorscope keeps greys in the centre and lands colour bars on their targets', () => {
  const size = 100;
  const grey = vectorscope(new Uint8ClampedArray([128, 128, 128, 255]), 1, 1, size);
  assert.equal(grey[50 * size + 50], 1);
  const red = vectorscope(new Uint8ClampedArray([191, 0, 0, 255]), 1, 1, size);
  const t = vectorTargets(size).find((x) => x.label === 'R');
  const hit = red.findIndex((v) => v === 1);
  assert.ok(Math.abs((hit % size) - t.x) <= 1.5 && Math.abs(Math.floor(hit / size) - t.y) <= 1.5);
});
