import type { Scene, Section } from '../../src/sections.js';
import type { RenderTarget } from './append.js';

interface PreviewTrack {
  name: string;
  parts: string;
  channel: number;
}

/** Only send the shape of the song to the web views. The MIDI stays in Max. */
interface Summary {
  bars: number;
  repeats: boolean;
  tracks: PreviewTrack[];
  firstScene: number; // Live's 1-based numbering
  startBar: number;
  loops: number[][]; // scene, then destination track. Zero denotes a silent slot.
  order: [number, number, number][]; // first bar, last bar (inclusive), scene index
  sessionClips: number;
  arrangementClips: number;
}

export type PreviewState = { id: number; target: RenderTarget } & (
  | { status: 'loading' }
  | { status: 'ready'; plan: Summary }
  | { status: 'error'; message: string }
);

export function summarizePlan(
  target: RenderTarget, tracks: PreviewTrack[], scenes: Scene[], sections: Section[],
  firstScene: number, startBar: number, bars: number, repeats: boolean,
): Summary {
  const clips = (rows: { loops: number[] }[]) =>
    rows.reduce((n, row) => n + row.loops.filter(Boolean).length, 0);
  return {
    bars, repeats, tracks, firstScene, startBar,
    loops: scenes.map((s) => s.loops),
    order: sections.map((s) => [s.start + startBar, s.end + startBar - 1, s.scene]),
    sessionClips: target === 'arrangement' ? 0 : clips(scenes),
    arrangementClips: target === 'session' ? 0 : clips(sections),
  };
}
