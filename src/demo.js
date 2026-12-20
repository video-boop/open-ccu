// Virtual demo: fake cameras and a fake ColorBox, started in-process so the
// panel is usable with no hardware. Hardware mode is unchanged when cameras.json
// already lists real cameras, or when OPEN_CCU_DEMO=0.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

export const DEMO_CAMERAS = [
  { id: 'cam1', name: 'Center', host: '127.0.0.1:8451', type: 'rest', atemInput: 1 },
  { id: 'cam2', name: 'Wide', host: '127.0.0.1:8452', type: 'rest', atemInput: 2 },
  { id: 'cam3', name: 'Pulpit PTZ', host: '127.0.0.1:5691', type: 'visca', atemInput: 3 },
  { id: 'cam4', name: 'Choir PTZ', host: '127.0.0.1:5692', type: 'visca', atemInput: 4 },
  { id: 'cam5', name: 'A-Cam', host: '127.0.0.1:9991', type: 'red', atemInput: 5 },
  { id: 'cam6', name: 'Handheld', host: '127.0.0.1:8456', type: 'rest', atemInput: 6 },
];

const MOCKS = [
  { script: 'mockcam.mjs', args: ['8451', 'PYXIS 6K'], port: 8451 },
  { script: 'mockcam.mjs', args: ['8452', 'Cinema Camera 6K'], port: 8452 },
  { script: 'mockptz.mjs', args: ['5691'], port: 5691 },
  { script: 'mockptz.mjs', args: ['5692'], port: 5692 },
  { script: 'mockred.mjs', args: ['9991'], port: 9991 },
  { script: 'mockcam.mjs', args: ['8456', 'URSA Broadcast G2'], port: 8456 },
  { script: 'mockcolorbox.mjs', args: ['8461'], port: 8461 },
];

export function savedCameraCount(file) {
  if (!existsSync(file)) return 0;
  try {
    const list = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

export function demoRequested(env = process.env, cameraCount = 0) {
  const v = String(env.OPEN_CCU_DEMO ?? '').trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  return cameraCount === 0;
}

function portOpen(port) {
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    sock.setTimeout(250);
    sock.on('connect', () => { sock.end(); resolve(true); });
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.on('error', () => resolve(false));
  });
}

async function waitForPort(port, label) {
  for (let i = 0; i < 50; i++) {
    if (await portOpen(port)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Virtual demo: ${label} did not start on port ${port}`);
}

export async function startDemoDevices(root) {
  const children = [];
  for (const mock of MOCKS) {
    if (await portOpen(mock.port)) continue;
    const child = spawn(process.execPath, [join(root, 'tools', mock.script), ...mock.args], {
      stdio: 'ignore',
      env: process.env,
    });
    child.on('exit', (code, signal) => {
      if (code && code !== 0) console.error(`Virtual demo: ${mock.script} exited (${signal || code})`);
    });
    children.push(child);
  }
  const stop = () => { for (const child of children) { try { child.kill(); } catch { /* already gone */ } } };
  process.on('exit', stop);
  process.on('SIGINT', () => { stop(); process.exit(0); });
  process.on('SIGTERM', () => { stop(); process.exit(0); });
  await Promise.all(MOCKS.map((m) => waitForPort(m.port, m.script)));
  return { cameras: DEMO_CAMERAS, stop };
}
