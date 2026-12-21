// Helpers for the desktop wrapper: pick a free local port and build LAN URLs
// so a tablet on the show network can open the same panel.
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';

export const DEFAULT_PORT = 8420;

export function portFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function findOpenPort(preferred = DEFAULT_PORT, host = '0.0.0.0', span = 50) {
  const start = Number(preferred) || DEFAULT_PORT;
  for (let port = start; port < start + span; port++) {
    if (await portFree(port, host)) return port;
  }
  return 0;
}

export function lanIPv4(ifaces = networkInterfaces()) {
  const found = [];
  for (const list of Object.values(ifaces)) {
    for (const addr of list || []) {
      const family = addr.family === 4 || addr.family === 'IPv4';
      if (family && !addr.internal && addr.address) found.push(addr.address);
    }
  }
  return found;
}

export function localUrl(port) {
  return `http://127.0.0.1:${port}`;
}

export function lanUrl(port, addresses = lanIPv4()) {
  const host = addresses[0] || '127.0.0.1';
  return `http://${host}:${port}`;
}
