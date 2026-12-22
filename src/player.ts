// Live playback: plays Strudel patterns as MIDI to a port, either on its own clock (bpm)
// or following MIDI clock from a DAW (start/stop/song position), so it stays locked to Live.
import { compileParts, queryEvents, toVelocity, type MidiEvent } from './engine.js';

type MidiLib = typeof import('@julusian/midi');
let lib: MidiLib | undefined;

async function midiLib(): Promise<MidiLib> {
  if (lib) return lib;
  try {
    lib = await import('@julusian/midi');
    return lib;
  } catch (e: any) {
    throw new Error(`Live MIDI playback needs the optional @julusian/midi package, which failed to load: ${e?.message ?? e}`);
  }
}

export async function listPorts(): Promise<{ outputs: string[]; inputs: string[] }> {
  const m = await midiLib();
  return { outputs: m.Output.getPortNames(), inputs: m.Input.getPortNames() };
}

export interface Slot {
  code: string;
  pattern: any;
  channel?: number;
  transpose?: number;
  drumMap?: Record<string, number>;
  muted: boolean;
}

export type SyncMode = 'internal' | 'clock';

export interface PlayerConfig {
  bpm: number;
  beatsPerCycle: number;
  sync: SyncMode;
  /** Existing output port to use (substring match); otherwise a virtual port with this name. */
  output: string;
  /** Existing input port to read MIDI clock from (substring match), or a virtual one. */
  clockInput: string;
  /** Milliseconds added to every scheduled note (positive = later), to line up with the DAW. */
  offsetMs: number;
}

const LOOKAHEAD_MS = 100;
const TICK_MS = 20;

export class Player {
  config: PlayerConfig = {
    bpm: 120, beatsPerCycle: 4, sync: 'internal',
    output: 'Strudel4Live MIDI', clockInput: 'Strudel4Live Clock', offsetMs: 0,
  };
  slots = new Map<string, Slot>();
  warnings = new Set<string>();

  private out: any;
  private outName = '';
  private clockIn: any;
  private clockInName = '';
  private timer: NodeJS.Timeout | undefined;
  private playing = false;
  /** Cycle up to which events have been scheduled. */
  private scheduledTo = 0;
  // internal clock: cycle position = c0 + (now - t0) * cps
  private t0 = 0;
  private c0 = 0;
  // MIDI clock
  private clockPos = -1; // clock ticks (24 per beat) since song start
  private lastTickAt = 0;
  private msPerTick = 0;
  private clockRunning = false;
  /** True once a Start or Song Position message told us where the DAW is. */
  private clockKnown = false;

  private timers = new Map<string, Set<NodeJS.Timeout>>();
  private sounding = new Map<string, Map<string, number>>(); // slot -> "ch:pitch" -> count

  private get cps() {
    return this.config.bpm / 60 / this.config.beatsPerCycle;
  }

  async configure(c: Partial<PlayerConfig>) {
    const now = performance.now();
    const cur = this.playing && this.config.sync === 'internal' ? this.cycleAt(now) : undefined;
    const prev = { ...this.config };
    Object.assign(this.config, Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)));
    if (cur !== undefined) {
      this.t0 = now;
      this.c0 = cur;
    }
    if (this.out && prev.output !== this.config.output) {
      for (const name of this.slots.keys()) this.silence(name);
      this.allNotesOff();
      this.out.closePort();
      this.out = undefined;
      if (this.playing) await this.openOutput();
    }
    if (prev.sync !== this.config.sync || prev.clockInput !== this.config.clockInput) {
      this.closeClock();
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      // Listen to the clock straight away, so the position is known before anything plays.
      if (this.config.sync === 'clock') await this.openClock();
      if (this.playing) await this.start();
    }
  }

  private async openOutput() {
    if (this.out) return;
    const m = await midiLib();
    const out = new m.Output();
    const names = m.Output.getPortNames();
    const i = names.findIndex((n) => n.toLowerCase().includes(this.config.output.toLowerCase()));
    if (i >= 0) {
      out.openPort(i);
      this.outName = names[i];
    } else {
      try {
        out.openVirtualPort(this.config.output);
      } catch (e: any) {
        throw new Error(`No MIDI output matching "${this.config.output}" and this system can't create virtual ports (on Windows, create one with loopMIDI and pass its name). Outputs: ${names.join(', ') || 'none'}`);
      }
      this.outName = `${this.config.output} (virtual)`;
    }
    this.out = out;
  }

  private async openClock() {
    if (this.clockIn) return;
    const m = await midiLib();
    const inp = new m.Input();
    const names = m.Input.getPortNames();
    const i = names.findIndex((n) => n.toLowerCase().includes(this.config.clockInput.toLowerCase()));
    inp.ignoreTypes(true, false, true); // keep timing messages
    inp.on('message', (_dt: number, msg: number[]) => this.onClock(msg));
    if (i >= 0) {
      inp.openPort(i);
      this.clockInName = names[i];
    } else {
      inp.openVirtualPort(this.config.clockInput);
      this.clockInName = `${this.config.clockInput} (virtual)`;
    }
    this.clockIn = inp;
  }

  private closeClock() {
    if (!this.clockIn) return;
    this.clockIn.removeAllListeners('message');
    this.clockIn.closePort();
    this.clockIn = undefined;
    this.clockRunning = false;
    this.clockKnown = false;
  }

  async setSlot(name: string, code: string, o: { channel?: number; transpose?: number; drumMap?: Record<string, number>; part?: string } = {}) {
    // Compile first: bad code throws before anything that's playing changes.
    const compiled = await compileParts(code);
    let pattern = compiled.pattern;
    if (o.part !== undefined) {
      const hit = compiled.parts.find((p) => p.name === o.part);
      if (!hit) throw new Error(`No part named "${o.part}". Parts: ${compiled.parts.map((p) => p.name).join(', ') || 'none'}`);
      pattern = hit.pattern;
    }
    const old = this.slots.get(name);
    this.slots.set(name, { code, pattern, channel: o.channel, transpose: o.transpose, drumMap: o.drumMap, muted: old?.muted ?? false });
    this.warnings.clear();
  }

  removeSlot(name: string) {
    this.silence(name);
    this.slots.delete(name);
  }

  async start() {
    await this.openOutput();
    this.playing = true;
    if (this.config.sync === 'internal') {
      if (!this.timer) {
        this.t0 = performance.now();
        this.c0 = 0;
        this.scheduledTo = 0;
        this.timer = setInterval(() => this.internalTick(), TICK_MS);
        this.internalTick();
      }
    } else {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      await this.openClock();
    }
  }

  stop() {
    this.playing = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const name of this.slots.keys()) this.silence(name);
    this.allNotesOff();
  }

  private cycleAt(t: number) {
    return this.c0 + ((t - this.t0) / 1000) * this.cps;
  }

  private internalTick() {
    const now = performance.now();
    const to = this.cycleAt(now + LOOKAHEAD_MS);
    const from = this.scheduledTo;
    if (to <= from) return;
    this.scheduledTo = to;
    this.scheduleWindow(from, to, (c) => this.t0 + ((c - this.c0) / this.cps) * 1000);
  }

  private onClock(msg: number[]) {
    const s = msg[0];
    const bpc = this.config.beatsPerCycle;
    if (s === 0xfa) { // start
      this.clockPos = -1;
      this.scheduledTo = 0;
      this.clockRunning = true;
      this.clockKnown = true;
    } else if (s === 0xfb) { // continue
      this.clockRunning = true;
    } else if (s === 0xfc) { // stop
      this.clockRunning = false;
      for (const name of this.slots.keys()) this.silence(name);
      this.allNotesOff();
    } else if (s === 0xf2) { // song position, in 16ths
      const sixteenths = msg[1] | (msg[2] << 7);
      this.clockPos = sixteenths * 6 - 1;
      this.scheduledTo = (sixteenths / 4) / bpc;
      this.clockKnown = true;
    } else if (s === 0xf8) { // clock tick, 24 per beat
      const now = performance.now();
      if (this.lastTickAt) {
        const dt = now - this.lastTickAt;
        if (dt > 0 && dt < 200) this.msPerTick = this.msPerTick ? this.msPerTick * 0.9 + dt * 0.1 : dt;
      }
      this.lastTickAt = now;
      // Count ticks even while nothing plays, so a later play_pattern lands on the DAW's grid.
      if (!this.clockRunning || !this.clockKnown) return;
      this.clockPos += 1;
      if (!this.playing) return;
      const msTick = this.msPerTick || 60000 / this.config.bpm / 24;
      if (this.msPerTick) this.config.bpm = Math.round((60000 / (this.msPerTick * 24)) * 100) / 100;
      const cycleNow = this.clockPos / 24 / bpc;
      const to = cycleNow + (LOOKAHEAD_MS / msTick) / 24 / bpc;
      const from = Math.max(this.scheduledTo, cycleNow);
      if (to <= from) return;
      this.scheduledTo = to;
      this.scheduleWindow(from, to, (c) => now + (c - cycleNow) * bpc * 24 * msTick);
    }
  }

  private scheduleWindow(from: number, to: number, timeOf: (cycle: number) => number) {
    for (const [name, slot] of this.slots) {
      if (slot.muted) continue;
      let events: MidiEvent[];
      try {
        const ignored = new Set<string>();
        const unmapped = new Set<string>();
        events = queryEvents(slot.pattern, from, to, { channel: slot.channel, transpose: slot.transpose, drumMap: slot.drumMap }, ignored, unmapped);
        for (const u of unmapped) this.warnings.add(`${name}: no pitch for sound "${u}"`);
      } catch (e: any) {
        this.warnings.add(`${name}: ${e?.message ?? e}`);
        continue;
      }
      for (const e of events) {
        const ch = (slot.channel ?? e.channel) - 1;
        const now = performance.now();
        const onAt = timeOf(e.begin) + this.config.offsetMs;
        const offAt = Math.max(onAt + 1, timeOf(e.end) + this.config.offsetMs - 1);
        this.later(name, onAt - now, () => this.noteOn(name, ch, e.pitch, toVelocity(e.level)));
        this.later(name, offAt - now, () => this.noteOff(name, ch, e.pitch), true);
      }
    }
  }

  private later(slot: string, ms: number, fn: () => void, keep = false) {
    let set = this.timers.get(slot);
    if (!set) this.timers.set(slot, (set = new Set()));
    const t: NodeJS.Timeout = setTimeout(() => {
      set!.delete(t);
      fn();
    }, Math.max(0, ms));
    if (!keep) set.add(t);
  }

  private noteOn(slot: string, ch: number, pitch: number, vel: number) {
    if (!this.out) return;
    const key = `${ch}:${pitch}`;
    let m = this.sounding.get(slot);
    if (!m) this.sounding.set(slot, (m = new Map()));
    m.set(key, (m.get(key) ?? 0) + 1);
    this.out.send([0x90 | ch, pitch, vel]);
  }

  private noteOff(slot: string, ch: number, pitch: number) {
    const m = this.sounding.get(slot);
    const key = `${ch}:${pitch}`;
    const n = m?.get(key) ?? 0;
    if (n <= 0) return; // already silenced by stop
    if (n === 1) m!.delete(key);
    else m!.set(key, n - 1);
    this.out?.send([0x80 | ch, pitch, 0]);
  }

  /** Cancel a slot's pending notes and release the ones sounding. */
  private silence(slot: string) {
    for (const t of this.timers.get(slot) ?? []) clearTimeout(t);
    this.timers.delete(slot);
    for (const key of this.sounding.get(slot)?.keys() ?? []) {
      const [ch, pitch] = key.split(':').map(Number);
      this.out?.send([0x80 | ch, pitch, 0]);
    }
    this.sounding.delete(slot);
  }

  private allNotesOff() {
    if (!this.out) return;
    for (let ch = 0; ch < 16; ch++) this.out.send([0xb0 | ch, 123, 0]);
  }

  status() {
    const now = performance.now();
    let position: number | null = null;
    if (this.playing && this.config.sync === 'internal') position = this.cycleAt(now);
    if (this.config.sync === 'clock' && this.clockPos >= 0) position = this.clockPos / 24 / this.config.beatsPerCycle;
    return {
      playing: this.playing,
      sync: this.config.sync,
      clock_running: this.config.sync === 'clock' ? this.clockRunning : undefined,
      clock_note: this.config.sync === 'clock' && !this.clockKnown
        ? 'Waiting for the DAW: press Play (from a stopped transport) so it sends Start or Song Position.' : undefined,
      clock_input: this.config.sync === 'clock' ? this.clockInName || this.config.clockInput : undefined,
      bpm: this.config.bpm,
      beats_per_cycle: this.config.beatsPerCycle,
      offset_ms: this.config.offsetMs,
      output: this.outName || this.config.output,
      cycle: position === null ? null : Math.round(position * 1000) / 1000,
      slots: [...this.slots].map(([name, s]) => ({ name, code: s.code, channel: s.channel ?? null, muted: s.muted })),
      warnings: [...this.warnings],
    };
  }

  shutdown() {
    this.stop();
    this.closeClock();
    this.out?.closePort();
  }
}
