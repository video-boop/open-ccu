// Look library (Blackmagic camera preset .cset files) and viewing LUTs (.cube).
// Files live in ./looks and ./luts next to server.js.
//
//   GET    /api/looks                          list looks
//   POST   /api/looks            X-Filename    import a .cset (raw body)
//   GET    /api/looks/:name                    download
//   DELETE /api/looks/:name
//   POST   /api/looks/:name/apply  {ids}       upload to cameras and make it active
//   POST   /api/cameras/:id/presets/:name/save     save the camera's current state as a preset on the camera
//   POST   /api/cameras/:id/presets/:name/recall   make a preset on the camera active
//   POST   /api/cameras/:id/presets/:name/capture  copy a preset from the camera into the library
//   GET/POST/DELETE /api/luts[/:name]          same for .cube viewing LUTs
import { mkdir, readdir, readFile, writeFile, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';

const KINDS = {
  looks: { ext: '.cset', max: 2 * 1024 * 1024, type: 'application/octet-stream' },
  luts: { ext: '.cube', max: 8 * 1024 * 1024, type: 'text/plain' },
};
const SAFE = /^[\w\- ().]{1,80}$/;

const err = (status, message) => Object.assign(new Error(message), { status });
function checkName(name, kind) {
  if (!SAFE.test(name) || name.includes('..') || !name.toLowerCase().endsWith(KINDS[kind].ext)) {
    throw err(400, `File name must be letters, numbers, spaces, - _ ( ) and end in ${KINDS[kind].ext}`);
  }
  return name;
}
async function readRaw(req, max) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw err(413, 'File too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}
const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };

export function createLibrary(root, registry, onChange = () => {}) {
  const dir = (kind) => join(root, kind);

  async function list(kind) {
    await mkdir(dir(kind), { recursive: true });
    const names = (await readdir(dir(kind))).filter((n) => n.toLowerCase().endsWith(KINDS[kind].ext)).sort();
    return Promise.all(names.map(async (name) => {
      const s = await stat(join(dir(kind), name));
      return { name, size: s.size, modified: s.mtime.toISOString() };
    }));
  }

  async function save(kind, name, buf) {
    checkName(name, kind);
    if (kind === 'luts' && !/LUT_3D_SIZE\s+\d+/i.test(buf.toString('utf8', 0, Math.min(buf.length, 4096)))) {
      throw err(400, 'Not a 3D .cube LUT (no LUT_3D_SIZE line)');
    }
    await mkdir(dir(kind), { recursive: true });
    await writeFile(join(dir(kind), name), buf);
    onChange(kind);
    return { name, size: buf.length };
  }

  const restCamera = (id) => {
    const cam = registry.cameras.get(id);
    if (!cam) throw err(404, 'No such camera');
    if (!cam.requestRaw) throw err(501, `${cam.name} doesn't support camera presets`);
    return cam;
  };

  // Returns true when the request was handled here.
  return async function handle(req, res, p) {
    let m;
    if ((m = p.match(/^\/api\/(looks|luts)$/))) {
      const kind = m[1];
      if (req.method === 'GET') return json(res, 200, await list(kind)), true;
      if (req.method === 'POST') {
        const name = decodeURIComponent(req.headers['x-filename'] || '');
        return json(res, 201, await save(kind, name, await readRaw(req, KINDS[kind].max))), true;
      }
    }
    if ((m = p.match(/^\/api\/(looks|luts)\/([^/]+)$/))) {
      const kind = m[1], name = checkName(decodeURIComponent(m[2]), kind);
      if (req.method === 'GET') {
        const data = await readFile(join(dir(kind), name));
        res.writeHead(200, { 'Content-Type': KINDS[kind].type, 'Content-Disposition': `attachment; filename="${name}"` });
        return res.end(data), true;
      }
      if (req.method === 'DELETE') { await unlink(join(dir(kind), name)); onChange(kind); return json(res, 204), true; }
    }
    if ((m = p.match(/^\/api\/looks\/([^/]+)\/apply$/)) && req.method === 'POST') {
      const name = checkName(decodeURIComponent(m[1]), 'looks');
      const data = await readFile(join(dir('looks'), name));
      let raw = ''; for await (const c of req) raw += c;
      const { ids = [] } = raw ? JSON.parse(raw) : {};
      const results = await Promise.allSettled(ids.map(async (id) => {
        const cam = restCamera(id);
        await cam.requestRaw('POST', '/presets', {
          body: data,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"` },
        });
        await cam.request('PUT', '/presets/active', { preset: name });
      }));
      return json(res, 200, results.map((r, i) => ({ id: ids[i], ok: r.status === 'fulfilled', error: r.reason?.message }))), true;
    }
    if ((m = p.match(/^\/api\/cameras\/([\w-]+)\/presets\/([^/]+)\/(save|recall|capture)$/)) && req.method === 'POST') {
      const cam = restCamera(m[1]);
      const name = checkName(decodeURIComponent(m[2]), 'looks');
      const path = `/presets/${encodeURIComponent(name)}`;
      if (m[3] === 'save') await cam.requestRaw('PUT', path);
      if (m[3] === 'recall') await cam.request('PUT', '/presets/active', { preset: name });
      if (m[3] === 'capture') return json(res, 201, await save('looks', name, await cam.requestRaw('GET', path))), true;
      return json(res, 204), true;
    }
    return false;
  };
}
