// Virtual demo: fake cameras and a fake ColorBox, started in-process so the
// panel is usable with no hardware. Hardware mode is unchanged when cameras.json
// already lists real cameras, or when OPEN_CCU_DEMO=0.
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { startMockCam } from '../tools/mockcam.mjs';
import { startMockPtz } from '../tools/mockptz.mjs';
import { startMockRed } from '../tools/mockred.mjs';
import { startMockColorBox } from '../tools/mockcolorbox.mjs';


export const DEMO_CAMERAS = [
  { id: 'cam1', name: 'Cam 1 Wide', host: '127.0.0.1:8451', type: 'rest', atemInput: 1 },
  { id: 'cam2', name: 'Cam 2 Lead', host: '127.0.0.1:8452', type: 'rest', atemInput: 2 },
  { id: 'cam3', name: 'Cam 3 Band/Keys', host: '127.0.0.1:5691', type: 'visca', atemInput: 3 },
  { id: 'cam4', name: 'Cam 4 Vocals', host: '127.0.0.1:5692', type: 'visca', atemInput: 4 },
  { id: 'cam5', name: 'Cam 5 Crowd', host: '127.0.0.1:9991', type: 'red', atemInput: 5 },
  { id: 'cam6', name: 'Cam 6 Stage', host: '127.0.0.1:8456', type: 'rest', atemInput: 6 },
];

const MOCKS = [
  { start: () => startMockCam(8451, 'PYXIS 6K', { power: { source: 'AC' } }), port: 8451, label: 'mockcam' },
  { start: () => startMockCam(8452, 'Cinema Camera 6K', { power: { source: 'Battery', batteries: [{ chargeRemainingPercent: 72 }] }, media: { deviceName: 'CFast1', volume: 'B002', remainingRecordTime: 1500, totalSpace: 128e9, remainingSpace: 22e9, clipCount: 41 } }), port: 8452, label: 'mockcam' },
  { start: () => startMockPtz(5691), port: 5691, label: 'mockptz' },
  { start: () => startMockPtz(5692), port: 5692, label: 'mockptz' },
  { start: () => startMockRed(9991), port: 9991, label: 'mockred' },
  { start: () => startMockCam(8456, 'URSA Broadcast G2'), port: 8456, label: 'mockcam' },
  { start: () => startMockColorBox(8461), port: 8461, label: 'mockcolorbox' },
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

export async function startDemoDevices() {
  const servers = [];
  for (const mock of MOCKS) {
    if (await portOpen(mock.port)) continue;
    servers.push(await mock.start());
  }
  return { cameras: DEMO_CAMERAS, servers };
}
