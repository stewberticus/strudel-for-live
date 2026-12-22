import '../dist/quiet.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileParts, queryEvents } from '../dist/engine.js';
import { moveSlider, restoreSliders, syncSliders } from '../dist/sliders.js';

const first = ({ pattern }) => queryEvents(pattern, 0, 1, {})[0];

test('slider slots use Strudel call sites in source order and evaluated numeric arguments', async () => {
  const code = `// slider(0) is a comment
    const pitch = () => slider(1/2, -2, 2, .25)
    const level = slider(.3)
    lead: note(60 + pitch()).velocity(level).gain(slider(.5))
  `;
  const c = await compileParts(code, []);
  assert.deepEqual(c.sliders.map(s => [s.slot, s.name, s.value]), [[1, 'Slider 1', .5], [2, 'level', .3], [3, 'gain', .5]]);
  assert.deepEqual(c.sliders[0], { slot: 1, name: 'Slider 1', min: -2, max: 2, initial: .5, step: .25, value: .5, normalized: .625 });
  assert.equal(c.parts[0].name, 'lead');
  assert.equal(first(c).level, .15);
});

test('continuous dial movement quantizes only musical values and leaves old snapshots intact', async () => {
  const code = 'note(slider(60, 48, 72, 1)).velocity(slider(.2, 0, 1, .1))';
  const initial = await compileParts(code, []);
  const moved = moveSlider(moveSlider(initial.sliders, 1, .88), 2, .31);
  assert.deepEqual(moved.map(s => [s.normalized, s.value]), [[.88, 69], [.31, .3]]);
  const later = await compileParts(code, moved);
  assert.deepEqual([first(later).pitch, first(later).level], [69, .3]);
  assert.deepEqual([first(initial).pitch, first(initial).level], [60, .2]);
  assert.equal(moveSlider(moved, 2, .32)[1].value, .3);
  assert.equal(moveSlider(moved, 2, .15)[1].value, .2);
  assert.equal(moveSlider(moved, 1, 2)[0].value, 72);
  assert.equal(moveSlider(moved, 1, -1)[0].value, 48);
  assert.equal(moveSlider(moved, 2, .31), moved);
  assert.equal(moveSlider(moved, 1, NaN), moved);
  assert.equal(moveSlider(moved, 3, .4), moved);
});

test('delayed slider callbacks warn on Apply and leave later dial numbers stable', async () => {
  const code = 'note(60).fmap(v => ({ ...v, velocity: slider(.5) })).gain(slider(.75))';
  const c = await compileParts(code, []);
  assert.match(c.sliderWarning, /S1.*top-level const/);
  assert.equal(first(c).level, .375);
  assert.deepEqual(c.sliders.map(s => s.slot), [2]);
  const fixed = await compileParts('const level = slider(.5)\nnote(60).fmap(v => ({...v, velocity: level}))', []);
  assert.equal(fixed.sliderWarning, undefined);
  assert.equal(fixed.sliders[0].name, 'level');
});

test('device calls isolate queued input from edits and the standalone compiler cache', async () => {
  const code = 'note(60).velocity(slider(.24, 0, 1, .1))';
  const original = await compileParts(code);
  const { sliders } = await compileParts(code, []);
  assert.equal(first(original).level, .24);
  assert.deepEqual(original.sliders, []);
  const changing = moveSlider(sliders, 1, .75);
  const pending = compileParts(code, changing);
  changing[0].normalized = .11;
  const [a, b] = await Promise.all([pending, compileParts(code, changing)]);
  assert.equal(first(a).level, .8);
  assert.equal(first(b).level, .1);
  assert.equal(await compileParts(code), original);
  assert.equal(first(await compileParts(code)).level, .24);
});

test('preserve matching bindings across edits and restores, reset changed controls', async () => {
  const code = 'const loud = slider(.5)\nnote(60).velocity(loud)';
  const moved = moveSlider((await compileParts(code, [])).sliders, 1, .825);
  const restored = restoreSliders(JSON.parse(JSON.stringify(moved)));
  assert.deepEqual(restored, moved);
  assert.equal(first(await compileParts('// whitespace\n' + code, restored)).level, .825);
  assert.equal(first(await compileParts(code.replace('.5', '.4'), restored)).level, .4);
  assert.equal(first(await compileParts(code.replaceAll('loud', 'soft'), restored)).level, .5);
  assert.equal(first(await compileParts(code.replace('.5', '.5, 0, 2'), restored)).level, .5);
});

test('reject malformed saved data and recompute untrusted values', async () => {
  const [s] = (await compileParts('note(slider(60, 40, 80, 1))', [])).sliders;
  for (const bad of [undefined, null, 1, '[]', {}, Array(9).fill(s), [null, 1, 'string'], [{ ...s, slot: 9 }],
    [{ ...s, name: '<html>' }], [{ ...s, normalized: -1 }], [{ ...s, step: 0 }], [{ ...s, min: 80 }],
    [{ ...s, initial: Infinity }], [{ ...s, max: '80' }], [{ ...s, normalized: null }]]) {
    assert.deepEqual(restoreSliders(bad), []);
  }
  assert.deepEqual(restoreSliders([null, { ...s, value: -300, extra: true }, s]), [s]);
});

test('dial initialization and removal use silent set messages, with no unchanged echoes', async () => {
  const { sliders } = await compileParts('note(60).velocity(slider(.25))', []);
  const sent = [];
  const send = (...message) => sent.push(message);
  syncSliders(sliders, [], send);
  syncSliders(sliders, restoreSliders(sliders), send);
  syncSliders([], sliders, send);
  assert.deepEqual(sent, [['s1', 'active', 1], ['s1', 'set', .25], ['s1', 'active', 0], ['s1', 'set', 0]]);
});

test('invalid bindings report errors without poisoning the next evaluation', async () => {
  const source = n => 'note(60)' + '.gain(slider(.5))'.repeat(n);
  await assert.rejects(compileParts(source(9), []), /at most 8/);
  await assert.rejects(compileParts('note(slider(1, 2, 1))', []), /increasing range/);
  await assert.rejects(compileParts('note(slider(1, 0, 2, 0))', []), /positive step/);
  assert.equal((await compileParts(source(8), [])).sliders.length, 8);
  assert.equal(first(await compileParts('note(60)', [])).pitch, 60);
});
