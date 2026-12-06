// Blackmagic Camera Control protocol: the binary command format used over
// Bluetooth (Pocket 4K/6K/6K G2/6K Pro, URSA) and over SDI/HDMI via ATEM.
// Written from Blackmagic's published "Blackmagic Camera Control" spec.
//
// Packet: [dest, length, commandId=0, reserved, category, parameter, type, operation, ...data]
// `length` counts the 4 command bytes + data. The packet is padded to a multiple of 4.
// All numbers are little-endian. fixed16 is signed 5.11 (value * 2048).

export const TYPE = { VOID: 0, INT8: 1, INT16: 2, INT32: 3, INT64: 4, STRING: 5, FIXED16: 128 };
export const OP = { ASSIGN: 0, OFFSET: 1 };
const SIZE = { 0: 0, 1: 1, 2: 2, 3: 4, 4: 8, 5: 1, 128: 2 };

export function encode({ category, parameter, type, values = [], op = OP.ASSIGN, dest = 255 }) {
  const data = type === TYPE.STRING ? Buffer.from(String(values[0] ?? ''), 'utf8') : Buffer.alloc(values.length * SIZE[type]);
  if (type !== TYPE.STRING) {
    values.forEach((v, i) => {
      const o = i * SIZE[type];
      if (type === TYPE.INT8) data.writeInt8(clamp(Math.round(v), -128, 127), o);
      else if (type === TYPE.INT16) data.writeInt16LE(clamp(Math.round(v), -32768, 32767), o);
      else if (type === TYPE.INT32) data.writeInt32LE(Math.round(v), o);
      else if (type === TYPE.INT64) data.writeBigInt64LE(BigInt(Math.round(v)), o);
      else if (type === TYPE.FIXED16) data.writeInt16LE(clamp(Math.round(v * 2048), -32768, 32767), o);
    });
  }
  const length = 4 + data.length;
  const packet = Buffer.alloc(4 + Math.ceil(length / 4) * 4);
  packet.set([dest, length, 0, 0, category, parameter, type, op]);
  data.copy(packet, 8);
  return packet;
}

// A notification may hold several packets back to back.
export function decode(buf) {
  const out = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const [dest, length, commandId] = buf.subarray(i, i + 3);
    if (length < 4 || i + 4 + length > buf.length) break;
    if (commandId === 0) {
      const category = buf[i + 4], parameter = buf[i + 5], type = buf[i + 6], op = buf[i + 7];
      const data = buf.subarray(i + 8, i + 4 + length);
      out.push({ dest, category, parameter, type, op, values: readValues(type, data) });
    }
    i += 4 + Math.ceil(length / 4) * 4;
  }
  return out;
}

function readValues(type, data) {
  if (type === TYPE.STRING) return [data.toString('utf8')];
  const size = SIZE[type];
  if (!size) return [];
  const vals = [];
  for (let o = 0; o + size <= data.length; o += size) {
    if (type === TYPE.INT8) vals.push(data.readInt8(o));
    else if (type === TYPE.INT16) vals.push(data.readInt16LE(o));
    else if (type === TYPE.INT32) vals.push(data.readInt32LE(o));
    else if (type === TYPE.INT64) vals.push(Number(data.readBigInt64LE(o)));
    else if (type === TYPE.FIXED16) vals.push(data.readInt16LE(o) / 2048);
  }
  return vals;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------------
// Mapping between the REST-style paths the panel uses and protocol commands,
// so a Bluetooth camera looks exactly like a network one to the panel.
// fields: the JSON keys in protocol value order. merge: needs the current
// values to fill in fields the panel did not send.
const F = TYPE.FIXED16;
export const MAP = [
  { path: '/lens/focus', category: 0, parameter: 0, type: F, fields: ['normalised'] },
  { path: '/lens/focus/doAutoFocus', category: 0, parameter: 1, type: TYPE.VOID, fields: [], action: true },
  { path: '/lens/iris', category: 0, parameter: 3, type: F, fields: ['normalised'] },
  { path: '/lens/iris/doAuto', category: 0, parameter: 5, type: TYPE.VOID, fields: [], action: true },
  { path: '/lens/zoom', category: 0, parameter: 8, type: F, fields: ['normalised'] },
  // White balance and tint travel together in one command (1.2).
  { path: '/video/whiteBalance', category: 1, parameter: 2, type: TYPE.INT16, fields: ['whiteBalance', 'whiteBalanceTint'], merge: true },
  { path: '/video/whiteBalance/doAuto', category: 1, parameter: 3, type: TYPE.VOID, fields: [], action: true },
  { path: '/video/shutter', category: 1, parameter: 11, type: TYPE.INT32, fields: ['shutterAngle'] },
  { path: '/video/gain', category: 1, parameter: 13, type: TYPE.INT8, fields: ['gain'] },
  { path: '/video/iso', category: 1, parameter: 14, type: TYPE.INT32, fields: ['iso'] },
  // Pocket 6K Pro / G2 built-in ND. UNVERIFIED parameter ID: check on the camera.
  { path: '/video/ndFilter', category: 1, parameter: 16, type: F, fields: ['stop', 'displayMode'], merge: true },
  // Bars over Bluetooth time out after at most 30 s.
  { path: '/camera/colorBars', category: 4, parameter: 4, type: TYPE.INT8, fields: ['enabled'],
    toValues: (b) => [b.enabled ? 30 : 0], fromValues: ([s]) => ({ enabled: s > 0 }) },
  { path: '/colorCorrection/lift', category: 8, parameter: 0, type: F, fields: ['red', 'green', 'blue', 'luma'], merge: true },
  { path: '/colorCorrection/gamma', category: 8, parameter: 1, type: F, fields: ['red', 'green', 'blue', 'luma'], merge: true },
  { path: '/colorCorrection/gain', category: 8, parameter: 2, type: F, fields: ['red', 'green', 'blue', 'luma'], merge: true },
  { path: '/colorCorrection/offset', category: 8, parameter: 3, type: F, fields: ['red', 'green', 'blue', 'luma'], merge: true },
  { path: '/colorCorrection/contrast', category: 8, parameter: 4, type: F, fields: ['pivot', 'adjust'], merge: true },
  { path: '/colorCorrection/lumaContribution', category: 8, parameter: 5, type: F, fields: ['lumaContribution'] },
  { path: '/colorCorrection/color', category: 8, parameter: 6, type: F, fields: ['hue', 'saturation'], merge: true },
  { path: '/colorCorrection/reset', category: 8, parameter: 7, type: TYPE.VOID, fields: [], action: true },
  // Transport: [mode, speed, flags, slot1 media, slot2 media]. mode 0 = preview, 2 = record.
  { path: '/transports/0/record', category: 10, parameter: 1, type: TYPE.INT8, fields: ['recording'],
    toValues: (b, cur) => { const v = cur?.raw?.slice() || [0, 0, 0, 0, 0]; v[0] = b.recording ? 2 : 0; return v; },
    fromValues: (v) => ({ recording: v[0] === 2, raw: v }) },
];

// Defaults the camera starts from, used when merging before the camera has reported.
const DEFAULTS = {
  '/colorCorrection/gain': { red: 1, green: 1, blue: 1, luma: 1 },
  '/colorCorrection/contrast': { pivot: 0.5, adjust: 1 },
  '/colorCorrection/color': { hue: 0, saturation: 1 },
  '/video/whiteBalance': { whiteBalance: 5600, whiteBalanceTint: 0 },
};

// Panel request -> protocol packet. `state` is the camera's current state map.
// /video/whiteBalanceTint is folded into /video/whiteBalance.
export function toPacket(path, body = {}, state = {}) {
  if (path === '/video/whiteBalanceTint') path = '/video/whiteBalance';
  const m = MAP.find((x) => x.path === path);
  if (!m) return null;
  const cur = path === '/video/whiteBalance'
    ? { ...state['/video/whiteBalance'], ...state['/video/whiteBalanceTint'] }
    : state[path];
  const values = m.toValues
    ? m.toValues(body, cur)
    : m.fields.map((f) => body[f] ?? (m.merge ? cur?.[f] ?? DEFAULTS[path]?.[f] ?? 0 : 0));
  return encode({ category: m.category, parameter: m.parameter, type: m.type, values });
}

// Camera notification -> state updates keyed by panel path.
export function toState(cmd) {
  const m = MAP.find((x) => x.category === cmd.category && x.parameter === cmd.parameter && !x.action);
  if (!m) return {};
  if (m.fromValues) return { [m.path]: m.fromValues(cmd.values) };
  const obj = Object.fromEntries(m.fields.map((f, i) => [f, cmd.values[i]]).filter(([, v]) => v !== undefined));
  if (m.path === '/video/whiteBalance') {
    return { '/video/whiteBalance': { whiteBalance: obj.whiteBalance }, '/video/whiteBalanceTint': { whiteBalanceTint: obj.whiteBalanceTint } };
  }
  return { [m.path]: obj };
}
