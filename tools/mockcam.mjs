// Fake Blackmagic REST camera for UI testing (no hardware). Usage: node tools/mockcam.mjs 8421 "Mock Cam", then add camera host 127.0.0.1:8421
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// opts.power: what /camera/power reports. opts.media: the card in the working set.
export function startMockCam(port = 8421, name = 'Mock Cam', opts = {}) {
  const media = opts.media ?? { deviceName: 'SD1', volume: 'A001', remainingRecordTime: 4320, totalSpace: 256e9, remainingSpace: 180e9, clipCount: 12 };
  const state = {
    '/camera/tallyStatus': { status: 'None' }, '/camera/colorBars': { enabled: false },
    '/transports/0/record': { recording: false },
    '/video/iso': { iso: 800 }, '/video/shutter': { shutterAngle: 18000 },
    '/video/whiteBalance': { whiteBalance: 5600 }, '/video/whiteBalanceTint': { whiteBalanceTint: 0 },
    '/lens/iris': { normalised: 0.42, apertureStop: 4 }, '/lens/focus': { normalised: 0.5 }, '/lens/zoom': { normalised: 0.2 },
    '/colorCorrection/lift': { red: 0, green: 0, blue: 0, luma: 0 },
    '/colorCorrection/gamma': { red: 0, green: 0, blue: 0, luma: 0 },
    '/colorCorrection/gain': { red: 1, green: 1, blue: 1, luma: 1 },
    '/colorCorrection/offset': { red: 0, green: 0, blue: 0, luma: 0 },
    '/colorCorrection/contrast': { adjust: 1, pivot: 0.5 }, '/colorCorrection/color': { hue: 0, saturation: 1 },
    '/colorCorrection/lumaContribution': { lumaContribution: 1 },
    '/monitoring/LCD/displayLUT': { enabled: true }, '/monitoring/MainSDI/displayLUT': { enabled: false },
    '/monitoring/FrontUSBC/displayLUT': { enabled: false },
    '/presets': { presets: ['Interview.cset'] }, '/presets/active': { preset: 'default' },
    '/media/workingset': { size: 1, workingset: [{ index: 0, activeDisk: true, ...media }] },
  };
  // Not every model reports power; the field names here are a best guess (UNVERIFIED).
  if (opts.power) state['/camera/power'] = opts.power;
  const presetFiles = { 'Interview.cset': Buffer.from('<preset name="Interview"/>') };
  const emit = (p) => { for (const so of sockets) so.write(frame({ type: 'event', data: { action: 'propertyValueChanged', property: p, value: state[p] } })); };
  const caps = {
    '/system/product': { productName: name },
    '/video/supportedISOs': { supportedISOs: [100, 200, 400, 800, 1600, 3200, 6400] },
    '/video/supportedShutters': { shutterAngles: [9000, 17280, 18000, 27000, 36000] },
    '/monitoring/display': { displays: ['LCD', 'MainSDI', 'FrontUSBC'] },
  };
  const sockets = new Set();
  const frame = (obj) => {
    const p = Buffer.from(JSON.stringify(obj));
    const h = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
    return Buffer.concat([h, p]);
  };
  const unmask = (buf) => {
    let len = buf[1] & 127, off = 2;
    if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
    const mask = buf.subarray(off, off + 4); off += 4;
    const data = Buffer.from(buf.subarray(off, off + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    return data.toString();
  };

  const server = createServer(async (req, res) => {
    const path = req.url.replace('/control/api/v1', '');
    const pm = decodeURIComponent(path).match(/^\/presets\/(.+\.cset)$/);
    if (pm) {
      if (req.method === 'GET') { const b = presetFiles[pm[1]]; res.writeHead(b ? 200 : 404); return res.end(b || ''); }
      if (req.method === 'PUT') {
        presetFiles[pm[1]] = Buffer.from(`<preset name="${pm[1]}" iso="${state['/video/iso'].iso}"/>`);
        state['/presets'] = { presets: Object.keys(presetFiles) }; emit('/presets'); res.writeHead(204); return res.end();
      }
    }
    if (path === '/presets' && req.method === 'POST') {
      const file = (req.headers['content-disposition'] || '').match(/filename="([^"]+)"/)?.[1];
      if (!file) { res.writeHead(400); return res.end(); }
      const chunks = []; for await (const c of req) chunks.push(c);
      presetFiles[file] = Buffer.concat(chunks);
      state['/presets'] = { presets: Object.keys(presetFiles) }; emit('/presets');
      console.log(`preset uploaded: ${file} (${presetFiles[file].length} bytes)`);
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ presetAdded: file.replace(/\.cset$/, '') }));
    }
    if (req.method === 'GET') {
      const v = state[path] ?? caps[path];
      res.writeHead(v ? 200 : 404, { 'Content-Type': 'application/json' });
      return res.end(v ? JSON.stringify(v) : '');
    }
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    if (path === '/video/whiteBalance/doAuto') body.whiteBalance = 5000;
    const target = path === '/video/whiteBalance/doAuto' ? '/video/whiteBalance' : path;
    if (!state[target]) { res.writeHead(501); return res.end(); }
    state[target] = { ...state[target], ...body };
    for (const s of sockets) s.write(frame({ type: 'event', data: { action: 'propertyValueChanged', property: target, value: state[target] } }));
    res.writeHead(204); res.end();
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    server.once('close', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
    socket.write(frame({ type: 'event', data: { action: 'websocketOpened' } }));
    socket.on('data', (buf) => {
      if ((buf[0] & 15) === 8) return socket.end();
      const msg = JSON.parse(unmask(buf));
      if (msg.data.action === 'listProperties') socket.write(frame({ type: 'response', data: { action: 'listProperties', properties: Object.keys(state) } }));
      if (msg.data.action === 'subscribe') {
        const values = Object.fromEntries(msg.data.properties.map((p) => [p, state[p]]));
        socket.write(frame({ type: 'response', data: { action: 'subscribe', properties: msg.data.properties, values, success: true } }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      console.log(`mock camera "${name}" on ${port}`);
      resolve(server);
    });
    server.on('error', reject);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startMockCam(Number(process.argv[2] || 8421), process.argv[3] || 'Mock Cam').catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
