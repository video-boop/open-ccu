import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../src/protocol/visca.js';

const hex = (b) => Buffer.from(b).toString('hex').match(/../g).join(' ');

// Expected bytes from the standard VISCA command set (see notes in src/protocol/visca.js).
test('pan/tilt drive directions', () => {
  assert.equal(hex(V.panTilt(0, 1)), '81 01 06 01 01 14 03 01 ff');   // up, full tilt speed
  assert.equal(hex(V.panTilt(0, -1)), '81 01 06 01 01 14 03 02 ff');  // down
  assert.equal(hex(V.panTilt(-1, 0)), '81 01 06 01 18 01 01 03 ff');  // left, full pan speed
  assert.equal(hex(V.panTilt(1, 0)), '81 01 06 01 18 01 02 03 ff');   // right
  assert.equal(hex(V.panTilt(0.5, 0.5)), '81 01 06 01 0c 0a 02 01 ff'); // up-right, half speed
  assert.equal(hex(V.panTiltStop()), '81 01 06 01 01 01 03 03 ff');
});

test('home, zoom, focus', () => {
  assert.equal(hex(V.home()), '81 01 06 04 ff');
  assert.equal(hex(V.zoom(1)), '81 01 04 07 27 ff');   // tele, speed 7
  assert.equal(hex(V.zoom(-0.3)), '81 01 04 07 32 ff'); // wide, speed 2
  assert.equal(hex(V.zoom(0)), '81 01 04 07 00 ff');
  assert.equal(hex(V.zoomDirect(0x4000)), '81 01 04 47 04 00 00 00 ff');
  assert.equal(hex(V.focus(1)), '81 01 04 08 27 ff');
  assert.equal(hex(V.focus(-1)), '81 01 04 08 37 ff');
  assert.equal(hex(V.focusAuto(true)), '81 01 04 38 02 ff');
  assert.equal(hex(V.focusOnePush()), '81 01 04 18 01 ff');
});

test('presets, white balance, tally', () => {
  assert.equal(hex(V.presetRecall(5)), '81 01 04 3f 02 05 ff');
  assert.equal(hex(V.presetStore(12)), '81 01 04 3f 01 0c ff');
  assert.equal(hex(V.wbMode('onePush')), '81 01 04 35 03 ff');
  assert.equal(hex(V.wbOnePushTrigger()), '81 01 04 10 05 ff');
  assert.equal(hex(V.redGain(0x80)), '81 01 04 43 00 00 08 00 ff');
  assert.equal(hex(V.colorTemp(5600)), '81 01 04 20 01 0f ff'); // (5600-2500)/100 = 31 = 0x1f
  assert.equal(hex(V.tally(true)), '81 01 7e 01 0a 00 02 ff');
  assert.equal(hex(V.tally(false)), '81 01 7e 01 0a 00 03 ff');
});

test('reply stream parsing: ack, completion, inquiry, error, partial tail', () => {
  const stream = Buffer.from([0x90, 0x41, 0xff, 0x90, 0x51, 0xff, 0x90, 0x50, 0x01, 0x02, 0x03, 0x04, 0xff, 0x90, 0x60, 0x02, 0xff, 0x90, 0x41]);
  const { packets, rest } = V.splitReplies(stream);
  assert.deepEqual(packets.map((p) => p.type), ['ack', 'done', 'done', 'error']);
  assert.equal(V.INQ.zoom.parse(packets[2].data).position, 0x1234);
  assert.equal(packets[3].error, 'syntax error');
  assert.equal(hex(rest), '90 41');
});

test('pan/tilt position inquiry handles negative values', () => {
  const d = Buffer.from([0x0f, 0x0f, 0x0f, 0x0e, 0x00, 0x00, 0x01, 0x00]); // pan -2, tilt 16
  assert.deepEqual(V.INQ.panTilt.parse(d), { pan: -2, tilt: 16 });
});

test('Sony VISCA over IP header', () => {
  assert.equal(hex(V.sonyWrap(V.home(), 7)), '01 00 00 05 00 00 00 07 81 01 06 04 ff');
  assert.equal(hex(V.sonyWrap(V.INQ.zoom.bytes, 1)), '01 10 00 05 00 00 00 01 81 09 04 47 ff');
  assert.equal(hex(V.sonyResetSequence(0)), '02 00 00 01 00 00 00 00 01');
});
