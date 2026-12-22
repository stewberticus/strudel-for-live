// Strudel pattern code -> MIDI note events. Uses Strudel's own pattern engine
// (@strudel/core + mini-notation + tonal); no audio engine, no browser.
import * as core from '@strudel/core';
import * as mini from '@strudel/mini';
import * as tonal from '@strudel/tonal';
import { evaluate, transpiler } from '@strudel/transpiler';
import { bindSliders, restoreSliders, type Slider } from './sliders.js';

/** A MIDI note. Times are in beats (quarter notes) from the start of the queried window. */
export interface Note {
  pitch: number;
  start_time: number;
  duration: number;
  velocity: number;
  /** MIDI channel 1-16. */
  channel: number;
  mute: boolean;
  /** Label of the part the note came from, for code with labelled lines (`drums: ...`). */
  part?: string;
}

export interface RenderOptions {
  /** First cycle to render (default 0). */
  start?: number;
  /** Number of cycles to render (default 1). */
  cycles?: number;
  /** Beats per cycle (default 4: one cycle = one 4/4 bar). */
  beatsPerCycle?: number;
  /** Semitones added to every pitched note (not to drum-mapped sounds). */
  transpose?: number;
  /** Extra or overriding sound name -> MIDI note entries for drums. */
  drumMap?: Record<string, number>;
  /** Channel for events without .midichan() (default 1). */
  channel?: number;
  /** Cut notes that run past the end of the window (default true). */
  clipToWindow?: boolean;
  /** Render only this labelled part. */
  part?: string;
}

export interface RenderResult {
  notes: Note[];
  length_beats: number;
  /** Controls in the pattern with no MIDI meaning (lpf, room, ...): they were ignored. */
  ignored_controls: string[];
  /** Sound names that had no pitch and no drum mapping: those events were skipped. */
  unmapped_sounds: string[];
  /** Labelled parts in the code (empty when it has none). */
  parts: string[];
}

/** General MIDI percussion notes, keyed by Strudel / Tidal sound names (Drum Rack: bd = C1). */
export const GM_DRUMS: Record<string, number> = {
  bd: 36, kick: 36, sd: 38, snare: 38, rim: 37, rs: 37, cp: 39, clap: 39,
  hh: 42, ch: 42, hat: 42, ph: 44, oh: 46, lt: 41, mt: 45, ht: 48, tom: 45,
  cr: 49, crash: 49, rd: 51, ride: 51, cb: 56, cowbell: 56, tb: 54, tamb: 54,
  sh: 70, shaker: 70, perc: 67, misc: 75, fx: 49,
};

/** Value keys that mean something for MIDI; anything else is reported as ignored. */
const MIDI_KEYS = new Set([
  'note', 'n', 'freq', 's', 'sound', 'bank', 'velocity', 'gain', 'midichan', 'legato', 'clip', 'value',
]);

const noop = () => {};
let ready: Promise<void> | undefined;

/** Labelled blocks (`$: ...`, `drums: ...`) collected while code is evaluated. */
let collecting: { name: string; pattern: any }[] | null = null;
/** Section lengths (in cycles) of every arrange(...) call made while code is evaluated. */
let arranging: number[][] | null = null;

/** REPL features that live outside the pattern packages: labels, visuals, output targets, sliders. */
function installReplShims() {
  const P = core.Pattern.prototype;
  // The transpiler turns `name: pattern` into pattern.p('name'); the REPL plays all of them stacked.
  P.p = function (id: unknown) {
    collecting?.push({ name: String(id), pattern: this });
    return this;
  };
  // Visuals and output targets do nothing here: the output is always MIDI.
  const passthrough = ['pianoroll', 'punchcard', 'scope', 'fscope', 'tscope', 'spiral', 'wordfall',
    'spectrum', 'pitchwheel', 'markcss', 'draw', 'animate', 'midi', 'osc', 'webaudio', 'superdirt', 'mqtt'];
  for (const m of passthrough) {
    for (const name of [m, `_${m}`]) {
      if (!(name in P)) P[name] = function () { return this; };
    }
  }
}

/** Load Strudel's functions into the evaluation scope (once). */
export function init(): Promise<void> {
  ready ??= (async () => {
    installReplShims();
    await core.evalScope(core, mini, tonal, {
      // REPL-only helpers. Tempo is set by the player or the DAW, and there is no audio engine.
      setcps: noop, setcpm: noop, setCps: noop, setCpm: noop, samples: noop, hush: noop,
      soundAlias: noop, aliasBank: noop, initHydra: noop,
      // UI sliders evaluate to their starting value.
      slider: (value: unknown) => value,
      sliderWithID: (_id: unknown, value: unknown) => value,
      // arrange([bars, pattern], ...) as usual, noting the section lengths so the song's form
      // (where sections start and end) can be read back after evaluation.
      arrange: (...sections: any[]) => {
        arranging?.push(sections.map((s) => Number(Array.isArray(s) ? s[0] : 1)));
        return (core as any).arrange(...sections);
      },
    });
  })();
  return ready!;
}

export class PatternError extends Error {}

export interface Compiled {
  /** Everything that plays: the labelled parts stacked, or the code's last expression. */
  pattern: any;
  /** Labelled parts that play (muted `_name:` parts left out); empty when the code has no labels. */
  parts: { name: string; pattern: any }[];
  /** Snapshot of the controls used by this evaluation (empty outside Live). */
  sliders: Slider[];
  /** Calls skipped during evaluation, e.g. inside a callback that runs only during playback. */
  sliderWarning?: string;
  /**
   * The song's form, when the code uses arrange(): its length in cycles and every section
   * boundary (including 0 and the end). Taken from the arrange() calls that span the whole song,
   * so arranges nested inside a section don't add boundaries.
   */
  form?: Form;
}

export interface Form { cycles: number; boundaries: number[] }

/** Song length and section boundaries from the section lengths of each arrange() call. */
export function formOf(arranges: number[][]): Form | undefined {
  const totals = arranges.map((a) => a.reduce((x, y) => x + y, 0));
  const cycles = Math.max(0, ...totals);
  if (!(cycles > 0)) return undefined;
  const points = new Set<number>([0, cycles]);
  arranges.forEach((a, i) => {
    if (totals[i] !== cycles) return;
    let t = 0;
    for (const len of a) points.add((t += len));
  });
  return { cycles, boundaries: [...points].sort((x, y) => x - y) };
}

const cache = new Map<string, Compiled>();
let queue: Promise<unknown> = Promise.resolve();

// Dial movements reuse the last transpiled program. Each invocation closes over a new
// resolver so a query of an older pattern never sees the new dial values.
let program: {
  code: string;
  run: (resolve: ReturnType<typeof bindSliders>['resolve']) => Promise<any>;
  widgets: { type: string; from: number }[];
} | undefined;

async function evaluateDevice(code: string, previous: Slider[]) {
  if (program?.code !== code) {
    const { output, widgets } = transpiler(code);
    const { pattern: run } = await core.evaluate(`async (sliderWithID) => {\n${output}\n}`);
    program = { code, run, widgets };
  }
  const controls = bindSliders(code, program.widgets, previous);
  const pattern = await program.run(controls.resolve);
  return { pattern, ...controls.snapshot() };
}

/** True for labels the REPL mutes: a leading or trailing underscore (`_$:`, `drums_:`). */
const isMuted = (name: string) => name.startsWith('_') || name.endsWith('_');

/** Pass a snapshot (initially []) to enable Live slider bindings. Standalone calls use defaults. */
export function compileParts(code: string, previousSliders?: readonly Slider[]): Promise<Compiled> {
  const previous = previousSliders === undefined ? undefined : restoreSliders(previousSliders);
  // Evaluations run one at a time, because labels are collected in a shared list.
  const run = queue.then(async () => {
    await init();
    const hit = previous === undefined && cache.get(code);
    if (hit) return hit;
    collecting = [];
    arranging = [];
    let last: any;
    let sliders: Slider[] = [];
    let sliderWarning: string | undefined;
    let labelled: { name: string; pattern: any }[];
    let arranges: number[][];
    try {
      if (previous) ({ pattern: last, sliders, sliderWarning } = await evaluateDevice(code, previous));
      else ({ pattern: last } = await evaluate(code));
    } catch (e: any) {
      throw new PatternError(`Strudel couldn't evaluate the code: ${e?.message ?? e}`);
    } finally {
      labelled = collecting;
      collecting = null;
      arranges = arranging;
      arranging = null;
    }
    const form = formOf(arranges);
    let result: Compiled;
    if (labelled.length) {
      // Unnamed `$:` blocks get numbered names, so each can become its own track.
      let n = 0;
      const parts = labelled
        .filter((p) => !isMuted(p.name))
        .map((p) => ({ name: p.name === '$' ? `part${++n}` : p.name, pattern: p.pattern }));
      const pattern = parts.length ? core.stack(...parts.map((p) => p.pattern)) : core.silence;
      result = { pattern, parts, form, sliders, sliderWarning };
    } else {
      if (!last || typeof last.queryArc !== 'function') {
        throw new PatternError('The code did not end in a pattern: the last expression must be one, e.g. note("c3 e3 g3"), or use labelled lines like `drums: s("bd*4")`.');
      }
      result = { pattern: last, parts: [], form, sliders, sliderWarning };
    }
    if (previous === undefined) {
      if (cache.size > 200) cache.clear();
      cache.set(code, result);
    }
    return result;
  });
  queue = run.catch(noop);
  return run;
}

/** Evaluate Strudel code to the single pattern that plays. */
export async function compile(code: string): Promise<any> {
  return (await compileParts(code)).pattern;
}

function toMidi(x: unknown): number | null {
  if (typeof x === 'number') return x;
  if (typeof x === 'string') {
    if (/^-?\d+(\.\d+)?$/.test(x)) return Number(x);
    try {
      return core.noteToMidi(x);
    } catch {
      return null;
    }
  }
  return null;
}

export interface MidiEvent {
  /** Onset and end in cycles (absolute). */
  begin: number;
  end: number;
  pitch: number;
  /** 0-1, before scaling to MIDI velocity. */
  level: number;
  channel: number;
}

/**
 * Note events with an onset inside [from, to) cycles. Shared by rendering and live playback.
 * Mutates `ignored` / `unmapped` to collect what couldn't become MIDI.
 */
export function queryEvents(
  pattern: any, from: number, to: number,
  opts: { transpose?: number; drumMap?: Record<string, number>; channel?: number; throwOnError?: boolean },
  ignored = new Set<string>(), unmapped = new Set<string>(),
): MidiEvent[] {
  const drums = { ...GM_DRUMS, ...(opts.drumMap ?? {}) };
  const out: MidiEvent[] = [];
  // Strudel's queryArc logs exceptions and returns silence. During Apply and
  // render planning use the underlying query so the editor can show the error
  // and an invalid part cannot silently disappear from a take.
  const haps = opts.throwOnError && typeof pattern.query === 'function'
    ? pattern.query(new core.State(new core.TimeSpan(from, to), {}))
    : pattern.queryArc(from, to);
  for (const hap of haps) {
    // Continuous signals have no whole; fragments of earlier notes have no onset.
    if (!hap.whole || !hap.hasOnset()) continue;
    let v = hap.value;
    if (v === null || typeof v !== 'object') v = { value: v };

    const sound = String(v.s ?? v.sound ?? '').split(':')[0];
    let pitch: number | null = null;
    let drum = false;
    if (v.note !== undefined) pitch = toMidi(v.note);
    else if (v.freq !== undefined) pitch = core.freqToMidi(Number(v.freq));
    else if (sound && sound in drums) { pitch = drums[sound]; drum = true; }
    else if (v.n !== undefined) pitch = toMidi(v.n);
    else if (v.value !== undefined) pitch = toMidi(v.value);
    if (pitch === null || Number.isNaN(pitch)) {
      unmapped.add(sound || JSON.stringify(v));
      continue;
    }
    if (!drum) pitch += opts.transpose ?? 0;
    pitch = Math.round(pitch);
    if (pitch < 0 || pitch > 127) continue;

    for (const k of Object.keys(v)) if (!MIDI_KEYS.has(k)) ignored.add(k);
    const begin = Number(hap.whole.begin.valueOf());
    const len = Number(hap.whole.end.valueOf()) - begin;
    const level = Number(v.velocity ?? 0.9) * Number(v.gain ?? 1);
    const ch = Number(v.midichan ?? opts.channel ?? 1);
    out.push({
      begin,
      end: begin + len * Number(v.clip ?? v.legato ?? 1),
      pitch,
      level,
      channel: Math.min(16, Math.max(1, Math.round(ch))),
    });
  }
  return out;
}

export const toVelocity = (level: number) => Math.max(1, Math.min(127, Math.round(127 * level)));

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Render `cycles` cycles of Strudel code as MIDI notes, in beats from the window start. */
export async function render(code: string, o: RenderOptions = {}): Promise<RenderResult> {
  const start = o.start ?? 0;
  const cycles = o.cycles ?? 1;
  const bpc = o.beatsPerCycle ?? 4;
  if (!(cycles > 0) || cycles > 4096) throw new PatternError('cycles must be between 0 and 4096');
  if (!(bpc > 0)) throw new PatternError('beats_per_cycle must be positive');
  const compiled = await compileParts(code);
  let sources: { name?: string; pattern: any }[] = compiled.parts.length ? compiled.parts : [{ pattern: compiled.pattern }];
  if (o.part !== undefined) {
    sources = compiled.parts.filter((p) => p.name === o.part);
    if (!sources.length) {
      throw new PatternError(`No part named "${o.part}". Parts: ${compiled.parts.map((p) => p.name).join(', ') || 'none (the code has no labelled lines)'}`);
    }
  }
  const ignored = new Set<string>();
  const unmapped = new Set<string>();
  const length = cycles * bpc;
  const notes: Note[] = [];
  for (const src of sources) {
    for (const e of queryEvents(src.pattern, start, start + cycles, o, ignored, unmapped)) {
      const s = (e.begin - start) * bpc;
      let end = (e.end - start) * bpc;
      if (o.clipToWindow ?? true) end = Math.min(end, length);
      const note: Note = {
        pitch: e.pitch, start_time: r3(s), duration: r3(Math.max(end - s, 0.001)),
        velocity: toVelocity(e.level), channel: e.channel, mute: false,
      };
      if (src.name !== undefined) note.part = src.name;
      notes.push(note);
    }
    if (notes.length > 100_000) throw new PatternError(`Too many notes (over 100000); render fewer cycles.`);
  }
  notes.sort((a, b) => a.start_time - b.start_time || a.pitch - b.pitch);
  return { notes, length_beats: length, ignored_controls: [...ignored].sort(), unmapped_sounds: [...unmapped].sort(), parts: compiled.parts.map((p) => p.name) };
}
