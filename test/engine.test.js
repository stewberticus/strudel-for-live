import '../dist/quiet.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, PatternError } from '../dist/engine.js';

const pts = (r) => r.notes.map((n) => [n.pitch, n.start_time, n.duration]);

test('note names and subdivision', async () => {
  assert.deepEqual(pts(await render('note("c3 [e3 g3]")')), [[48, 0, 2], [52, 2, 1], [55, 3, 1]]);
});

test('scale degrees and chord voicings', async () => {
  assert.deepEqual((await render('n("0 2 4").scale("C4:minor")')).notes.map((n) => n.pitch), [60, 63, 67]);
  const ch = await render('chord("Am7").voicing()');
  assert.ok(ch.notes.length >= 4 && ch.notes.every((n) => n.start_time === 0 && n.duration === 4));
});

test('alternation across cycles and start offset', async () => {
  assert.deepEqual(pts(await render('note("<c3 g3>")', { cycles: 2 })), [[48, 0, 4], [55, 4, 4]]);
  assert.deepEqual(pts(await render('note("<c3 g3>")', { start: 1 })), [[55, 0, 4]]);
});

test('drums map to General MIDI, drum_map overrides', async () => {
  assert.deepEqual(pts(await render('s("bd*2 sd")')), [[36, 0, 1], [36, 1, 1], [38, 2, 2]]);
  assert.deepEqual(pts(await render('s("bd:3 x")', { drumMap: { x: 40 } })), [[36, 0, 2], [40, 2, 2]]);
});

test('euclid, triplets, stacks', async () => {
  assert.deepEqual((await render('s("bd(3,8)")')).notes.map((n) => n.start_time), [0, 1.5, 3]);
  assert.deepEqual((await render('note("c3*3")')).notes.map((n) => n.start_time), [0, 1.333, 2.667]);
  assert.deepEqual((await render('note("[c3,e3,g3]")')).notes.map((n) => n.pitch), [48, 52, 55]);
});

test('velocity, channel, legato', async () => {
  const r = await render('note("c3 c3").velocity("1 .5").gain("1 .5").midichan("2 3").legato(.5)');
  assert.deepEqual(r.notes.map((n) => [n.velocity, n.channel, n.duration]), [[127, 2, 1], [32, 3, 1]]);
  assert.equal((await render('note("c3")')).notes[0].velocity, 114);
});

test('notes are cut at the window end unless asked not to', async () => {
  const code = 'note("c e g").fast(1.5)';
  const last = (r) => r.notes.reduce((a, b) => (b.start_time > a.start_time ? b : a));
  const cut = last(await render(code));
  assert.equal(Math.round((cut.start_time + cut.duration) * 1000) / 1000, 4);
  const full = last(await render(code, { clipToWindow: false }));
  assert.ok(full.start_time + full.duration > 4);
});

test('ignored controls and unmapped sounds are reported', async () => {
  const r = await render('stack(note("c2").s("sawtooth").lpf(400).room(.3), s("mystery"))');
  assert.deepEqual(r.ignored_controls, ['cutoff', 'room']);
  assert.deepEqual(r.unmapped_sounds, ['mystery']);
  assert.equal(r.notes.length, 1);
});

test('random functions repeat; tempo calls are ignored', async () => {
  const code = 's("hh*16").degradeBy(.4).velocity(rand.range(.5, 1))';
  assert.deepEqual(await render(code, { cycles: 2 }), await render(code, { cycles: 2 }));
  assert.deepEqual(pts(await render('setcpm(30)\nnote("c3 d3")', { beatsPerCycle: 8 })), [[48, 0, 4], [50, 4, 4]]);
});

test('bad code and non-patterns raise PatternError', async () => {
  await assert.rejects(render('note("c3"'), PatternError);
  await assert.rejects(render('1 + 1'), PatternError);
});

test('labelled lines play stacked, tag notes by part, and can be picked', async () => {
  const code = 'drums: s("bd*2")\nbass: note("c2")\n_muted: note("c5")';
  const r = await render(code);
  assert.deepEqual(r.parts, ['drums', 'bass']);
  assert.deepEqual(r.notes.map((n) => [n.part, n.pitch]), [['drums', 36], ['bass', 36], ['drums', 36]]);
  assert.deepEqual((await render(code, { part: 'bass' })).notes.map((n) => n.pitch), [36]);
  await assert.rejects(render(code, { part: 'nope' }), /Parts: drums, bass/);
  const anon = await render('$: s("bd")\n$: note("e3")');
  assert.deepEqual(anon.parts, ['part1', 'part2']);
});

test('REPL visuals, output targets, sliders and samples() are accepted', async () => {
  const r = await render("samples('github:tidalcycles/dirt-samples')\nnote(\"c3 e3\").gain(slider(.5, 0, 1)).pianoroll()._scope().midi()");
  assert.deepEqual(r.notes.map((n) => [n.pitch, n.velocity]), [[48, 57], [52, 57]]);
});
