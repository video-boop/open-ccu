import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCube } from '../public/lut.js';

// Identity LUT of size 2: red changes fastest.
const identity2 = `TITLE "Identity"
# comment
LUT_3D_SIZE 2
0 0 0
1 0 0
0 1 0
1 1 0
0 0 1
1 0 1
0 1 1
1 1 1
`;

test('parses title, size and data order', () => {
  const lut = parseCube(identity2);
  assert.equal(lut.title, 'Identity');
  assert.equal(lut.size, 2);
  assert.deepEqual([...lut.data.slice(3, 6)], [1, 0, 0]);  // second entry: red = 1
  assert.deepEqual([...lut.data.slice(21, 24)], [1, 1, 1]);
  assert.deepEqual(lut.min, [0, 0, 0]);
});

test('reads DOMAIN_MIN/MAX and Windows line endings', () => {
  const lut = parseCube(identity2.replace('LUT_3D_SIZE 2', 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 1.5 1.5 1.5\nLUT_3D_SIZE 2').replace(/\n/g, '\r\n'));
  assert.deepEqual(lut.max, [1.5, 1.5, 1.5]);
});

test('rejects bad files', () => {
  assert.throws(() => parseCube('LUT_1D_SIZE 1024\n0 0 0'), /1D LUTs/);
  assert.throws(() => parseCube('0 0 0\n1 1 1'), /LUT_3D_SIZE/);
  assert.throws(() => parseCube('LUT_3D_SIZE 2\n0 0 0\n1 1 1'), /Expected 8 entries, found 2/);
  assert.throws(() => parseCube('LUT_3D_SIZE 2\n' + 'x y z\n'.repeat(8)), /Expected 8/);
});
