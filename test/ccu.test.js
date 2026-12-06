import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode, toPacket, toState, TYPE, OP } from '../src/protocol/ccu.js';

const hex = (b) => Buffer.from(b).toString('hex').match(/../g).join(' ');

// Example packets from Blackmagic's Camera Control spec.
test('spec example: trigger autofocus on camera 4', () => {
  assert.equal(hex(encode({ dest: 4, category: 0, parameter: 1, type: TYPE.VOID })), '04 04 00 00 00 01 00 00');
});

test('spec example: set exposure of camera 5 to 10 ms', () => {
  assert.equal(hex(encode({ dest: 5, category: 1, parameter: 5, type: TYPE.INT32, values: [10000] })),
    '05 08 00 00 01 05 03 00 10 27 00 00');
});

test('spec example: add 15% to zebra level (fixed16 offset)', () => {
  assert.equal(hex(encode({ dest: 4, category: 4, parameter: 3, type: TYPE.FIXED16, op: OP.OFFSET, values: [0.15] })),
    '04 06 00 00 04 03 80 01 33 01 00 00');
});

test('spec example: subtract 0.3 from green and blue gamma', () => {
  assert.equal(hex(encode({ dest: 4, category: 8, parameter: 1, type: TYPE.FIXED16, op: OP.OFFSET, values: [0, -0.3, -0.3, 0] })),
    '04 0c 00 00 08 01 80 01 00 00 9a fd 9a fd 00 00');
});

test('decode round-trips several packets in one buffer', () => {
  const a = encode({ category: 1, parameter: 14, type: TYPE.INT32, values: [800] });
  const b = encode({ category: 8, parameter: 2, type: TYPE.FIXED16, values: [1.25, 1, 1, 1] });
  const [x, y] = decode(Buffer.concat([a, b]));
  assert.deepEqual(x.values, [800]);
  assert.deepEqual(y.values, [1.25, 1, 1, 1]);
});

test('panel shading write merges unchanged channels from state', () => {
  const state = { '/colorCorrection/gain': { red: 1, green: 1.1, blue: 0.9, luma: 1 } };
  const [cmd] = decode(toPacket('/colorCorrection/gain', { red: 1.5 }, state));
  assert.deepEqual([cmd.category, cmd.parameter], [8, 2]);
  assert.deepEqual(cmd.values.map((v) => +v.toFixed(2)), [1.5, 1.1, 0.9, 1]);
});

test('tint is sent together with Kelvin', () => {
  const state = { '/video/whiteBalance': { whiteBalance: 4300 }, '/video/whiteBalanceTint': { whiteBalanceTint: 0 } };
  const [cmd] = decode(toPacket('/video/whiteBalanceTint', { whiteBalanceTint: 7 }, state));
  assert.deepEqual([cmd.category, cmd.parameter, cmd.values], [1, 2, [4300, 7]]);
});

test('record keeps the slot fields the camera reported', () => {
  const state = { '/transports/0/record': { recording: false, raw: [0, 0, 0, 1, 1] } };
  const [cmd] = decode(toPacket('/transports/0/record', { recording: true }, state));
  assert.deepEqual(cmd.values, [2, 0, 0, 1, 1]);
});

test('camera notifications become panel state', () => {
  const wb = toState(decode(encode({ category: 1, parameter: 2, type: TYPE.INT16, values: [5600, -3] }))[0]);
  assert.deepEqual(wb, { '/video/whiteBalance': { whiteBalance: 5600 }, '/video/whiteBalanceTint': { whiteBalanceTint: -3 } });
  const iso = toState(decode(encode({ category: 1, parameter: 14, type: TYPE.INT32, values: [3200] }))[0]);
  assert.deepEqual(iso, { '/video/iso': { iso: 3200 } });
});

test('unknown paths are rejected', () => {
  assert.equal(toPacket('/media/format', {}), null);
});
