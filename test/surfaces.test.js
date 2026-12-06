import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ccuToRequests, tsl31, parseRawPanel, SK_COLOR } from '../src/surfaces.js';

test('ATEM camera control -> camera requests', () => {
  // Gain (white) R,G,B,Y from an ATEM Camera Control Panel
  assert.deepEqual(ccuToRequests({ category: 8, parameter: 2, values: [1.2, 1, 0.9, 1] }),
    [{ method: 'PUT', path: '/colorCorrection/gain', body: { red: 1.2, green: 1, blue: 0.9, luma: 1 } }]);
  // White balance and tint arrive together -> two requests
  assert.deepEqual(ccuToRequests({ category: 1, parameter: 2, values: [4300, 5] }), [
    { method: 'PUT', path: '/video/whiteBalance', body: { whiteBalance: 4300 } },
    { method: 'PUT', path: '/video/whiteBalanceTint', body: { whiteBalanceTint: 5 } },
  ]);
  // Iris (normalised), ISO, record
  assert.deepEqual(ccuToRequests({ category: 0, parameter: 3, values: [0.4] }), [{ method: 'PUT', path: '/lens/iris', body: { normalised: 0.4 } }]);
  assert.deepEqual(ccuToRequests({ category: 1, parameter: 14, values: [1600] }), [{ method: 'PUT', path: '/video/iso', body: { iso: 1600 } }]);
  assert.deepEqual(ccuToRequests({ category: 10, parameter: 1, values: [2, 0, 0, 0, 0] }), [{ method: 'PUT', path: '/transports/0/record', body: { recording: true } }]);
  // One-push autofocus is an action
  assert.deepEqual(ccuToRequests({ category: 0, parameter: 1, values: [] }), [{ method: 'PUT', path: '/lens/focus/doAutoFocus', body: undefined }]);
  // Unknown parameter
  assert.deepEqual(ccuToRequests({ category: 99, parameter: 1, values: [] }), []);
});

test('TSL 3.1 packet', () => {
  const p = tsl31(3, { tally1: true, tally2: false }, 'Pulpit');
  assert.equal(p.length, 18);
  assert.equal(p[0], 0x83);
  assert.equal(p[1], 0b00110001); // tally 1 on, full brightness
  assert.equal(p.subarray(2).toString('ascii'), 'Pulpit          ');
  assert.equal(tsl31(1, { tally2: true }, 'Ä very long camera name')[1] & 0x0f, 0b0010);
  assert.equal(tsl31(1, {}, 'Ä very long camera name').subarray(2).toString('ascii'), ' very long camer');
});

test('SKAARHOJ Raw Panel triggers', () => {
  assert.deepEqual(parseRawPanel('HWC#12=Down'), { id: 12, edge: null, kind: 'down', value: 0 });
  assert.deepEqual(parseRawPanel('HWC#86=Enc:-4'), { id: 86, edge: null, kind: 'enc', value: -4 });
  assert.deepEqual(parseRawPanel('HWC#50=Abs:1000'), { id: 50, edge: null, kind: 'abs', value: 1000 });
  assert.deepEqual(parseRawPanel('HWC#55.8=Up'), { id: 55, edge: 8, kind: 'up', value: 0 });
  assert.deepEqual(parseRawPanel('HWC#60=Speed:-250'), { id: 60, edge: null, kind: 'speed', value: -250 });
  assert.equal(parseRawPanel('_model=RCPv2'), null);
  assert.equal(parseRawPanel('HWC#x=Down'), null);
});

test('SKAARHOJ colours follow the documented encodings', () => {
  assert.equal(SK_COLOR.amber, 136); // index 8, as in SKAARHOJ's example
  assert.equal(SK_COLOR.red, 192 + 48);
  assert.equal(SK_COLOR.green, 192 + 12);
});

test('ATEM follower: panel moves reach cameras that follow, and nothing else', async () => {
  const { EventEmitter } = await import('node:events');
  const { createSurfaces } = await import('../src/surfaces.js');
  const atem = new EventEmitter();
  atem.status = () => ({ connected: true });
  const calls = [];
  const cam = (id, atemInput) => ({ id, name: id, atemInput, connected: true, request: async (...a) => calls.push([id, ...a]) });
  const registry = new EventEmitter();
  registry.cameras = new Map([['a', cam('a', 1)], ['b', cam('b', 2)], ['c', cam('c', 1)]]);
  const settings = { surfaces: { atemFollow: { a: true, b: true } } }; // c is SDI-controlled: not following
  createSurfaces({ settings, saveSettings: () => {}, registry, atem, actions: { perform: async () => {} }, tallyOf: () => 'None', broadcast: () => {} });
  atem.emit('ccu', { source: 1, category: 8, parameter: 0, values: [0.1, 0, 0, 0] }); // lift on input 1
  atem.emit('ccu', { source: 3, category: 1, parameter: 14, values: [800] });          // nobody on input 3
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [['a', 'PUT', '/colorCorrection/lift', { red: 0.1, green: 0, blue: 0, luma: 0 }]]);
});
