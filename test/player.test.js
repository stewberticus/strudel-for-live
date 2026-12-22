// Live playback through a real MIDI loopback (virtual ports). Skipped where virtual ports aren't available.
import '../dist/quiet.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import midi from '@julusian/midi';
import { Player } from '../dist/player.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uniq = `${process.pid}-${Date.now()}`;

function canVirtual() {
  try { const o = new midi.Output(); o.openVirtualPort(`probe ${uniq}`); o.closePort(); return true; } catch { return false; }
}

function listen(name) {
  const inp = new midi.Input();
  const got = [];
  const i = midi.Input.getPortNames().findIndex((n) => n.includes(name));
  assert.ok(i >= 0, `port ${name} not visible`);
  inp.on('message', (_dt, m) => got.push({ t: performance.now(), m }));
  inp.openPort(i);
  return { got, close: () => inp.closePort() };
}

test('internal clock: timing, channels and stop', { skip: !canVirtual() }, async () => {
  const p = new Player();
  const out = `Strudel Test Out ${uniq}`;
  await p.configure({ bpm: 240, output: out }); // 1 beat = 250 ms, cycle = 1 s
  await p.setSlot('kick', 's("bd*4")', { channel: 10 });
  await p.setSlot('bass', 'note("c2 ~ ~ ~")', { channel: 2 });
  await p.start();
  const rx = listen(out);
  await sleep(2100);
  p.stop();
  await sleep(50);
  rx.close();
  p.shutdown();
  const ons = rx.got.filter((e) => (e.m[0] & 0xf0) === 0x90 && e.m[2] > 0);
  const kicks = ons.filter((e) => e.m[0] === 0x99 && e.m[1] === 36);
  const bass = ons.filter((e) => e.m[0] === 0x91 && e.m[1] === 36);
  assert.ok(kicks.length >= 7 && kicks.length <= 9, `kicks ${kicks.length}`);
  assert.ok(bass.length >= 1 && bass.length <= 3, `bass ${bass.length}`);
  const gaps = kicks.slice(1).map((e, i) => e.t - kicks[i].t);
  for (const g of gaps) assert.ok(Math.abs(g - 250) < 25, `kick gap ${g.toFixed(1)} ms`);
  const offs = rx.got.filter((e) => (e.m[0] & 0xf0) === 0x80).length;
  assert.ok(offs >= ons.length - 1, 'note-offs sent');
});

test('MIDI clock: starts on Start, follows tick tempo, stops on Stop', { skip: !canVirtual() }, async () => {
  const p = new Player();
  const out = `Strudel Test Out2 ${uniq}`;
  const clockName = `Strudel Test Clock ${uniq}`;
  await p.configure({ sync: 'clock', output: out, clockInput: clockName });
  await p.setSlot('kick', 's("bd*4")');
  await p.start();
  const rx = listen(out);
  const clk = new midi.Output();
  clk.openPort(midi.Output.getPortNames().findIndex((n) => n.includes(clockName)));
  await sleep(100);
  assert.equal(rx.got.length, 0, 'silent before Start');
  // 150 BPM: tick = 60000/150/24 = 16.67 ms; send 2 beats' worth (48 ticks) after Start.
  clk.send([0xfa]);
  const t0 = performance.now();
  for (let i = 0; i < 48; i++) {
    while (performance.now() < t0 + i * (60000 / 150 / 24)) await sleep(1);
    clk.send([0xf8]);
  }
  clk.send([0xfc]);
  await sleep(150);
  clk.closePort(); rx.close();
  const st = p.status();
  p.shutdown();
  const kicks = rx.got.filter((e) => e.m[0] === 0x90 && e.m[1] === 36 && e.m[2] > 0);
  assert.equal(kicks.length, 2, `expected beats 1 and 2, got ${kicks.length}`);
  assert.ok(Math.abs(kicks[0].t - t0) < 30, `first kick ${(kicks[0].t - t0).toFixed(1)} ms after Start`);
  assert.ok(Math.abs(kicks[1].t - kicks[0].t - 400) < 30, `beat gap ${(kicks[1].t - kicks[0].t).toFixed(1)} ms`);
  assert.ok(Math.abs(st.bpm - 150) < 5, `measured bpm ${st.bpm}`);
});

test('MIDI clock: playing after a stop lands on the DAW beat grid', { skip: !canVirtual() }, async () => {
  const p = new Player();
  const out = `Strudel Test Out3 ${uniq}`;
  const clockName = `Strudel Test Clock3 ${uniq}`;
  const clk = new midi.Output();
  let rx;
  try {
    await p.configure({ sync: 'clock', output: out, clockInput: clockName }); // clock port opens now
    clk.openPort(midi.Output.getPortNames().findIndex((n) => n.includes(clockName)));
    await sleep(50);
    const tick = 60000 / 150 / 24; // 150 BPM
    const sent = [];
    clk.send([0xfa]);
    const t0 = performance.now();
    for (let i = 0; i < 168; i++) {
      while (performance.now() < t0 + i * tick) await sleep(1);
      clk.send([0xf8]);
      sent.push(performance.now());
      if (i === 13) { // mid-beat start; the output port exists once playback starts
        await p.setSlot('kick', 's("bd*4")');
        await p.start();
        rx = listen(out);
      }
      if (i === 60) p.stop(); // during beat 3
      if (i === 109) { await p.setSlot('kick', 's("bd*4")'); await p.start(); } // odd tick, beat 5
    }
    clk.send([0xfc]);
    await sleep(100);
    const kicks = rx.got.filter((e) => e.m[0] === 0x90 && e.m[1] === 36 && e.m[2] > 0);
    const tickOf = (t) => sent.reduce((best, s, i) => (Math.abs(s - t) < Math.abs(sent[best] - t) ? i : best), 0);
    // Beats at ticks 24, 48 (first run), then 120, 144 (second run); never off the grid.
    assert.deepEqual(kicks.map((k) => tickOf(k.t)), [24, 48, 120, 144]);
  } finally {
    clk.closePort(); rx?.close(); p.shutdown();
  }
});

test('changing the output port while playing continues on the new port', { skip: !canVirtual() }, async () => {
  const p = new Player();
  const a = `Strudel Test A ${uniq}`, b = `Strudel Test B ${uniq}`;
  await p.configure({ bpm: 240, output: a });
  await p.setSlot('kick', 's("bd*4")');
  await p.start();
  await sleep(300);
  await p.configure({ output: b });
  await sleep(100);
  const rx = listen(b);
  await sleep(700);
  rx.close(); p.shutdown();
  const kicks = rx.got.filter((e) => e.m[0] === 0x90 && e.m[1] === 36 && e.m[2] > 0);
  assert.ok(kicks.length >= 2, `kicks on new port: ${kicks.length}`);
});
