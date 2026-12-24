// Fake VISCA-over-TCP PTZ camera (PTZOptics style) for developing without hardware.
// Usage: node tools/mockptz.mjs 5679, then add a "PTZ: PTZOptics / VISCA" camera with host 127.0.0.1:5679.
// Logs every command it receives, and answers ACK + completion and the inquiries the driver uses.
import net from 'node:net';
import { pathToFileURL } from 'node:url';

export function startMockPtz(port = 5679) {
  const s = { power: true, zoom: 0, zoomDrive: 0, afAuto: true, wbMode: 0, kelvin: 5600, tally: false, presets: {}, pan: 0, tilt: 0, menu: false };
  const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
  const hex = (b) => Buffer.from(b).toString('hex').match(/../g).join(' ');
  const nib4 = (v) => [(v >> 12) & 15, (v >> 8) & 15, (v >> 4) & 15, v & 15];

  const ticker = setInterval(() => { if (s.zoomDrive) s.zoom = Math.max(0, Math.min(0x4000, s.zoom + s.zoomDrive * 300)); }, 100);

  function handle(p, sock) {
    const ack = () => sock.write(Buffer.from([0x90, 0x41, 0xff]));
    const done = () => sock.write(Buffer.from([0x90, 0x51, 0xff]));
    const reply = (...d) => sock.write(Buffer.from([0x90, 0x50, ...d, 0xff]));
    const b = [...p];
    if (b[1] === 0x09) {
      const q = hex(b.slice(2, -1));
      if (q === '04 00') return reply(s.power ? 2 : 3);
      if (q === '04 47') return reply(...nib4(s.zoom));
      if (q === '04 38') return reply(s.afAuto ? 2 : 3);
      if (q === '04 35') return reply(s.wbMode);
      if (q === '06 12') return reply(...nib4(s.pan & 0xffff), ...nib4(s.tilt & 0xffff));
      return sock.write(Buffer.from([0x90, 0x60, 0x02, 0xff]));
    }
    const c = hex(b.slice(1, -1));
    let what = 'unknown';
    if (c.startsWith('01 06 01') && s.menu) {
      // With the menu up, pan/tilt drive is the menu cursor.
      const [, , h, v] = b.slice(4, 8);
      what = h === 3 && v === 3 ? 'MENU cursor release' : `MENU ${v === 1 ? 'UP' : v === 2 ? 'DOWN' : h === 1 ? 'LEFT' : 'RIGHT'}`;
    } else if (c.startsWith('01 06 06')) { s.menu = b[4] === 2 ? true : b[4] === 3 ? false : !s.menu; what = `MENU ${s.menu ? 'open' : 'closed'}`; }
    else if (c === '01 7e 01 02 00 01') what = 'MENU ENTER';
    else if (c.startsWith('01 06 01')) {
      const [ps, ts, h, v] = b.slice(4, 8);
      what = h === 3 && v === 3 ? 'PAN/TILT STOP' : `PAN ${h === 1 ? 'L' : h === 2 ? 'R' : '-'}${ps} TILT ${v === 1 ? 'U' : v === 2 ? 'D' : '-'}${ts}`;
      s.pan += h === 1 ? -ps : h === 2 ? ps : 0; s.tilt += v === 1 ? ts : v === 2 ? -ts : 0;
    } else if (c === '01 06 04') { what = 'HOME'; s.pan = 0; s.tilt = 0; }
    else if (c.startsWith('01 04 07')) { const x = b[4]; s.zoomDrive = x === 0 ? 0 : (x >> 4) === 2 ? (x & 7) + 1 : -((x & 7) + 1); what = `ZOOM drive ${s.zoomDrive}`; }
    else if (c.startsWith('01 04 47')) { s.zoom = b.slice(4, 8).reduce((a, n) => (a << 4) | n, 0); what = `ZOOM direct ${s.zoom}`; }
    else if (c.startsWith('01 04 08')) what = `FOCUS ${b[4] === 0 ? 'stop' : (b[4] >> 4) === 2 ? 'far' : 'near'}`;
    else if (c.startsWith('01 04 38')) { s.afAuto = b[4] === 2; what = `AF ${s.afAuto ? 'auto' : 'manual'}`; }
    else if (c === '01 04 18 01') what = 'ONE-PUSH AF';
    else if (c.startsWith('01 04 3f 02')) { what = `RECALL preset ${b[5]}`; Object.assign(s, s.presets[b[5]] || {}); }
    else if (c.startsWith('01 04 3f 01')) { what = `STORE preset ${b[5]}`; s.presets[b[5]] = { pan: s.pan, tilt: s.tilt, zoom: s.zoom }; }
    else if (c.startsWith('01 04 35')) { s.wbMode = b[4]; what = `WB mode ${b[4]}`; }
    else if (c.startsWith('01 04 20')) { s.kelvin = 2500 + ((b[4] << 4) | b[5]) * 100; what = `COLOR TEMP ${s.kelvin}K`; }
    else if (c === '01 04 10 05') what = 'WB ONE-PUSH TRIGGER';
    else if (c.startsWith('01 7e 01 0a 00')) { s.tally = b[6] === 2; what = `TALLY ${s.tally ? 'ON' : 'off'}`; }
    else if (c.startsWith('01 04 00')) { s.power = b[4] === 2; what = `POWER ${s.power ? 'on' : 'standby'}`; }
    log(what.padEnd(26), hex(b));
    ack(); done();
  }

  const server = net.createServer((sock) => {
    log('client connected');
    let rx = Buffer.alloc(0);
    sock.on('data', (d) => {
      rx = Buffer.concat([rx, d]);
      let i;
      while ((i = rx.indexOf(0xff)) >= 0) { const p = rx.subarray(0, i + 1); rx = rx.subarray(i + 1); if (p[0] === 0x81) handle(p, sock); }
    });
    sock.on('error', () => {});
    server.once('close', () => sock.destroy());
  });
  server.on('close', () => clearInterval(ticker));
  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      log(`mock PTZ camera on ${port}`);
      resolve(server);
    });
    server.on('error', reject);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startMockPtz(Number(process.argv[2] || 5679)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
