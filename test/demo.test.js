import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AtemLink } from '../src/atem.js';
import { demoRequested, savedCameraCount, DEMO_CAMERAS } from '../src/demo.js';

test('virtual demo is the default when no cameras are saved', () => {
  assert.equal(demoRequested({}, 0), true);
  assert.equal(demoRequested({ OPEN_CCU_DEMO: '' }, 0), true);
});

test('hardware cameras keep hardware mode unless demo is forced', () => {
  assert.equal(demoRequested({}, 2), false);
  assert.equal(demoRequested({ OPEN_CCU_DEMO: '1' }, 2), true);
  assert.equal(demoRequested({ OPEN_CCU_DEMO: '0' }, 0), false);
});

test('savedCameraCount reads cameras.json and treats junk as empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openccu-'));
  const file = join(dir, 'cameras.json');
  assert.equal(savedCameraCount(file), 0);
  writeFileSync(file, JSON.stringify([{ id: 'a' }, { id: 'b' }]));
  assert.equal(savedCameraCount(file), 2);
  writeFileSync(file, '{');
  assert.equal(savedCameraCount(file), 0);
});

test('virtual ATEM cuts, autos and tallies without hardware', async () => {
  const atem = new AtemLink();
  atem.connectVirtual({
    inputs: DEMO_CAMERAS.map((c) => ({ id: c.atemInput, name: c.name })),
    program: [1],
    preview: [3],
  });
  assert.equal(atem.connected, true);
  assert.equal(atem.tallyFor(1), 'Program');
  assert.equal(atem.tallyFor(3), 'Preview');
  await atem.setPreview(2);
  assert.equal(atem.tallyFor(2), 'Preview');
  await atem.cut();
  assert.deepEqual(atem.program, [2]);
  assert.deepEqual(atem.preview, [1]);
  await atem.setProgram(6);
  assert.equal(atem.tallyFor(6), 'Program');
  atem.disconnect();
  assert.equal(atem.connected, false);
});
