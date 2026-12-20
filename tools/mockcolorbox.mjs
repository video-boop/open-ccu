// Fake AJA ColorBox (the parts of its REST API that Open CCU uses), for developing without hardware.
// Usage: node tools/mockcolorbox.mjs 8431, then add a LUT device "AJA ColorBox" with host 127.0.0.1:8431.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export function startMockColorBox(port = 8431) {
  const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
  const library = Array.from({ length: 16 }, () => ({ userName: '', fileName: '' }));
  library[0] = { userName: 'Rec709 Show LUT', fileName: 'Rec709 Show LUT.cube' };
  const stages = { lut3d_1: { enabled: false, libraryEntry: 0, dynamic: false } };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
    if (req.url === '/v2/3dLutLibrary' && req.method === 'GET') return send(200, library);
    if (req.url === '/v2/pipelineStages' && req.method === 'GET') return send(200, stages);
    if (req.url === '/v2/pipelineStages' && req.method === 'PUT') {
      const b = JSON.parse(body.toString());
      Object.assign(stages.lut3d_1, b.lut3d_1 || {});
      log('PIPELINE lut3d_1', JSON.stringify(stages.lut3d_1));
      return send(200);
    }
    if (req.url === '/v2/upload' && req.method === 'POST') {
      const text = body.toString('latin1');
      const field = (n) => text.match(new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`))?.[1];
      const fileName = text.match(/filename="([^"]+)"/)?.[1];
      const entry = Number(field('entry'));
      if (field('kind') !== 'lut_3d' || !fileName || !(entry >= 0 && entry < 16)) { res.writeHead(400); return res.end('bad upload'); }
      library[entry] = { userName: fileName.replace(/\.cube$/i, ''), fileName };
      log(`UPLOAD ${fileName} -> slot ${entry} (${body.length} bytes)`);
      res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok');
    }
    send(404, { error: 'not in mock' });
  });
  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      log(`mock ColorBox on ${port}`);
      resolve(server);
    });
    server.on('error', reject);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startMockColorBox(Number(process.argv[2] || 8431)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
