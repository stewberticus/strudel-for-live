// Standard MIDI File (type 1) writer: a tempo track plus one named track per part.
import type { Note } from './engine.js';

export interface MidiTrack {
  name: string;
  notes: Note[];
}

const PPQ = 480;

function vlq(n: number): number[] {
  const bytes = [n & 0x7f];
  while ((n >>= 7) > 0) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
}

function chunk(type: string, data: number[]): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'ascii');
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, Buffer.from(data)]);
}

function meta(type: number, payload: number[]): number[] {
  return [0xff, type, ...vlq(payload.length), ...payload];
}

function text(s: string): number[] {
  return [...Buffer.from(s, 'utf8')];
}

function trackData(events: { tick: number; order: number; bytes: number[] }[], endTick: number): number[] {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const data: number[] = [];
  let last = 0;
  for (const e of events) {
    data.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  data.push(...vlq(Math.max(0, endTick - last)), ...meta(0x2f, []));
  return data;
}

/** Encode tracks as a type-1 .mid file. `lengthBeats` sets where each track ends (loop length). */
export function encodeMidi(tracks: MidiTrack[], bpm: number, lengthBeats: number, beatsPerBar = 4): Buffer {
  const endTick = Math.round(lengthBeats * PPQ);
  const usPerBeat = Math.round(60_000_000 / bpm);
  const tempo = trackData([
    { tick: 0, order: 0, bytes: meta(0x03, text('Tempo')) },
    { tick: 0, order: 1, bytes: meta(0x51, [(usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff]) },
    { tick: 0, order: 2, bytes: meta(0x58, [beatsPerBar, 2, 24, 8]) },
  ], endTick);

  const chunks = [chunk('MTrk', tempo)];
  for (const t of tracks) {
    const ev: { tick: number; order: number; bytes: number[] }[] = [
      { tick: 0, order: 0, bytes: meta(0x03, text(t.name)) },
    ];
    for (const n of t.notes) {
      if (n.mute) continue;
      const ch = (n.channel - 1) & 0x0f;
      const on = Math.round(n.start_time * PPQ);
      const off = Math.max(on + 1, Math.round((n.start_time + n.duration) * PPQ));
      // Note-offs sort before note-ons on the same tick, so repeated notes retrigger cleanly.
      ev.push({ tick: on, order: 2, bytes: [0x90 | ch, n.pitch, n.velocity] });
      ev.push({ tick: off, order: 1, bytes: [0x80 | ch, n.pitch, 0] });
    }
    chunks.push(chunk('MTrk', trackData(ev, endTick)));
  }

  const header = chunk('MThd', [0, 1, (chunks.length >> 8) & 0xff, chunks.length & 0xff, (PPQ >> 8) & 0xff, PPQ & 0xff]);
  return Buffer.concat([header, ...chunks]);
}
