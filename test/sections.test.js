// Song form from arrange() and the plan for rendering a song as scenes of short loops.
import '../dist/quiet.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileParts, formOf, queryEvents } from '../dist/engine.js';
import { cycleLength, loopLength, planSections } from '../dist/sections.js';

test('form: song length and boundaries come from the arrange() calls that span the song', () => {
  assert.deepEqual(formOf([[8, 16], [24], [4, 4]]), { cycles: 24, boundaries: [0, 8, 24] });
  assert.equal(formOf([]), undefined);
});

// A small song: 4 bars intro (no bass), 8 bars verse, 8 bars chorus, verse again, chorus again.
const SONG = `
const verseDrums = s("<[bd sd bd sd]!3 [bd sd sd sd]>")
const chorusDrums = s("bd*2 sd")
drums: arrange([4, s("bd ~ ~ ~")], [8, verseDrums], [8, chorusDrums], [8, verseDrums], [8, chorusDrums])
bass: arrange([4, silence], [8, note("<40 43>")], [8, note("45*2")], [8, note("<40 43>")], [8, note("45*2")])
lead: arrange([12, silence], [8, note("<e4 g4 a4 b4>")], [8, silence], [8, note("<e4 g4 a4 b4>")])
`;

test('sections: one scene per distinct section, loops as short as they repeat', async () => {
  const c = await compileParts(SONG);
  assert.deepEqual(c.form, { cycles: 36, boundaries: [0, 4, 12, 20, 28, 36] });
  const groups = c.parts.map((p) => (a, b) => queryEvents(p.pattern, a, b, {}));

  assert.equal(loopLength(groups[0], 4, 12), 4, 'verse drums repeat every 4 bars');
  assert.equal(loopLength(groups[1], 0, 4), 0, 'silent bass in the intro');
  assert.equal(loopLength(groups[2], 12, 20), 4, 'chorus lead is a 4-bar phrase');

  const { sections, scenes } = planSections(groups, c.form.cycles, c.form.boundaries);
  assert.deepEqual(sections.map((s) => [s.start, s.end, s.scene]),
    [[0, 4, 0], [4, 12, 1], [12, 20, 2], [20, 28, 1], [28, 36, 2]],
    'the second verse and chorus reuse their scenes');
  assert.deepEqual(scenes.map((s) => s.loops), [[1, 0, 0], [4, 2, 0], [1, 1, 4]]);
  assert.deepEqual(scenes[1].plays, [[4, 12], [20, 28]]);
});

test('sections: without arrange() the whole range is one section with each loop as short as it repeats', async () => {
  const c = await compileParts('a: note("<c4 e4>")\nb: s("bd*4")');
  assert.equal(c.form, undefined);
  const groups = c.parts.map((p) => (x, y) => queryEvents(p.pattern, x, y, {}));
  const { scenes } = planSections(groups, 8);
  assert.deepEqual(scenes.map((s) => s.loops), [[2, 1]]);
});

test('song length without arrange(): when every part repeats, or a cap for patterns that never do', async () => {
  const groupsOf = async (code) => (await compileParts(code)).parts.map((p) => (a, b) => queryEvents(p.pattern, a, b, {}));
  assert.deepEqual(cycleLength(await groupsOf('a: note("<c4 e4 g4>")\nb: s("<bd sd>")')), { cycles: 6, repeats: true });
  assert.deepEqual(cycleLength(await groupsOf('a: note("<c4 c4 c4 e4>")')), { cycles: 4, repeats: true });
  assert.deepEqual(cycleLength(await groupsOf('a: n(irand(12).segment(4)).scale("C:major")')), { cycles: 64, repeats: false });
});
