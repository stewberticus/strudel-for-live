import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeMidi } from '../dist/midifile.js';

function readVlq(b, i) {
  let v = 0;
  for (;;) { const x = b[i++]; v = (v << 7) | (x & 0x7f); if (!(x & 0x80)) return [v, i]; }
}

function parse(buf) {
  assert.equal(buf.toString('ascii', 0, 4), 'MThd');
  const ntrks = buf.readUInt16BE(10), ppq = buf.readUInt16BE(12);
  let i = 14; const tracks = [];
  for (let t = 0; t < ntrks; t++) {
    assert.equal(buf.toString('ascii', i, i + 4), 'MTrk');
    const len = buf.readUInt32BE(i + 4); let p = i + 8; const end = p + len;
    let tick = 0; const ev = [];
    while (p < end) {
      let d; [d, p] = readVlq(buf, p); tick += d;
      const s = buf[p];
      if (s === 0xff) { const type = buf[p + 1]; let l; [l, p] = readVlq(buf, p + 2); ev.push({ tick, meta: type, data: [...buf.subarray(p, p + l)] }); p += l; }
      else { ev.push({ tick, status: s, d1: buf[p + 1], d2: buf[p + 2] }); p += 3; }
    }
    tracks.push(ev); i = end;
  }
  return { format: buf.readUInt16BE(8), ppq, tracks };
}

test('type-1 file with tempo, named tracks, note on/off and loop length', () => {
  const notes = [
    { pitch: 36, start_time: 0, duration: 1, velocity: 100, channel: 10, mute: false },
    { pitch: 36, start_time: 1, duration: 1, velocity: 90, channel: 10, mute: false },
    { pitch: 60, start_time: 2, duration: 0.5, velocity: 80, channel: 10, mute: true },
  ];
  const f = parse(encodeMidi([{ name: 'Drums', notes }], 124, 4));
  assert.equal(f.format, 1); assert.equal(f.ppq, 480); assert.equal(f.tracks.length, 2);
  const tempo = f.tracks[0].find((e) => e.meta === 0x51).data;
  assert.equal((tempo[0] << 16) | (tempo[1] << 8) | tempo[2], Math.round(60e6 / 124));
  const tr = f.tracks[1];
  assert.equal(Buffer.from(tr[0].data).toString(), 'Drums');
  const midi = tr.filter((e) => e.status !== undefined);
  assert.deepEqual(midi.map((e) => [e.tick, e.status, e.d1, e.d2]), [
    [0, 0x99, 36, 100], [480, 0x89, 36, 0], [480, 0x99, 36, 90], [960, 0x89, 36, 0],
  ]);
  assert.equal(tr.at(-1).meta, 0x2f); assert.equal(tr.at(-1).tick, 1920);
});
