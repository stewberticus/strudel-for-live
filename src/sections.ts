// Split a song into the fewest short loops that reproduce it: for rendering to scenes instead of
// one clip as long as the song. Pure (no Live, no Max), so the device and tests share it.
import type { MidiEvent } from './engine.js';

/** Note events of one destination (a track: its parts merged) with an onset in [from, to) cycles. */
export type Query = (from: number, to: number) => MidiEvent[];

export interface Section {
  /** First cycle and end cycle (exclusive) of this stretch of the song. */
  start: number;
  end: number;
  /** Per destination: loop length in cycles that repeats through the section, 0 if silent. */
  loops: number[];
  /** Index into `scenes`: sections with the same content share a scene. */
  scene: number;
}

export interface Scene {
  /** The section the clips are taken from (its first appearance). */
  start: number;
  end: number;
  loops: number[];
  /** Every [start, end) in the song where this scene plays. */
  plays: [number, number][];
}

/**
 * A query that answers whole-bar ranges from a per-bar cache, so each bar of the song is asked
 * of Strudel once (planning asks for the same bars many times). Other ranges go straight to `q`.
 * `bar(b)` fills one bar ahead of time, so a caller can spread the work out.
 */
export function barCache(q: Query): { query: Query; bar: (b: number) => MidiEvent[] } {
  const bars = new Map<number, MidiEvent[]>();
  const bar = (b: number) => {
    let events = bars.get(b);
    if (!events) { events = q(b, b + 1); bars.set(b, events); }
    return events;
  };
  const query: Query = (from, to) => {
    if (!Number.isInteger(from) || !Number.isInteger(to)) return q(from, to);
    const out: MidiEvent[] = [];
    for (let b = from; b < to; b++) out.push(...bar(b));
    return out;
  };
  return { query, bar };
}

// Times are compared on a grid of 1/960 cycle (240 ticks per beat): Strudel's float arithmetic
// gives the same note slightly different lengths in different bars (0.0875 vs 0.08749999...).
const tick = (x: number) => Math.round(x * 960);
const lvl = (x: number) => Math.round(x * 1000);

/** The notes in [from, to) as a string, with times relative to `from` and lengths cut at `to`. */
function fingerprint(q: Query, from: number, to: number): string {
  return q(from, to)
    .map((e) => [tick(e.begin - from), tick(Math.min(e.end, to) - e.begin), e.pitch, lvl(e.level), e.channel].join(','))
    .sort()
    .join(';');
}

function divisors(n: number): number[] {
  const out: number[] = [];
  for (let d = 1; d <= n; d++) if (n % d === 0) out.push(d);
  return out;
}

/** Shortest loop (in whole cycles) that repeats exactly through [start, end); 0 when silent. */
export function loopLength(q: Query, start: number, end: number): number {
  const len = end - start;
  if (!q(start, end).length) return 0;
  for (const p of divisors(len)) {
    const first = fingerprint(q, start, start + p);
    let same = true;
    for (let t = start + p; t < end && same; t += p) same = fingerprint(q, t, t + p) === first;
    if (same) return p;
  }
  return len;
}

/**
 * How long a song without arrange() is: the shortest number of cycles after which every
 * destination repeats, checked bar by bar over `horizon` cycles (so a period must repeat at
 * least twice). `repeats` is false when nothing up to horizon / 2 fits, e.g. random patterns.
 */
export function cycleLength(groups: Query[], horizon = 128): { cycles: number; repeats: boolean } {
  const bars = groups.map((q) => Array.from({ length: horizon }, (_, b) => fingerprint(q, b, b + 1)));
  for (let p = 1; p <= horizon / 2; p++) {
    if (bars.every((fp) => fp.every((x, b) => b < p || x === fp[b - p]))) return { cycles: p, repeats: true };
  }
  return { cycles: horizon / 2, repeats: false };
}

const loopsOf = (groups: Query[], start: number, end: number) => groups.map((q) => loopLength(q, start, end));
const cost = (loops: number[]) => loops.reduce((a, b) => a + b, 0);

/**
 * Plan scenes for [0, cycles). Boundaries (from the code's arrange() calls) give the candidate
 * sections. Neighbours are merged while that makes the clips shorter in total (e.g. two 8-bar
 * halves of a 16-bar hook become one 16-bar section; a tie keeps them apart, since separate
 * sections are easier to arrange), then sections with identical content
 * share a scene.
 */
export function planSections(groups: Query[], cycles: number, boundaries: number[] = [0, cycles]) {
  const points = [...new Set([0, ...boundaries.filter((b) => b > 0 && b < cycles), cycles])].sort((a, b) => a - b);
  let secs = points.slice(0, -1).map((s, i) => ({ start: s, end: points[i + 1], loops: loopsOf(groups, s, points[i + 1]) }));

  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i + 1 < secs.length; i++) {
      const a = secs[i], b = secs[i + 1];
      const loops = loopsOf(groups, a.start, b.end);
      if (cost(loops) < cost(a.loops) + cost(b.loops)) {
        secs.splice(i, 2, { start: a.start, end: b.end, loops });
        merged = true;
        i--;
      }
    }
  }

  const scenes: Scene[] = [];
  const byKey = new Map<string, number>();
  const sections: Section[] = secs.map((s) => {
    const key = s.loops.join(',') + '|' + groups.map((q, g) => fingerprint(q, s.start, s.start + (s.loops[g] || 1))).join('|');
    let scene = byKey.get(key);
    if (scene === undefined) {
      scene = scenes.length;
      byKey.set(key, scene);
      scenes.push({ start: s.start, end: s.end, loops: s.loops, plays: [] });
    }
    scenes[scene].plays.push([s.start, s.end]);
    return { ...s, scene };
  });
  return { sections, scenes };
}
