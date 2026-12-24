// Open CCU: local web server that controls several Blackmagic cameras at once.
// The browser talks only to this server; the server talks to the cameras and the ATEM.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Registry, menuSupport } from './src/registry.js';
import { AtemLink } from './src/atem.js';
import { createLibrary } from './src/library.js';
import { createActions } from './src/actions.js';
import { createLutRouting } from './src/lutrouting.js';
import { createSurfaces } from './src/surfaces.js';
import { demoRequested, savedCameraCount, startDemoDevices } from './src/demo.js';

const hosted = !!(process.env.PORT || process.env.VERCEL || process.env.OPEN_CCU_PUBLIC);

const APP_ROOT = dirname(fileURLToPath(import.meta.url));
// Desktop builds keep cameras, looks and LUTs in a writable user folder.
const DATA_ROOT = process.env.OPEN_CCU_DATA || APP_ROOT;
if (DATA_ROOT !== APP_ROOT) mkdirSync(DATA_ROOT, { recursive: true });
const PORT = Number(process.env.PORT || 8420);
// Local default stays on loopback. Hosted apps set PORT and need 0.0.0.0.
const HOST = process.env.HOST || (hosted ? '0.0.0.0' : '127.0.0.1');
const SETTINGS_FILE = join(DATA_ROOT, 'settings.json');
const CAMERAS_FILE = join(DATA_ROOT, 'cameras.json');
const DEMO = demoRequested(process.env, savedCameraCount(CAMERAS_FILE));

const settings = existsSync(SETTINGS_FILE) ? JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) : {};
const saveSettings = () => { try { writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch { /* hosted filesystem may be read-only */ } };
const registry = new Registry(CAMERAS_FILE, { load: !DEMO });
const atem = new AtemLink();

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.txt': 'text/plain', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };
const SAFE_PATH = /^(\/[A-Za-z0-9_]+)+$/;
const MENU_PATH = /^\/camera\/menu(\/|$)/; // a camera's own on-screen menu: one camera at a time
const clients = new Set();
let demoServers = [];
let stopping = false;

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(data === undefined ? '' : JSON.stringify(data));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- tally ----------
// Work out each camera's tally from the ATEM and push changes to the cameras.
const lastTally = new Map(); // camId -> status sent
function tallies() {
  return Object.fromEntries([...registry.cameras.values()].map((c) => [c.id, atem.tallyFor(c.atemInput)]));
}
function syncTally() {
  const t = tallies();
  for (const [id, status] of Object.entries(t)) {
    const cam = registry.cameras.get(id);
    const managed = cam.atemInput || lastTally.has(id); // leave cameras we never mapped alone
    if (!managed || lastTally.get(id) === status) continue;
    lastTally.set(id, status);
    if (cam.type !== 'ble' && cam.connected) { // Bluetooth has no tally
      cam.request('PUT', '/camera/tallyStatus', { status }).catch(() => lastTally.delete(id));
    }
    if (!cam.atemInput && status === 'None') lastTally.delete(id);
  }
  broadcast('atem', { ...atem.status(), tally: t });
}
atem.on('change', syncTally);
registry.on('list', syncTally);
// A camera that reconnects needs its tally sent again.
registry.on('change', ({ id, connected }) => { if (connected) { lastTally.delete(id); syncTally(); } });

registry.on('change', (delta) => broadcast('change', delta));
registry.on('list', () => broadcast('list', registry.list()));
if (!DEMO && settings.atem?.host) atem.connect(settings.atem.host);
const library = createLibrary(DATA_ROOT, registry, (kind) => broadcast('library', { kind }));
const serverTally = (cam) => (cam.atemInput && atem.connected ? atem.tallyFor(cam.atemInput) : cam.state['/camera/tallyStatus']?.status) || 'None';
const actions = createActions(registry, atem, serverTally);
const lutRouting = createLutRouting(DATA_ROOT, registry, (state) => broadcast('lut', state));
const surfaces = createSurfaces({ settings, saveSettings, registry, atem, actions, tallyOf: serverTally, broadcast });

// Only this page (or tools like Companion, which send no Origin) may change things.
// Blocks other websites open in the same browser from driving the cameras.
function crossSite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return true;
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !!origin;
  try { return new URL(origin).host !== req.headers.host; } catch { return true; }
}

// ---------- requests ----------
async function control(id, method, path, body) {
  const cam = registry.cameras.get(id);
  if (!cam) throw Object.assign(new Error('No such camera'), { status: 404 });
  if (!SAFE_PATH.test(path)) throw Object.assign(new Error('Bad path'), { status: 400 });
  if (MENU_PATH.test(path)) {
    const menu = menuSupport(cam);
    if (!menu.supported) throw Object.assign(new Error(menu.reason), { status: 501 });
  }
  return cam.request(method, path, body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      req.socket.setNoDelay?.(true);
      res.flushHeaders?.();
      res.write(`: connected\n\n`);
      res.write(`event: mode\ndata: ${JSON.stringify({ demo: DEMO })}\n\n`);
      res.write(`event: list\ndata: ${JSON.stringify(registry.list())}\n\n`);
      res.write(`event: atem\ndata: ${JSON.stringify({ ...atem.status(), tally: tallies() })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (p.startsWith('/api/') && crossSite(req)) return send(res, 403, { error: 'Cross-site request blocked' });
    if (await actions(req, res, url)) return;
    if (await lutRouting(req, res, p)) return;
    if (await surfaces(req, res, p)) return;
    if (await library(req, res, p)) return;
    if (p === '/api/mode' && req.method === 'GET') return send(res, 200, { demo: DEMO });
    if (p === '/api/cameras' && req.method === 'GET') return send(res, 200, registry.list());
    if (p === '/api/cameras' && req.method === 'POST') return send(res, 201, registry.describe(registry.add(await readBody(req))));

    let m = p.match(/^\/api\/cameras\/([\w-]+)$/);
    if (m && req.method === 'DELETE') { registry.remove(m[1]); return send(res, 204); }
    if (m && req.method === 'PATCH') return send(res, 200, registry.update(m[1], await readBody(req)));

    // /api/cameras/:id/control/<camera API path>
    m = p.match(/^\/api\/cameras\/([\w-]+)\/control(\/.*)$/);
    if (m) return send(res, 200, await control(m[1], req.method, m[2], await readBody(req)));

    // /api/group/control/<path>  body: { ids: [...], body: {...} } -> same command to many cameras
    m = p.match(/^\/api\/group\/control(\/.*)$/);
    if (m && (req.method === 'PUT' || req.method === 'POST')) {
      if (MENU_PATH.test(m[1])) return send(res, 400, { error: 'Camera menus are driven one camera at a time' });
      const { ids = [], body } = (await readBody(req)) || {};
      const results = await Promise.allSettled(ids.map((id) => control(id, req.method, m[1], body)));
      return send(res, 200, results.map((r, i) => ({ id: ids[i], ok: r.status === 'fulfilled', error: r.reason?.message })));
    }

    // ATEM
    if (p === '/api/atem' && req.method === 'GET') return send(res, 200, atem.status());
    if (p === '/api/atem' && req.method === 'PUT') {
      const { host = '' } = (await readBody(req)) || {};
      if (host && !/^[A-Za-z0-9.\-]+$/.test(host)) return send(res, 400, { error: 'Invalid host' });
      settings.atem = { host };
      saveSettings();
      atem.connect(host);
      return send(res, 200, atem.status());
    }
    m = p.match(/^\/api\/atem\/(preview|program|cut|auto)$/);
    if (m && req.method === 'POST') {
      const { input } = (await readBody(req)) || {};
      if ((m[1] === 'preview' || m[1] === 'program') && !Number.isInteger(input)) return send(res, 400, { error: 'input required' });
      await { preview: () => atem.setPreview(input), program: () => atem.setProgram(input), cut: () => atem.cut(), auto: () => atem.auto() }[m[1]]();
      return send(res, 204);
    }

    // Static files
    const file = join(APP_ROOT, 'public', p === '/' ? 'index.html' : p);
    if (!file.startsWith(join(APP_ROOT, 'public'))) return send(res, 403);
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT') return send(res, 404, { error: 'Not found' });
    send(res, err.status || 502, { error: err.message });
  }
});

function listenPort() {
  const addr = server.address();
  return addr && typeof addr === 'object' ? addr.port : PORT;
}

export function openCcuInfo() {
  return { port: listenPort(), host: HOST, demo: DEMO };
}

function closeHttpServer(httpServer) {
  return new Promise((resolve) => {
    if (!httpServer.listening) return resolve();
    httpServer.closeAllConnections?.();
    httpServer.close(() => resolve());
  });
}

export async function stopOpenCcu() {
  if (stopping) return;
  stopping = true;
  for (const res of clients) {
    try { res.end(); } catch { /* already closed */ }
  }
  clients.clear();
  registry.closeAll();
  atem.disconnect();
  surfaces.close?.();
  await Promise.all(demoServers.map((mock) => closeHttpServer(mock)));
  demoServers = [];
  await closeHttpServer(server);
}

async function boot() {
  if (DEMO) {
    const demo = await startDemoDevices();
    demoServers = demo.servers;
    for (const cam of demo.cameras) registry.start({ ...cam, virtual: true });
    registry.emit('list');
    atem.connectVirtual({
      inputs: demo.cameras.map((c) => ({ id: c.atemInput, name: c.name })),
      program: [1],
      preview: [3],
    });
    console.log('Virtual demo: six simulated cameras, no hardware required');
  }
  // Vercel already binds the exported server. Listening again crashes the function.
  if (!process.env.VERCEL) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, HOST, () => {
        server.off('error', reject);
        console.log(`Open CCU running at http://${HOST}:${listenPort()}${DEMO ? ' (virtual demo)' : ''}`);
        resolve();
      });
    });
  }
}

await boot();

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const halt = () => { stopOpenCcu().finally(() => process.exit(0)); };
  process.on('SIGINT', halt);
  process.on('SIGTERM', halt);
}

export default server;
