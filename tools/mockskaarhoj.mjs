// Fake SKAARHOJ panel in Raw Panel mode (ASCII v1), for developing without hardware.
// Usage: node tools/mockskaarhoj.mjs 9923 8499
//   - Raw Panel TCP server on 9923: add it in Open CCU's Panels as 127.0.0.1:9923
//   - Press "buttons" over HTTP: curl -X POST "http://127.0.0.1:8499/press?line=HWC%2313%3DDown"
// It prints every feedback line Open CCU sends (LEDs, colours, display text).
// For a full visual panel, use SKAARHOJ's free Raw Panel Dummies instead.
import net from 'node:net';
import { createServer } from 'node:http';

const [port = 9923, httpPort = 8499] = process.argv.slice(2).map(Number);
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const clients = new Set();

net.createServer((sock) => {
  clients.add(sock);
  log('host connected');
  let rx = '';
  sock.setEncoding('ascii');
  sock.on('data', (d) => {
    rx += d;
    let i;
    while ((i = rx.indexOf('\n')) >= 0) {
      const line = rx.slice(0, i).trim(); rx = rx.slice(i + 1);
      if (!line) continue;
      if (line === 'list') { sock.write('_model=MockRCP\n_serial=0000\nlist\n'); log('<- list'); continue; }
      if (line === 'ping') { sock.write('ack\n'); continue; }
      log('<-', line);
    }
  });
  sock.on('close', () => clients.delete(sock));
  sock.on('error', () => clients.delete(sock));
}).listen(port, '127.0.0.1', () => log(`mock SKAARHOJ Raw Panel on ${port}, press API on ${httpPort}`));

createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const line = url.searchParams.get('line');
  if (req.method !== 'POST' || url.pathname !== '/press' || !/^HWC#\d+(\.\d+)?=/.test(line || '')) { res.writeHead(400); return res.end('POST /press?line=HWC#12=Down'); }
  for (const s of clients) s.write(`${line}\n`);
  log('->', line);
  res.end('ok');
}).listen(httpPort, '127.0.0.1');
