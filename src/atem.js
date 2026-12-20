// Link to an ATEM switcher: reads program/preview (including keyers and DSKs),
// works out each camera's tally, and lets the panel switch inputs.
import { EventEmitter } from 'node:events';

// Loaded only when a real ATEM is connected. The package pulls in a native
// font binding that hosted demos do not need and some hosts cannot load.
let atemLib;
async function loadAtemLib() {
  atemLib ??= await import('atem-connection');
  return atemLib;
}

export class AtemLink extends EventEmitter {
  constructor() {
    super();
    this.host = null;
    this.atem = null;
    this.virtual = false;
    this.connected = false;
    this.model = null;
    this.inputs = [];
    this.program = [];
    this.preview = [];
  }

  connect(host) {
    this.disconnect();
    this.virtual = false;
    this.host = host || null;
    if (!this.host) return this.emitStatus();
    this.emitStatus();
    loadAtemLib().then(({ Atem, listVisibleInputs }) => {
      if (this.host !== host || this.virtual) return;
      this._listVisibleInputs = listVisibleInputs;
      const atem = new Atem({ disableMultithreaded: true });
      this.atem = atem;
      atem.on('error', () => {}); // reconnects on its own
      atem.on('connected', () => { this.connected = true; this.read(); });
      atem.on('disconnected', () => { this.connected = false; this.program = []; this.preview = []; this.emitStatus(); });
      // Camera control changes made on the ATEM (Camera Control Panel, Micro Camera
      // Panel, ATEM Software Control's camera page) arrive as CCdP commands.
      atem.on('receivedCommands', (cmds) => {
        for (const c of cmds) {
          if (c.constructor?.rawName !== 'CCdP') continue;
          const p = c.properties || {};
          this.emit('ccu', {
            source: c.source, category: c.category, parameter: c.parameter,
            values: p.type === 0 ? (p.boolData || []).map(Number) : p.type === 5 ? [p.stringData] : (p.numberData || []),
            type: p.type,
          });
        }
      });
      atem.on('stateChanged', (_state, paths) => {
        if (paths.some((p) => p.startsWith('video') || p.startsWith('inputs'))) this.read();
      });
      atem.connect(this.host).catch(() => {});
      this.emitStatus();
    }).catch(() => {});
  }

  disconnect() {
    this.virtual = false;
    if (!this.atem) {
      this.connected = false;
      this.program = [];
      this.preview = [];
      return;
    }
    this.atem.removeAllListeners();
    this.atem.disconnect().catch(() => {});
    this.atem = null;
    this.connected = false;
    this.program = [];
    this.preview = [];
  }

  // Software switcher for the virtual demo: same tally and CUT/AUTO API, no hardware.
  connectVirtual({ inputs = [], program = [1], preview = [3] } = {}) {
    this.disconnect();
    this.virtual = true;
    this.host = 'virtual';
    this.connected = true;
    this.model = 'Virtual ATEM';
    this.inputs = inputs;
    this.program = [...program];
    this.preview = [...preview].filter((i) => !this.program.includes(i));
    this.emitStatus();
  }

  read() {
    const s = this.atem?.state;
    if (!s) return;
    this.model = s.info?.productIdentifier || null;
    // External inputs only (cameras), not colour bars, media players, etc.
    this.inputs = Object.values(s.inputs || {})
      .filter((i) => i && i.inputId > 0 && i.inputId < 1000 && i.internalPortType === 0)
      .map((i) => ({ id: i.inputId, name: i.longName }));
    const sorted = (a) => [...new Set(a)].sort((x, y) => x - y);
    const meCount = s.video?.mixEffects?.length || 0;
    const pgm = [], pvw = [];
    for (let me = 0; me < meCount; me++) {
      pgm.push(...this._listVisibleInputs('program', s, me));
      pvw.push(...this._listVisibleInputs('preview', s, me));
      // The preview bus counts as preview even when the next transition only
      // moves a keyer (operators expect that camera's tally to be green).
      const bus = s.video.mixEffects[me]?.previewInput;
      if (bus) pvw.push(bus);
    }
    this.program = sorted(pgm);
    this.preview = sorted(pvw).filter((i) => !this.program.includes(i));
    this.emitStatus();
  }

  tallyFor(input) {
    if (!input || !this.connected) return 'None';
    if (this.program.includes(input)) return 'Program';
    if (this.preview.includes(input)) return 'Preview';
    return 'None';
  }

  requireAtem() {
    if (this.virtual && this.connected) return this;
    if (!this.atem || !this.connected) throw Object.assign(new Error('ATEM not connected'), { status: 503 });
    return this.atem;
  }
  setPreview(input) {
    if (this.virtual) {
      const n = Number(input);
      this.preview = [n].filter((i) => !this.program.includes(i));
      this.emitStatus();
      return Promise.resolve();
    }
    return this.requireAtem().changePreviewInput(Number(input));
  }
  setProgram(input) {
    if (this.virtual) {
      const n = Number(input);
      this.program = [n];
      this.preview = this.preview.filter((i) => i !== n);
      this.emitStatus();
      return Promise.resolve();
    }
    return this.requireAtem().changeProgramInput(Number(input));
  }
  cut() {
    if (this.virtual) {
      const nextProgram = this.preview.length ? [...this.preview] : [...this.program];
      this.preview = [...this.program];
      this.program = nextProgram;
      this.emitStatus();
      return Promise.resolve();
    }
    return this.requireAtem().cut();
  }
  auto() { return this.virtual ? this.cut() : this.requireAtem().autoTransition(); }

  status() {
    const { host, connected, model, inputs, program, preview } = this;
    return { host, connected, model, inputs, program, preview };
  }

  emitStatus() { this.emit('change', this.status()); }
}
