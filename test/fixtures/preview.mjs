import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { liveSet } from './live.mjs';

function finish(set) {
  for (let i = 0; set.state().rendering && i < 300; i++) set.tick(120, 0, 0);
  assert.equal(set.state().rendering, false);
}

function preview(set, target = 'both') {
  set.ui('preview', target);
  finish(set);
  const result = set.state().preview;
  assert.equal(result.status, 'ready', result.message);
  assert.equal(result.target, target);
  return result;
}

// Register after the build in m4l.test.js, using the actual Max bundle.
export function previewTests() {
  test('preview: a later query failure stops the take even if another part plays', async () => {
    const set = await liveSet(`
      lead: arrange([4, note("a4")], [4, note("g4").fmap(() => lateQueryError())])
      bass: note("c3")
    `);
    set.ui('preview', 'both');
    finish(set);
    assert.match(set.state().preview.message, /lateQueryError/);
    assert.deepEqual(set.calls, []);
  });

  test('preview: show the exact append plan without modifying Live, then write it once', async () => {
    const set = await liveSet(`
      a: arrange([4, note("a2")], [8, note("<d3 bb2>")], [4, note("a2")])
      b: arrange([4, note("<c2 f2>")], [8, note("<d2 c2 f2 eb2>")], [4, note("<c2 f2>")])
      c: arrange([4, note("g3")], [8, note("~")], [4, note("g3")])
    `);
    const { ui, tracks, scenes, calls } = set;
    ui('assign', 'b', 11);
    ui('assign', 'c', 12);
    tracks[1].arr.push({ id: 42, start_time: 4, end_time: 9.25 });
    const before = structuredClone({ tracks, scenes });
    const { id, plan } = preview(set);
    assert.deepEqual({ tracks, scenes }, before);
    assert.deepEqual(calls, []);
    assert.deepEqual(plan, {
      bars: 16, repeats: true, firstScene: 3, startBar: 4,
      tracks: [
        { name: 'Drums', parts: 'a', channel: 1 },
        { name: 'Bass', parts: 'b', channel: 2 },
        { name: 'User track', parts: 'c', channel: 3 },
      ],
      loops: [[1, 2, 1], [2, 4, 0]],
      order: [[4, 7, 0], [8, 15, 1], [16, 19, 0]],
      sessionClips: 5, arrangementClips: 8,
    });

    ui('confirm', id);
    ui('cancel'); // a late dismissal cannot interrupt an accepted write
    finish(set);
    assert.match(set.notice(), /Appended to Session 3-4 and Arrangement bars 4-19/);
    assert.deepEqual(scenes.slice(2).map(s => s.name), ['bars 4-7, 16-19', 'bars 8-15']);
    for (const [i, track] of tracks.entries()) {
      const lengths = track.slots.slice(2).map(slot => (slot.clip?.length ?? 0) / 4);
      assert.deepEqual(lengths, plan.loops.map(row => row[i]));
      const expected = plan.order.filter(([, , scene]) => plan.loops[scene][i]);
      assert.deepEqual(track.arr.slice(before.tracks[i].arr.length).map(c => [c.start_time, c.end_time]),
        expected.map(([start, end]) => [(start - 1) * 4, end * 4]));
    }
    ui('confirm', id);
    finish(set);
    assert.match(set.notice(), /Expired preview/);
    assert.equal(calls.filter(m => m === 'create_clip').length, plan.sessionClips);
    assert.equal(calls.filter(m => m === 'create_midi_clip').length, plan.arrangementClips);
  });

  test('preview: cancel while loading or ready, switch targets and reject superseded tokens', async () => {
    const set = await liveSet('note("c4")');
    const { ui, state, calls, tracks, scenes } = set;
    ui('preview', 'both');
    assert.equal(state().preview.status, 'loading');
    ui('cancel');
    set.tick(120, 0, 0);
    assert.equal(state().preview, undefined);
    const cancelled = preview(set);
    ui('cancel');
    ui('confirm', cancelled.id);
    finish(set);
    assert.equal(state().preview, undefined);

    const old = preview(set, 'arrangement');
    const session = preview(set, 'session');
    assert.equal(session.plan.arrangementClips, 0);
    ui('confirm', old.id);
    finish(set);
    assert.deepEqual(calls, []);
    ui('confirm', session.id);
    finish(set);
    assert.equal(scenes.length, 3);
    assert.equal(tracks[0].arr.length, 0);
    const arrangement = preview(set, 'arrangement');
    assert.equal(arrangement.plan.sessionClips, 0);
    ui('confirm', arrangement.id);
    finish(set);
    assert.equal(scenes.length, 3);
    assert.equal(tracks[0].arr.length, 1);
  });

  test('preview: changing code, assignments or mutes invalidates the take', async () => {
    const set = await liveSet('a: note("c4")\nb: note("g2")');
    for (const change of [
      () => set.ui('assign', 'b', 11),
      () => set.ui('mute', 'b'),
      () => set.apply('a: note("d4")'),
    ]) {
      const { id } = preview(set);
      await change();
      assert.equal(set.state().preview.status, 'error');
      set.ui('confirm', id);
      finish(set);
      assert.deepEqual(set.calls, []);
    }
  });

  test('preview: a changed destination fails before either view is written', async () => {
    const set = await liveSet('note("c4")');
    const track = set.tracks[0];
    track.arr.push({ id: 42, start_time: 0, end_time: 2 });
    for (const change of [
      () => { track.name = 'Other'; },
      () => { track.arr[0].end_time = 3; }, // same rounded append bar
      () => { set.scenes.push({ id: 3, name: 'New' }); },
      () => { track.is_frozen = 1; },
    ]) {
      const { id } = preview(set);
      change();
      set.ui('confirm', id);
      finish(set);
      assert.match(set.notice(), /Render failed/);
      assert.deepEqual(set.calls, []);
    }
    set.ui('preview', 'both');
    finish(set);
    assert.match(set.state().preview.message, /Unfreeze/);
    assert.deepEqual(set.calls, []);
  });

  test('preview: automation can keep moving while the approved MIDI stays frozen', async () => {
    const set = await liveSet('a: note(slider(60, 60, 72, 1))');
    preview(set, 'session');
    set.handlers.s4ldial(1, 1);
    await delay(100);
    assert.equal(set.state().sliders[0].value, 72);
    set.ui('preview', 'arrangement');
    const { id } = preview(set, 'both'); // even a quick second switch preserves the frozen MIDI
    set.ui('confirm', id);
    finish(set);
    assert.equal(set.tracks[0].arr[0].notes[0].pitch, 60);
    assert.equal(set.tracks[0].slots[2].clip.notes[0].pitch, 60);
    preview(set, 'session');
    set.handlers.s4ldial(1, 0.5);
    await delay(100);
    const refreshed = preview(set, 'session'); // Refresh
    set.ui('confirm', refreshed.id);
    finish(set);
    assert.equal(set.tracks[0].slots[3].clip.notes[0].pitch, 66);
  });
}
