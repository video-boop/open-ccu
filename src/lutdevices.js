// LUT devices: boxes in the signal path that apply a 3D LUT.
//
//   colorbox  AJA ColorBox. REST API at http://<box>/v2 (AJA's OpenAPI spec, published
//             MIT in aja-video/colorbox-demos). We upload the .cube into a 3D LUT library
//             slot and point the pipeline's lut3d_1 stage at it.
//   hyperdeck Blackmagic HyperDeck (Studio, Extreme, Shuttle) REST API. It can only switch
//             the display LUT that's already loaded on the deck on or off, per monitor output.
//
// Items marked UNVERIFIED have not been tried on hardware.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const err = (status, message) => Object.assign(new Error(message), { status });
const timeout = (ms) => AbortSignal.timeout(ms);

class ColorBox {
  constructor(cfg, root) { this.cfg = cfg; this.root = root; this.base = `http://${cfg.host}/v2`; }
  async call(method, path, body, isForm) {
    const res = await fetch(this.base + path, {
      method, signal: timeout(8000),
      headers: body && !isForm ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw err(502, `ColorBox ${method} ${path}: ${res.status} ${text.slice(0, 120)}`);
    try { return text ? JSON.parse(text) : null; } catch { return text; }
  }
  async status() {
    const [lib, stages] = await Promise.all([this.call('GET', '/3dLutLibrary'), this.call('GET', '/pipelineStages')]);
    const st = stages?.lut3d_1 || {};
    const slots = (lib || []).map((e, i) => ({ slot: i, name: e.userName || e.fileName || '' }));
    return { online: true, enabled: !!st.enabled, slot: st.libraryEntry, slots, lut: slots.find((s) => s.slot === st.libraryEntry)?.name || null };
  }
  // Make `lutName` (a .cube in the Open CCU library) active on the box.
  async apply({ lut, enabled }) {
    let slot;
    if (lut) {
      const { slots } = await this.status();
      if (!slots.length) throw err(502, 'ColorBox reported no 3D LUT library');
      slot = slots.find((s) => s.name === lut || s.name === lut.replace(/\.cube$/i, ''))?.slot;
      if (slot === undefined) {
        // Default: the last slot, so we never overwrite the box's first LUTs. UNVERIFIED: 0- or 1-based.
        slot = Number.isInteger(this.cfg.uploadSlot) ? this.cfg.uploadSlot : Math.max(0, slots.length - 1);
        const data = await readFile(join(this.root, 'luts', lut));
        const form = new FormData();
        form.append('kind', 'lut_3d');
        form.append('entry', String(slot));
        form.append('file', new Blob([data]), lut);
        await this.call('POST', '/upload', form, true);
      }
    }
    const stage = { enabled: !!enabled && (lut != null || slot !== undefined) };
    if (slot !== undefined) stage.libraryEntry = slot;
    await this.call('PUT', '/pipelineStages', { lut3d_1: stage });
    return this.status();
  }
}

class HyperDeckLut {
  constructor(cfg) { this.cfg = cfg; this.base = `http://${cfg.host}/control/api/v1`; } // UNVERIFIED base path for HyperDeck
  async call(method, path, body) {
    const res = await fetch(this.base + path, {
      method, signal: timeout(5000),
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw err(502, `HyperDeck ${method} ${path}: ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  async displays() {
    const d = await this.call('GET', '/monitoring/display').catch(() => null);
    return d?.displays || this.cfg.displays || ['SDI', 'HDMI'];
  }
  async status() {
    const displays = await this.displays();
    const states = await Promise.all(displays.map((n) => this.call('GET', `/monitoring/${n}/displayLUT`).catch(() => null)));
    const outputs = displays.map((n, i) => ({ name: n, enabled: !!states[i]?.enabled })).filter((_, i) => states[i]);
    return { online: true, enabled: outputs.some((o) => o.enabled), outputs, lut: 'LUT loaded on the HyperDeck', fixedLut: true };
  }
  async apply({ enabled }) {
    const displays = await this.displays();
    await Promise.all(displays.map((n) => this.call('PUT', `/monitoring/${n}/displayLUT`, { enabled: !!enabled }).catch(() => null)));
    return this.status();
  }
}

export const LUT_DEVICE_TYPES = {
  colorbox: { label: 'AJA ColorBox', create: (cfg, root) => new ColorBox(cfg, root) },
  hyperdeck: { label: 'Blackmagic HyperDeck (display LUT on/off)', create: (cfg) => new HyperDeckLut(cfg) },
};
