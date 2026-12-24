// Camera RCP helpers with no DOM: status readouts, per-setting sync/lock targets,
// strip order and scope maths. Pure functions so the tests can run them in Node.

// ---------- status readouts ----------
const NA = (why) => ({ text: 'n/a', title: why, na: true });

const hm = (sec) => {
  const m = Math.max(0, Math.round(sec / 60));
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m}m`;
};

// Battery. Blackmagic network cameras may report /camera/power; its fields are not
// published, so take a percentage from the usual names and otherwise show the source.
function battery(cam) {
  if (cam.kind === 'ptz') return NA('PTZ cameras run on mains power and report no battery');
  if (cam.kind === 'red') return NA('Open CCU does not read battery level over RCP2 yet');
  if (cam.type === 'ble') return NA('Battery level is not sent over Bluetooth camera control');
  const p = cam.state?.['/camera/power'];
  if (!p) return NA('This camera does not report power');
  const pcts = [p.chargeRemainingPercent, p.percent, p.batteryPercent, p.level,
    ...(Array.isArray(p.batteries) ? p.batteries.map((b) => b?.chargeRemainingPercent ?? b?.percent ?? b?.level) : [])]
    .filter((v) => typeof v === 'number' && v >= 0 && v <= 100);
  if (pcts.length) {
    const pct = Math.round(pcts[0]);
    return { text: `${pct}%`, title: `${p.source || 'Battery'}: ${pct}%`, low: pct <= 20 };
  }
  if (p.source) return { text: String(p.source).toUpperCase().slice(0, 7), title: `Power source: ${p.source}` };
  return NA('This camera does not report power');
}

// Bluetooth transport: [mode, speed, flags, slot1 medium, slot2 medium] (Camera Control 10.1).
const BLE_MEDIA = ['CFast', 'SD', 'SSD', 'USB'];

function media(cam) {
  if (cam.kind === 'ptz') return NA('PTZ cameras do not record to a card');
  if (cam.kind === 'red') {
    const t = cam.state?.['/red/media']?.text;
    return t ? { text: t, title: `Media remaining: ${t}` } : NA('This RED camera has not reported media remaining');
  }
  if (cam.type === 'ble') {
    const raw = cam.state?.['/transports/0/record']?.raw;
    if (!Array.isArray(raw) || raw.length < 5) return NA('No media report from the camera yet');
    const flags = raw[2] || 0;
    const slot = flags & 0x40 ? 2 : flags & 0x20 ? 1 : 0;
    if (!slot) return NA('No active card');
    const kind = BLE_MEDIA[raw[2 + slot]] || 'Card';
    return { text: `${kind}${slot}`, title: `Recording to slot ${slot} (${kind}). Remaining time is not sent over Bluetooth.` };
  }
  const set = cam.state?.['/media/workingset']?.workingset;
  if (!Array.isArray(set)) return NA('This camera does not report media');
  const disk = set.find((d) => d?.activeDisk) || set.find((d) => d?.deviceName);
  if (!disk) return NA('No card in the camera');
  const name = disk.deviceName || disk.volume || 'Card';
  if (typeof disk.remainingRecordTime !== 'number') return { text: name, title: `Active card: ${name}` };
  return {
    text: `${name} ${hm(disk.remainingRecordTime)}`,
    title: `${name}${disk.volume ? ` (${disk.volume})` : ''}: ${hm(disk.remainingRecordTime)} recording time left` +
      (disk.clipCount != null ? `, ${disk.clipCount} clips` : ''),
    low: disk.remainingRecordTime < 600,
  };
}

// Colour / matrix: what the camera reports about its colour processing.
function color(cam) {
  const s = cam.state || {};
  if (cam.kind === 'red') {
    const lut = s['/red/lut']?.text;
    return lut ? { text: lut, title: `Camera LUT: ${lut}` } : NA('This RED camera has not reported its LUT');
  }
  if (cam.kind === 'ptz') {
    const mode = s['/video/whiteBalance/mode']?.mode;
    if (!mode) return NA('This camera does not report its white balance mode');
    const k = s['/video/whiteBalance']?.whiteBalance;
    const text = mode === 'colorTemp' && k ? `WB ${k}K` : `WB ${mode.toUpperCase()}`;
    return { text, title: `White balance mode: ${mode}` };
  }
  const c = s['/colorCorrection/color'];
  if (!c) return NA('This camera does not report its colour matrix');
  const sat = c.saturation ?? 1, hue = c.hue ?? 0;
  const neutral = Math.abs(sat - 1) < 0.005 && Math.abs(hue) < 0.005;
  const deg = Math.round(hue * 180);
  return {
    text: neutral ? 'MTX STD' : `S${sat.toFixed(2)} H${deg > 0 ? '+' : ''}${deg}`,
    title: `Colour matrix: saturation ${sat.toFixed(2)}, hue ${deg}°${neutral ? ' (unchanged)' : ''}`,
  };
}

export function statusReadouts(cam) {
  return { battery: battery(cam), media: media(cam), color: color(cam) };
}

// ---------- per-setting sync and lock ----------
// A setting is one field of one camera path: "path|key".
export const settingId = (path, key) => `${path}|${key}`;

// Sync copies to every other linked camera that has this setting.
export function syncTargets(srcId, path, ganged, cams) {
  return [...ganged].filter((id) => id !== srcId && cams.get(id)?.state?.[path] !== undefined);
}

// Who a command reaches. A linked camera already moves every linked camera (LINK).
// A camera that is not linked sends a locked setting to the linked cameras as well.
// locks: Set of "camId|path|key".
export function commandTargets(id, path, body, ganged, locks, cams) {
  if (ganged.has(id)) return [...ganged].filter((g) => cams.has(g));
  const keys = body && typeof body === 'object' ? Object.keys(body) : [];
  const locked = keys.length > 0 && keys.every((k) => locks.has(`${id}|${settingId(path, k)}`));
  return locked ? [id, ...syncTargets(id, path, ganged, cams)] : [id];
}

// ---------- strip order ----------
// Saved order first (skipping cameras that are gone), then new cameras in server order.
export function orderIds(ids, saved = []) {
  const known = saved.filter((id) => ids.includes(id));
  return [...new Set(known), ...ids.filter((id) => !known.includes(id))];
}

// Move `id` so it sits before `beforeId` (or last when beforeId is null).
export function moveId(order, id, beforeId) {
  const out = order.filter((x) => x !== id);
  const at = beforeId == null ? -1 : out.indexOf(beforeId);
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

// ---------- scopes ----------
// Both take RGBA pixels (ImageData.data) of a w×h picture and return hit counts.

// Waveform: for each output column, how many pixels have each luma level (Rec.709).
// Row 0 is the top of the scope (100%), row outH-1 the bottom (0%).
export function waveform(px, w, h, outW, outH) {
  const bins = new Uint32Array(outW * outH);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const luma = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      const col = Math.min(outW - 1, Math.floor((x / w) * outW));
      const row = outH - 1 - Math.min(outH - 1, Math.floor(luma * outH));
      bins[row * outW + col]++;
    }
  }
  return bins;
}

// Vectorscope: Cb/Cr of each pixel on a size×size grid, centre = no colour.
// Cb to the right, Cr up, full scale = the edge of the circle.
export function vectorscope(px, w, h, size) {
  const bins = new Uint32Array(size * size);
  const half = size / 2;
  for (let i = 0; i < w * h * 4; i += 4) {
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const cb = (b - y) / 1.8556; // -0.5…0.5
    const cr = (r - y) / 1.5748;
    const x = Math.min(size - 1, Math.max(0, Math.floor(half + cb * size)));
    const yy = Math.min(size - 1, Math.max(0, Math.floor(half - cr * size)));
    bins[yy * size + x]++;
  }
  return bins;
}

// Where the 75% colour-bar targets land on the vectorscope (for the graticule boxes).
export function vectorTargets(size) {
  const half = size / 2;
  return [['R', 0.75, 0, 0], ['Mg', 0.75, 0, 0.75], ['B', 0, 0, 0.75], ['Cy', 0, 0.75, 0.75], ['G', 0, 0.75, 0], ['Yl', 0.75, 0.75, 0]]
    .map(([label, r, g, b]) => {
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return { label, x: half + ((b - y) / 1.8556) * size, y: half - ((r - y) / 1.5748) * size };
    });
}
