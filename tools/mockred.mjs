// Fake RED camera speaking RCP2 JSON over WebSocket, for developing without hardware.
// Usage: node tools/mockred.mjs 9999, then add a "RED" camera with host 127.0.0.1:9999.
// Logs every rcp_set it receives. Real cameras listen on port 9998.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function startMockRed(port = 9999) {
  const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
  const p = {
    RECORD_STATE: 0, ISO: 800, COLOR_TEMPERATURE: 5600, TINT: 0, ENABLE_CAMERA_LUT_SDI_1: 1, ENABLE_CAMERA_LUT_SDI_2: 0,
    EXTERNAL_TALLY_STATE: 0, EXTERNAL_TALLY_1_COLOR: 0, EXTERNAL_TALLY_2_COLOR: 0,
  };
  const text = {
    EXPOSURE_DISPLAY: '1/48', APERTURE: 'T 2.8', ND: 'Clear', SENSOR_FRAME_RATE: '23.98', RECORD_FORMAT: '6K 17:9',
    RECORD_CODEC: 'R3D HQ', APPLIED_CAMERA_LUT: 'RWG_Log3G10 to REC709_BT1886', CLIP_DURATION: '00:00:00', TIMECODE: '01:00:00:00',
    MEDIA_REMAINING: '58 min',
  };
  const sockets = new Set();
  let frames = 0;

  const frame = (obj) => {
    const d = Buffer.from(JSON.stringify(obj));
    const h = d.length < 126 ? Buffer.from([0x81, d.length]) : Buffer.from([0x81, 126, d.length >> 8, d.length & 255]);
    return Buffer.concat([h, d]);
  };
  const cur = (id) => (id in p
    ? { type: 'rcp_cur_int', id, cur: { val: p[id] }, edit_info: id === 'TINT' ? { divider: 1000 } : undefined }
    : { type: 'rcp_cur_str', id, display: { str: text[id] } });
  const broadcast = (id) => { for (const s of sockets) s.write(frame(cur(id))); };

  const ticker = setInterval(() => {
    frames++;
    const f = frames % 24, sec = Math.floor(frames / 24);
    text.TIMECODE = `01:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
    broadcast('TIMECODE');
  }, 1000 / 24 * 6);

  function handle(sock, msg) {
    if (msg.type === 'rcp_config') { log(`client: ${msg.client?.name}`); return sock.write(frame({ type: 'rcp_session', status: 'open', data: 'abc123' })); }
    if (msg.type === 'rcp_session') return;
    if (msg.type === 'rcp_get' && msg.id === 'CAMERA_INFO') {
      return sock.write(frame({ type: 'rcp_cur_cam_info', name: 'A-CAM', camera_type: { str: 'KOMODO-X', num: 12 }, version: { str: '1.9.2' } }));
    }
    if (msg.type === 'rcp_get' && (msg.id in p || msg.id in text)) return sock.write(frame(cur(msg.id)));
    if (msg.type === 'rcp_set') {
      log('SET', msg.id, msg.value);
      if (msg.id === 'RECORD_STATE') p.RECORD_STATE = msg.value === 2 ? (p.RECORD_STATE ? 0 : 1) : msg.value;
      else if (msg.id in p) p[msg.id] = msg.value;
      if (msg.id in p) broadcast(msg.id);
    }
  }

  const server = createServer();
  server.on('close', () => clearInterval(ticker));
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    server.once('close', () => socket.destroy());
    let rx = Buffer.alloc(0);
    socket.on('data', (d) => {
      rx = Buffer.concat([rx, d]);
      while (rx.length >= 6) {
        if ((rx[0] & 15) === 8) { socket.end(); return; }
        let len = rx[1] & 127, off = 2;
        if (len === 126) { len = rx.readUInt16BE(2); off = 4; }
        if (rx.length < off + 4 + len) return;
        const mask = rx.subarray(off, off + 4);
        const data = Buffer.from(rx.subarray(off + 4, off + 4 + len));
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        rx = rx.subarray(off + 4 + len);
        try { handle(socket, JSON.parse(data.toString())); } catch { /* ignore */ }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      log(`mock RED camera on ${port}`);
      resolve(server);
    });
    server.on('error', reject);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startMockRed(Number(process.argv[2] || 9999)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
