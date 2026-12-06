// Print TSL 3.1 tally packets, to check tally output without a Cyanview RCP or multiviewer.
// Usage: node tools/tsllisten.mjs 4000, then add a tally target 127.0.0.1:4000 in Open CCU's Panels.
import dgram from 'node:dgram';

const port = Number(process.argv[2] || 4000);
const last = new Map();
const sock = dgram.createSocket('udp4');
sock.on('message', (b) => {
  if (b.length !== 18) return;
  const addr = b[0] & 0x7f, c = b[1];
  const t = [1, 2, 4, 8].map((bit, i) => (c & bit ? `T${i + 1}` : '')).filter(Boolean).join('+') || 'off';
  const text = b.subarray(2).toString('ascii').trim();
  const line = `address ${addr} ${t.padEnd(6)} "${text}"`;
  if (last.get(addr) !== line) { last.set(addr, line); console.log(new Date().toISOString().slice(11, 23), line); }
});
sock.bind(port, '127.0.0.1', () => console.log(`TSL 3.1 listener on UDP ${port}`));
