// Regenerate the README screenshots from a demo instance (simulated cameras, no hardware).
// 1. Start the fake cameras and a demo server (see docs/DEMO.md), open with ?demo.
// 2. Start Edge/Chrome headless with --remote-debugging-port=9333 --disable-renderer-backgrounding
//    --disable-background-timer-throttling --autoplay-policy=no-user-gesture-required
// 3. node tools/screenshots.mjs 9333 docs/images
import { writeFileSync } from 'node:fs';

const [port, out] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const mid = ++id;
  pending.set(mid, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
  ws.send(JSON.stringify({ id: mid, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S('Page.enable');
await S('Page.bringToFront');
await S('Emulation.setFocusEmulationEnabled', { enabled: true });
await S('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false });

const evaluate = async (expr) => (await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
async function shot(name, clip) {
  const { data } = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
  writeFileSync(`${out}/${name}.png`, Buffer.from(data, 'base64'));
  console.log('saved', name, clip ? `${Math.round(clip.width)}x${Math.round(clip.height)}` : 'full');
}
const rect = (sel) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x - 6, y: r.y - 6 + scrollY, width: r.width + 12, height: r.height + 12 }; })()`);
const fullHeight = () => evaluate('document.documentElement.scrollHeight');

// 1. Overview: six RCP strips with simulated video and tally.
await S('Page.navigate', { url: 'http://127.0.0.1:8440/?demo' });
await sleep(6000);
await S('Emulation.setDeviceMetricsOverride', { width: 1600, height: await fullHeight(), deviceScaleFactor: 1, mobile: false });
await sleep(800);
await shot('overview');
await shot('strip-blackmagic', await rect('.strip[data-id="cam1"]'));
await shot('strip-ptz', await rect('.strip[data-id="cam3"]'));
await shot('strip-red', await rect('.strip[data-id="cam5"]'));

// 2. Paint page on a different tab (GAMMA) for the handheld camera.
await evaluate(`[...document.querySelectorAll('.strip[data-id="cam6"] .tab')].find(b => b.textContent === 'GAMMA').click()`);
await sleep(500);
await shot('strip-paint-gamma', await rect('.strip[data-id="cam6"]'));

// 3. LUT routing panel open.
await S('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false });
await S('Page.navigate', { url: 'http://127.0.0.1:8440/?demo&panel=luts' });
await sleep(6000);
await shot('lut-routing', await rect('#lut-panel'));
await S('Emulation.setDeviceMetricsOverride', { width: 1600, height: await fullHeight(), deviceScaleFactor: 1, mobile: false });
await sleep(600);
await shot('overview-luts');

// 4. Header (switcher, looks, LUTs, video).
// (header crop omitted)

await send('Target.closeTarget', { targetId });
ws.close();
process.exit(0);
