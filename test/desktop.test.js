import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { findOpenPort, lanIPv4, lanUrl, localUrl, portFree } from '../desktop/lan.js';

test('local and LAN URLs use the chosen port', () => {
  assert.equal(localUrl(8420), 'http://127.0.0.1:8420');
  assert.equal(lanUrl(9001, ['10.0.0.8', '192.168.1.4']), 'http://10.0.0.8:9001');
  assert.equal(lanUrl(8420, []), 'http://127.0.0.1:8420');
});

test('lanIPv4 skips loopback and keeps external IPv4 addresses', () => {
  const addrs = lanIPv4({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '192.168.10.20', family: 'IPv4', internal: false },
    ],
  });
  assert.deepEqual(addrs, ['192.168.10.20']);
});

test('findOpenPort skips a busy default port', async () => {
  const blocker = createServer();
  await new Promise((resolve, reject) => {
    blocker.listen(18420, '0.0.0.0', resolve);
    blocker.on('error', reject);
  });
  try {
    assert.equal(await portFree(18420), false);
    const port = await findOpenPort(18420, '0.0.0.0', 10);
    assert.notEqual(port, 18420);
    assert.equal(await portFree(port), true);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});
