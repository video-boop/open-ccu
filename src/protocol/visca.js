// VISCA command builder and reply parser for PTZ cameras
// (PTZOptics, Sony, Marshall, Lumens, AVer, Bolin, HuddleCam, …).
// Every command starts with 0x80 + camera address (1 = 0x81) and ends with 0xFF.
// Standard VISCA commands (Sony, PTZOptics). Colour temperature checked against the
// PTZOptics G2 VISCA-over-IP command list; tally is from BirdDog's list (UNVERIFIED on PTZOptics).

const HEAD = 0x81;
const nib4 = (v) => [(v >> 12) & 15, (v >> 8) & 15, (v >> 4) & 15, v & 15]; // 16-bit value as 4 nibbles
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
const cmd = (...bytes) => Buffer.from([HEAD, ...bytes, 0xff]);

export const LIMITS = { panSpeed: 0x18, tiltSpeed: 0x14, zoomSpeed: 7, focusSpeed: 7, presets: 255 };

// Pan/tilt drive. pan/tilt are -1…1 (right/up positive); 0,0 stops.
export function panTilt(pan, tilt) {
  const ps = clamp(Math.abs(pan) * LIMITS.panSpeed, 1, LIMITS.panSpeed);
  const ts = clamp(Math.abs(tilt) * LIMITS.tiltSpeed, 1, LIMITS.tiltSpeed);
  const dead = 0.02;
  const h = pan > dead ? 2 : pan < -dead ? 1 : 3;   // 1 left, 2 right, 3 stop
  const v = tilt > dead ? 1 : tilt < -dead ? 2 : 3; // 1 up, 2 down, 3 stop
  return cmd(0x01, 0x06, 0x01, ps, ts, h, v);
}
export const panTiltStop = () => cmd(0x01, 0x06, 0x01, 1, 1, 3, 3);
export const home = () => cmd(0x01, 0x06, 0x04);

// Zoom: speed -1…1 (positive = tele); 0 stops.
export function zoom(speed) {
  if (Math.abs(speed) < 0.02) return cmd(0x01, 0x04, 0x07, 0x00);
  const p = clamp(Math.abs(speed) * LIMITS.zoomSpeed, 0, 7);
  return cmd(0x01, 0x04, 0x07, (speed > 0 ? 0x20 : 0x30) | p);
}
export const zoomDirect = (pos) => cmd(0x01, 0x04, 0x47, ...nib4(clamp(pos, 0, 0xffff)));

// Focus: speed -1…1 (positive = far); 0 stops.
export function focus(speed) {
  if (Math.abs(speed) < 0.02) return cmd(0x01, 0x04, 0x08, 0x00);
  const p = clamp(Math.abs(speed) * LIMITS.focusSpeed, 0, 7);
  return cmd(0x01, 0x04, 0x08, (speed > 0 ? 0x20 : 0x30) | p);
}
export const focusAuto = (on) => cmd(0x01, 0x04, 0x38, on ? 0x02 : 0x03);
export const focusOnePush = () => cmd(0x01, 0x04, 0x18, 0x01);

// Presets 0…254.
export const presetRecall = (n) => cmd(0x01, 0x04, 0x3f, 0x02, clamp(n, 0, 254));
export const presetStore = (n) => cmd(0x01, 0x04, 0x3f, 0x01, clamp(n, 0, 254));

// White balance. Modes: auto 0, indoor 1, outdoor 2, one-push 3, manual 5.
export const WB_MODE = { auto: 0x00, indoor: 0x01, outdoor: 0x02, onePush: 0x03, manual: 0x05, colorTemp: 0x20 };
export const wbMode = (mode) => cmd(0x01, 0x04, 0x35, WB_MODE[mode] ?? 0);
export const wbOnePushTrigger = () => cmd(0x01, 0x04, 0x10, 0x05);
export const redGain = (v) => cmd(0x01, 0x04, 0x43, 0, 0, (v >> 4) & 15, v & 15);   // 0…255, manual WB
export const blueGain = (v) => cmd(0x01, 0x04, 0x44, 0, 0, (v >> 4) & 15, v & 15);
// Colour temperature in Kelvin (PTZOptics G2 list): 0x00 = 2500K … 0x37 = 8000K, 100K steps.
// Needs wbMode('colorTemp') (81 01 04 35 20 FF) first.
// UNVERIFIED on other brands.
export const colorTemp = (k) => { const p = clamp((k - 2500) / 100, 0, 0x37); return cmd(0x01, 0x04, 0x20, (p >> 4) & 15, p & 15); };

// Exposure. Modes: full auto 0x00, manual 0x03, shutter priority 0x0A, iris priority 0x0B, bright 0x0D.
export const AE_MODE = { auto: 0x00, manual: 0x03, shutter: 0x0a, iris: 0x0b, bright: 0x0d };
export const aeMode = (mode) => cmd(0x01, 0x04, 0x39, AE_MODE[mode] ?? 0);
export const irisDirect = (pos) => cmd(0x01, 0x04, 0x4b, 0, 0, (pos >> 4) & 15, pos & 15);
export const gainDirect = (pos) => cmd(0x01, 0x04, 0x4c, 0, 0, (pos >> 4) & 15, pos & 15);
export const shutterDirect = (pos) => cmd(0x01, 0x04, 0x4a, 0, 0, (pos >> 4) & 15, pos & 15);

// Tally lamp (red). From BirdDog's VISCA list; UNVERIFIED on PTZOptics and Sony.
export const tally = (on) => cmd(0x01, 0x7e, 0x01, 0x0a, 0x00, on ? 0x02 : 0x03);
export const power = (on) => cmd(0x01, 0x04, 0x00, on ? 0x02 : 0x03);

// On-screen menu (Sony CAM_Menu; PTZOptics follows the Sony command set).
// While the menu is shown, the camera uses pan/tilt drive commands as the cursor keys
// and the "menu enter" command as OK. UNVERIFIED on hardware: try on a camera that is
// not on air first.
export const menu = (open) => cmd(0x01, 0x06, 0x06, open ? 0x02 : 0x03);
export const menuEnter = () => cmd(0x01, 0x7e, 0x01, 0x02, 0x00, 0x01);
export const WB_MODE_NAMES = Object.fromEntries(Object.entries(WB_MODE).map(([k, v]) => [v, k]));

// Inquiries. Each returns a reply parser.
export const INQ = {
  power: { bytes: Buffer.from([HEAD, 0x09, 0x04, 0x00, 0xff]), parse: (d) => ({ on: d[0] === 2 }) },
  zoom: { bytes: Buffer.from([HEAD, 0x09, 0x04, 0x47, 0xff]), parse: (d) => ({ position: fromNib(d) }) },
  focus: { bytes: Buffer.from([HEAD, 0x09, 0x04, 0x48, 0xff]), parse: (d) => ({ position: fromNib(d) }) },
  focusMode: { bytes: Buffer.from([HEAD, 0x09, 0x04, 0x38, 0xff]), parse: (d) => ({ auto: d[0] === 2 }) },
  wbMode: { bytes: Buffer.from([HEAD, 0x09, 0x04, 0x35, 0xff]), parse: (d) => ({ mode: d[0] }) },
  panTilt: { bytes: Buffer.from([HEAD, 0x09, 0x06, 0x12, 0xff]),
    parse: (d) => ({ pan: signed16(fromNib(d.subarray(0, 4))), tilt: signed16(fromNib(d.subarray(4, 8))) }) },
};
const fromNib = (d) => [...d.subarray(0, 4)].reduce((acc, n) => (acc << 4) | (n & 15), 0);
const signed16 = (v) => (v & 0x8000 ? v - 0x10000 : v);

// Split a byte stream into VISCA packets and classify them.
// Returns { packets, rest } where rest is an incomplete tail to keep.
export function splitReplies(buf) {
  const packets = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0xff) continue;
    const p = buf.subarray(start, i + 1);
    start = i + 1;
    if (p.length < 3) continue;
    const kind = p[1] >> 4;  // 4 = ack, 5 = completion/inquiry reply, 6 = error
    packets.push({
      type: kind === 4 ? 'ack' : kind === 5 ? 'done' : kind === 6 ? 'error' : 'other',
      socket: p[1] & 15,
      data: p.subarray(2, p.length - 1),
      error: kind === 6 ? ERRORS[p[2]] || `error ${p[2]}` : null,
    });
  }
  return { packets, rest: buf.subarray(start) };
}
export const ERRORS = { 0x01: 'message length error', 0x02: 'syntax error', 0x03: 'command buffer full', 0x04: 'command cancelled', 0x05: 'no socket', 0x41: 'command not executable' };

// Sony VISCA over IP wraps each message in an 8-byte header.
// payload type: 0x0100 command, 0x0110 inquiry, 0x0200 control.
export function sonyWrap(payload, seq, type = payload[1] === 0x09 ? 0x0110 : 0x0100) {
  const h = Buffer.alloc(8);
  h.writeUInt16BE(type, 0);
  h.writeUInt16BE(payload.length, 2);
  h.writeUInt32BE(seq >>> 0, 4);
  return Buffer.concat([h, payload]);
}
export const sonyResetSequence = (seq) => { const b = sonyWrap(Buffer.from([0x01]), seq, 0x0200); return b; };
export const sonyUnwrap = (buf) => (buf.length > 8 ? buf.subarray(8) : Buffer.alloc(0));
