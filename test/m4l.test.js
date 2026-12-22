// Max for Live device: file format, OSC helpers and the build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceDir } from './fixtures/build.mjs';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { previewTests } from './fixtures/preview.mjs';
import { reopenTests } from './fixtures/reopen.mjs';
import { assertSliderPatch } from './fixtures/sliders.mjs';
import { liveSet, port } from './fixtures/live.mjs';
import { Patcher, writeAmxd } from '../m4l/scripts/amxd.mjs';
import { CodeAssembler, codeParts } from '../m4l/node/chunks.mjs';

/** Split an .amxd into its header fields and patcher JSON. */
function readAmxd(path) {
  const b = readFileSync(path);
  const len = b.readUInt32LE(28);
  return {
    magic: b.toString('ascii', 0, 4),
    type: b.toString('ascii', 8, 12),
    meta: b.toString('ascii', 12, 16),
    chunk: b.toString('ascii', 24, 28),
    len,
    total: b.length,
    json: JSON.parse(b.toString('utf8', 32, 32 + len).replace(/\0$/, '')),
  };
}

test('amxd: header layout matches Live\'s own MIDI effect template', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amxd-'));
  const p = new Patcher({ title: 'T', devicewidth: 100 });
  const a = p.obj('midiin');
  const b = p.obj('midiout', { outlets: 0 });
  p.connect(a, 0, b);
  writeAmxd(join(dir, 'T.amxd'), p);
  const f = readAmxd(join(dir, 'T.amxd'));
  assert.equal(f.magic, 'ampf');
  assert.equal(f.type, 'mmmm');
  assert.equal(f.meta, 'meta');
  assert.equal(f.chunk, 'ptch');
  assert.equal(f.total, 32 + f.len);
  assert.equal(f.json.patcher.project.amxdtype, 1835887981); // 'mmmm'
  assert.deepEqual(f.json.patcher.lines[0].patchline, { source: [a, 0], destination: [b, 0] });
});

const template = '/Applications/Ableton Live 12 Suite.app/Contents/App-Resources/Misc/Max Devices/Max MIDI Effect.amxd';
test('amxd: the reader understands Live\'s template too', { skip: !existsSync(template) && 'Live not installed' }, () => {
  const f = readAmxd(template);
  assert.equal(f.magic, 'ampf');
  assert.equal(f.type, 'mmmm');
  assert.equal(f.total, 32 + f.len);
  assert.ok(f.json.patcher.boxes.length > 0);
});

test('chunks: long payloads split into parts for the Max hop and join back, in any order', () => {
  const code = encodeURIComponent('drums: s("bd sd")\n// ' + 'x'.repeat(9000) + '\nbass: note("007 1e5")');
  const parts = codeParts(code, 'k1', 4000);
  assert.equal(parts.length, 3);
  for (const p of parts) {
    // Each part stays a short symbol in Max (starts with a letter, so it's never read as a number).
    assert.ok(p[3].length <= 4001);
    assert.match(p[3], /^[a-z]/i);
  }
  const a = new CodeAssembler();
  assert.equal(a.add(...parts[2]), null);
  assert.equal(a.add(...parts[0]), null);
  assert.equal(a.add(...parts[0]), null); // a duplicate doesn't count twice
  assert.equal(a.add(...parts[1]), code);
  // Short code is still one part.
  assert.equal(codeParts('note(%2260%22)', 'k2').length, 1);
});

test('chunks: a new send replaces an unfinished one', () => {
  const a = new CodeAssembler();
  const old = codeParts('a'.repeat(10), 'old', 4);
  const next = codeParts('b'.repeat(6), 'new', 4);
  assert.equal(a.add(...old[0]), null);
  assert.equal(a.add(...next[0]), null);
  assert.equal(a.add(...old[1]), null); // each switch of id starts over, so parts never mix
  assert.equal(a.add(...next[1]), null);
  assert.equal(a.add(...next[0]), 'b'.repeat(6));
});

test('build: produces the device, the engine, the UI and the port script', () => {
  const out = deviceDir;
  for (const f of ['Strudel4Live.amxd', 'strudel-device.js', 'ui.html', 'strudel-port.mjs', 'clipboard.mjs',
    'node_modules/@julusian/midi/LICENSE', 'node_modules/tslib/CopyrightNotice.txt',
    'node_modules/@julusian/midi/package.json', 'node_modules/pkg-prebuilds/package.json']) {
    assert.ok(existsSync(join(out, f)), `missing ${f}`);
  }
  const main = readAmxd(join(out, 'Strudel4Live.amxd')).json.patcher;
  assertSliderPatch(main);
  const texts = main.boxes.map((b) => b.box.text).filter(Boolean);
  for (const t of ['v8 strudel-device.js', 'live.thisdevice', 'transport', 'midiout', 'pattr strudelstate']) {
    assert.ok(texts.includes(t), `main device lacks ${t}`);
  }
  assert.ok(texts.some((t) => t.startsWith('node.script strudel-port.mjs')));
  // The state pattr must really be in Parameter Mode, or Live won't save it with the set.
  const pattr = main.boxes.find((b) => b.box.text === 'pattr strudelstate').box;
  assert.equal(pattr.saved_object_attributes?.parameter_enable, 1);
  assert.equal(pattr.saved_attribute_attributes.valueof.parameter_type, 3); // blob
  // Normal builds don't auto-reload the scripts (that resets device state); --dev does.
  assert.match(readFileSync(join(out, 'strudel-device.js'), 'utf8'), /^autowatch = 0;/);
  const html = readFileSync(join(out, 'ui.html'), 'utf8');
  assert.ok(!html.includes('/*__BUNDLE__*/'), 'UI bundle was not inlined');
  assert.match(html, /editor-example/);
  assert.match(html, /editor-file/);
  assert.match(html, /editor-copy/);
  assert.match(html, /editor-paste/);
  assert.match(html, /const bassLevel = slider/);
});

test('engine bundle: loads and plays a pattern outside Max (with stubbed Max globals)', async () => {
  const src = readFileSync(join(deviceDir, 'strudel-device.js'), 'utf8');
  const sent = [];
  const g = globalThis;
  const saved = { outlet: g.outlet, post: g.post, Task: g.Task };
  g.outlet = (n, ...a) => sent.push([n, ...a]);
  g.post = () => {};
  g.Task = class { constructor(fn) { this.fn = fn; } schedule() { setTimeout(this.fn, 0); } cancel() {} repeat() {} };
  try {
    // The bundle is a classic script (global functions); run it in this context.
    new Function(`${src}\nglobalThis.__test = { anything };`)();
    const call = (name, ...args) => { g.messagename = name; g.__test.anything.apply({}, args); };
    call('ui', 'code', encodeURIComponent('a: note("c4 e4")\nb: note("g2")'));
    await new Promise((r) => setTimeout(r, 200));
    call('tick', 120, 0, 1); // tempo 120, tick 0, playing
    const notes = sent.filter((m) => m[0] === 0 && m[1] === 'ev' && m[3] > 0).map((m) => [m[2], m[4], m[5]]);
    // c4 on ch 1 at tick 0 (e4 is at tick 960, past the 200 ms lookahead), g2 on ch 2 at tick 0.
    assert.deepEqual(notes.sort(), [[43, 2, 0], [60, 1, 0]].sort());

    // Port-only parts skip this track but still reach the port; muted parts reach neither.
    call('tick', 120, 0, 0); // stop
    call('ui', 'assign', 'b', -1);
    call('ui', 'mute', 'a');
    sent.length = 0;
    call('tick', 120, 1920, 1); // play from bar 2
    const onsets = (outletN) => sent.filter((m) => m[0] === outletN && m[1] === 'ev' && m[3] > 0).map((m) => m[4]);
    assert.deepEqual(onsets(0), [], 'nothing local: a is muted, b is port-only');
    assert.deepEqual(onsets(1), [2], 'b (ch 2) still goes out of the port');
  } finally {
    Object.assign(g, saved);
    delete g.__test;
    delete g.__strudel;
  }
});

test('engine bundle: remote commands require session opt-in and are allowlisted', async () => {
  const src = readFileSync(join(deviceDir, 'strudel-device.js'), 'utf8');
  const sent = [];
  const g = globalThis;
  const saved = { outlet: g.outlet, post: g.post, Task: g.Task };
  g.outlet = (n, ...a) => sent.push([n, ...a]);
  g.post = () => {};
  g.Task = class { constructor(fn) { this.fn = fn; } schedule() { setTimeout(this.fn, 0); } cancel() {} repeat() {} };
  let n = 0;
  try {
    new Function(`${src}\nglobalThis.__test = { anything };`)();
    const call = (name, ...args) => { g.messagename = name; g.__test.anything.apply({}, args); };
    // What node.script does with a request: chunk it into `ctlpart` messages via `prepend portstatus`.
    const remote = async (command, ...args) => {
      const id = `t${++n}`;
      for (const part of codeParts(encodeURIComponent(JSON.stringify({ command, args })), id, 50)) {
        call('portstatus', 'ctlpart', ...part);
      }
      await new Promise((r) => setTimeout(r, 300));
      const a = new CodeAssembler();
      let all = null;
      for (const m of sent) {
        if (m[0] === 4 && m[1] === 'node' && m[2] === 'ctlreply' && m[3] === id) all = a.add(...m.slice(3)) ?? all;
      }
      assert.ok(all !== null, `no answer to ${command}`);
      return JSON.parse(decodeURIComponent(all));
    };

    assert.match((await remote('status')).error, /Remote control is off/);
    call('strudel', encodeURIComponent(JSON.stringify({ v: 2, remote: true })));
    assert.match((await remote('code', 'note("c2")')).error, /Remote control is off/, 'old sets cannot enable Remote');
    call('ui', 'remote', 1);
    assert.equal((await remote('status')).result.renderMode, 'append');
    call('ui', 'remote', 0); // only the device's own UI can switch it
    assert.match((await remote('status')).error, /Remote control is off/);
    call('ui', 'remote', 1);
    assert.match((await remote('ui', 'remote', 0)).error, /Unknown command "ui"/);
    assert.match((await remote('strudel', '')).error, /Unknown command "strudel"/);

    assert.match((await remote('constructor')).error, /Unknown command/);
    assert.match((await remote('s4lclip', 'paste')).error, /Unknown command/);
    const code = 'a: note("c4 e4")\nb: arrange([2, note("g2")], [1, note("a2")])';
    const r = await remote('code', code);
    assert.deepEqual(r.result.parts, [{ name: 'a', channel: 1 }, { name: 'b', channel: 2 }]);
    assert.equal(r.result.bars, 3, 'song length from arrange()');
    assert.match((await remote('code', 'note(')).error, /couldn't evaluate/);
    assert.match((await remote('assign', 'nope', 'port')).error, /No part called "nope" \(parts: a, b\)/);
    assert.deepEqual((await remote('mute', 'a', 1)).result, { part: 'a', muted: true });
    assert.equal((await remote('status')).result.muted[0], 'a');

    // While playing, new code waits for the bar line, but its parts can be assigned at once.
    call('tick', 120, 0, 1);
    await remote('code', 'c: note("c3")');
    assert.equal((await remote('status')).result.pending, true);
    assert.deepEqual((await remote('assign', 'c', 'port')).result, { part: 'c', channel: 1, target: 'port only' });
  } finally {
    Object.assign(g, saved);
    delete g.__test;
    delete g.__strudel;
  }
});

const song = 'drums: arrange([2, s("bd*4")], [2, s("hh*8")], [2, s("bd*4")])\nbass: note("<d2 a2>")';

test('Render preserves lookalike names anywhere, aligns tracks, and appends again after manual edits', async () => {
  const { ui, tracks, scenes, calls, render } = await liveSet(song);
  const [drums, bass, other] = tracks;
  ui('assign', 'bass', bass.id);
  other.slots[0].clip = { id: 50, name: 'Idea 2', notes: [60] };
  other.arr.push({ id: 51, name: 'Far away', start_time: 900, end_time: 999 });
  drums.arr.push({ id: 52, name: 'Verse 1', start_time: 400, end_time: 404 });
  bass.arr.push({ id: 53, name: 'bass 1-8', start_time: 404, end_time: 405.5 });
  const original = structuredClone({ tracks, scenes });
  assert.match(render(), /Session 3-4 and Arrangement bars 103-108/);
  assert.deepEqual(scenes.slice(0, 2), original.scenes);
  for (const [i, t] of tracks.entries()) {
    assert.deepEqual(t.slots.slice(0, 2), original.tracks[i].slots);
    assert.deepEqual(t.arr[0], original.tracks[i].arr[0]);
  }
  assert.equal(other.arr.length, 1);
  assert.equal(scenes[2].name, 'bars 103-104, 107-108');
  assert.equal(drums.slots[2].clip.length, 4);
  assert.equal(bass.slots[2].clip.length, 8);
  for (const t of [drums, bass]) assert.deepEqual(t.arr.slice(1).map(c => c.start_time), [408, 416, 424]);
  drums.slots[2].clip.notes[0].pitch = 72;
  bass.arr[1].notes[0].velocity = 19;
  const edited = structuredClone(tracks);
  assert.match(render('both'), /Session 5-6 and Arrangement bars 109-114/);
  for (const [i, t] of tracks.entries()) {
    assert.deepEqual(t.slots.slice(0, 4), edited[i].slots);
    assert.deepEqual(t.arr.slice(0, edited[i].arr.length), edited[i].arr);
  }
  assert.ok(!calls.some(c => c.startsWith('delete')));
});

test('Session and Arrangement can be appended independently on an empty track', async () => {
  const { render, tracks, scenes, ui } = await liveSet(song);
  ui('mute', 'bass');
  assert.match(render('session'), /Session 3-4/);
  assert.equal(tracks[0].arr.length, 0);
  assert.equal(tracks[0].slots[2].clip.notes.length, 4);
  assert.match(render('arrangement'), /Arrangement bars 1-6/);
  assert.equal(scenes.length, 4);
  assert.equal(tracks[0].arr.length, 3);
  assert.equal(tracks[0].arr[0].notes.length, 8);
  assert.match(render('replace'), /Choose session/);
});

test('preflight refuses missing, frozen and unreadable targets, silent songs and failed edits', async () => {
  const { render, tracks, calls, ui, apply } = await liveSet(song);
  ui('assign', 'bass', 11);
  tracks[1].is_frozen = 1;
  assert.match(render(), /Unfreeze/);
  tracks[1].is_frozen = 0;
  tracks[1].arr.push({ id: 41, start_time: 5, end_time: undefined });
  assert.match(render(), /verify Arrangement clip end/);
  tracks.splice(1, 1);
  assert.match(render(), /Reassign/);
  await apply('silence');
  assert.match(render(), /No MIDI notes/);
  await apply('note(');
  assert.match(render(), /valid code/);
  assert.deepEqual(calls, []);
});

test('a Session slot filled during render is left alone', async () => {
  const { render, hooks, tracks, calls } = await liveSet(song);
  hooks.scene = () => { tracks[0].slots.at(-1).clip = { id: 80, name: 'User take' }; };
  assert.match(render(), /occupied/);
  assert.deepEqual(tracks[0].slots.at(-1).clip, { id: 80, name: 'User take' });
  assert.deepEqual(calls, ['create_scene']);
});

test('stop on track reorder, late Arrangement collisions or silent refusal to create a clip', async () => {
  const set = await liveSet(song);
  set.hooks.scene = () => set.tracks.reverse();
  assert.match(set.render(), /moved or disappeared/);
  assert.deepEqual(set.calls, ['create_scene']);
  const late = await liveSet(song);
  late.hooks.notes = () => late.tracks[0].arr.push({ id: 79, name: 'New material', start_time: 8, end_time: 12 });
  assert.match(late.render('arrangement'), /Arrangement changed/);
  assert.deepEqual(late.calls, ['create_midi_clip', 'add_new_notes']);
  assert.equal(late.tracks[0].arr[1].name, 'New material');
  const refused = await liveSet(song);
  refused.hooks.refuse = true;
  assert.match(refused.render('arrangement'), /identify a new clip/);
  assert.deepEqual(refused.calls, ['create_midi_clip']);
});

test('Play clips silences generated notes and uses Auto, then Play code resumes. Release restores the input', async () => {
  const { ui, tracks, tick, messages, state } = await liveSet(song);
  const bass = tracks[1];
  const initial = structuredClone(bass);
  ui('assign', 'bass', 11);
  assert.equal(bass.input_routing_type.display_name, port);
  assert.equal(bass.input_routing_channel.identifier, 2);
  assert.equal(bass.current_monitoring_state, 0);
  const hasOnsets = () => messages.some(m => m[1] === 'ev' && m[3] > 0);
  tick(120, 0, 1);
  assert.ok(hasOnsets());
  messages.length = 0;
  ui('clips', 1);
  assert.equal(state().clips, true);
  assert.equal(bass.current_monitoring_state, 1);
  assert.ok(messages.some(m => m[1] === 'clear'));
  tick(120, 1920, 1);
  assert.ok(!hasOnsets());
  ui('clips', 0);
  tick(120, 1920, 1);
  assert.ok(hasOnsets());
  assert.equal(bass.current_monitoring_state, 0);
  ui('assign', 'bass', 0);
  assert.deepEqual(bass, initial);
});

test('initialization waits for node.script and sends the latest port setting on loadend', async () => {
  const { handlers, ui, messages } = await liveSet(song);
  handlers.nodestatus('loadstart', 'success');
  messages.length = 0;
  ui('port', 0);
  handlers.init();
  await delay(10);
  const controls = () => messages.filter(m => m[1] === 'node').map(m => m[2]);
  assert.deepEqual(controls(), []);
  handlers.nodestatus('loadend', 'success');
  assert.deepEqual(controls(), ['enable', 'info']);
  assert.equal(messages.find(m => m[2] === 'enable')[3], 0);
});

test('reopening waits for a late MIDI port without overwriting edits or reconnecting a released part', async () => {
  const { handlers, hooks, ui, tracks, state } = await liveSet(song);
  hooks.portMissing = true;
  handlers.strudel(encodeURIComponent(JSON.stringify({
    code: song, targets: { bass: 12 }, targetNames: { bass: 'Bass' },
  })));
  handlers.init();
  await delay(20);
  assert.equal(state().targets.bass, 11);
  assert.equal(tracks[1].input_routing_type.display_name, 'All Ins');
  hooks.portMissing = false;
  await delay(230);
  assert.equal(tracks[1].input_routing_type.display_name, port);
  ui('port', 0);
  hooks.portMissing = true;
  ui('port', 1);
  handlers.portstatus('port', 'open', port);
  tracks[1].current_monitoring_state = 2;
  hooks.portMissing = false;
  await delay(230);
  assert.equal(tracks[1].current_monitoring_state, 2);
  assert.equal(tracks[1].input_routing_type.display_name, 'All Ins');
  hooks.portMissing = true;
  ui('clips', 1);
  ui('assign', 'bass', 0);
  hooks.portMissing = false;
  await delay(230);
  assert.equal(tracks[1].input_routing_type.display_name, 'All Ins');
});

test('releasing a missing input after a reload never enables All Ins with Monitor In', async () => {
  const { tracks, hooks, ui, notice } = await liveSet(song);
  const bass = tracks[1];
  bass.input_routing_type = { display_name: '', identifier: 0 };
  bass.input_routing_channel = { display_name: '', identifier: 1 };
  bass.current_monitoring_state = 0;
  ui('assign', 'bass', 11);
  ui('assign', 'bass', 0);
  assert.equal(bass.input_routing_type.display_name, 'No Input');
  assert.equal(bass.current_monitoring_state, 1);
  hooks.noInputMissing = true;
  bass.input_routing_type = { display_name: '', identifier: 0 };
  ui('assign', 'bass', 11);
  ui('port', 0);
  assert.equal(bass.current_monitoring_state, 2);
  assert.match(notice(), /Monitoring is off/);
});

test('manual routing changes are preserved, and port-off assignments can still render', async () => {
  const { ui, tracks, render } = await liveSet(song);
  ui('assign', 'bass', 11);
  tracks[1].current_monitoring_state = 2;
  ui('clips', 1);
  ui('port', 0);
  assert.equal(tracks[1].current_monitoring_state, 2);
  ui('assign', 'bass', 12);
  assert.equal(tracks[2].input_routing_type.display_name, 'All Ins');
  assert.match(render('arrangement'), /Arrangement bars 1-6/);
  assert.equal(tracks[2].arr.length, 3);
  assert.equal(tracks[1].arr.length, 0);
});

test('inconsistent Arrangement metadata never counts as an empty track', async () => {
  const { tracks, hooks, render, calls } = await liveSet(song);
  tracks[0].arr.push({ id: 50, name: 'My take', start_time: 0, end_time: 8 });
  hooks.reportCount = 0;
  assert.match(render(), /Arrangement changed/);
  assert.deepEqual(calls, []);
  tracks[0].arr.length = 0;
  hooks.reportCount = 1;
  assert.match(render(), /Unreadable Arrangement clip list/);
  assert.deepEqual(calls, []);
});

test('restoring assignments resolves a unique name, never a stale ID, and refuses ambiguity', async () => {
  const { tracks, handlers, state, render } = await liveSet(song);
  const load = (v, targetNames) => handlers.strudel(encodeURIComponent(JSON.stringify({
    v, code: song, remote: true, targets: { bass: 12 }, targetNames, clips: true,
  })));
  load(2);
  assert.equal(state().clips, false, 'wait for live.thisdevice before resolving saved tracks');
  handlers.init();
  await delay(10);
  assert.match(render(), /Reassign/);
  load(3, { bass: 'Bass' });
  assert.equal(state().targets.bass, 11);
  assert.equal(state().remote, false);
  assert.equal(state().clips, true);
  assert.match(render('arrangement'), /Arrangement bars 1-6/);
  assert.equal(tracks[2].arr.length, 0);
  tracks[2].name = 'Bass';
  load(2);
  load(3, { bass: 'Bass' });
  assert.match(render(), /Reassign/);
});

test('Afterimage renders two short-loop scenes and nine independent Arrangement clips on three tracks', async () => {
  const code = readFileSync('examples/afterimage.strudel', 'utf8');
  const { ui, tracks, render, scenes } = await liveSet(code);
  ui('assign', 'bass', 11);
  ui('assign', 'keys', 12);
  assert.match(render('both'), /Session 3-4 and Arrangement bars 1-16/);
  assert.deepEqual(scenes.slice(2).map(s => s.name), ['bars 1-4, 13-16', 'bars 5-12']);
  assert.deepEqual(tracks.map(t => t.slots.slice(2).map(s => s.clip.length / 4)), [[1, 2], [2, 4], [4, 4]]);
  assert.deepEqual(tracks.map(t => t.arr.map(c => c.start_time)), Array(3).fill([0, 16, 48]));
  assert.equal(tracks.flatMap(t => t.arr).flatMap(c => c.notes).length, 396);
});

previewTests();
reopenTests();

test('a fresh device starts with a playable two-dial example and no history', async () => {
  const { state, saved, render, tracks } = await liveSet();
  assert.deepEqual(state().parts.map(p => p.name), ['melody', 'chords']);
  assert.deepEqual(state().sliders.map(s => [s.name, s.value]), [['melodyLevel', .8], ['chordLevel', .45]]);
  assert.deepEqual(saved().history, []);
  assert.equal(saved().code, state().appliedCode);
  assert.match(render('session'), /Appended/);
  assert.ok(tracks[0].slots[2].clip.notes.length > 0);
});

test('Apply catches lazy errors and matches overlapping diagnostics to their source', async () => {
  const good = 'note("c4")', bad = 'note(60).fmap(() => unknownNameTest())';
  const { ui, messages, state } = await liveSet(good);
  messages.length = 0;
  ui('code', encodeURIComponent(bad));
  ui('code', encodeURIComponent('note(70)'));
  await setImmediate();
  const [failed, accepted] = messages.filter(m => m[1] === 'state').map(m => JSON.parse(decodeURIComponent(m[2])));
  assert.match(failed.error, /unknownNameTest/);
  assert.equal(failed.code, bad);
  assert.equal(failed.appliedCode, good);
  assert.deepEqual(accepted.history, [good]);
  assert.equal(state().error, '');
});

test('moves during Apply follow only unchanged bindings. Delayed sliders give an actionable notice', async () => {
  const { ui, handlers, state, notice, apply, messages } = await liveSet('note(slider(60, 60, 72, 1))');
  ui('code', encodeURIComponent('note("c4*48").velocity(slider(.25))'));
  handlers.s4ldial(1, 1);
  await delay(100);
  assert.deepEqual(state().sliders.map(s => s.value), [.25]);
  const roll = new CodeAssembler();
  const chunks = messages.filter(m => m[1] === 'rollpart');
  assert.ok(chunks.length > 1);
  const payload = chunks.map(m => roll.add(...m.slice(2))).at(-1);
  assert.equal(JSON.parse(decodeURIComponent(payload)).notes.length, 192);
  ui('code', encodeURIComponent('note("d4").velocity(slider(.25))'));
  handlers.s4ldial(1, .9);
  await delay(100);
  assert.equal(state().sliders[0].value, .9);
  await apply('note(60).fmap(x => ({...x, velocity:slider(.5)}))');
  assert.match(notice(), /S1.+top-level const/);
});

test('long editor and history messages round-trip. Only distinct successful programs survive', async () => {
  const first = 'note("a4")', second = 'note("b4")';
  const { handlers, apply, ui, messages, state, saved } = await liveSet(first);
  handlers.init();
  await delay(10);
  const long = '//' + '音 🎶'.repeat(300) + '\nnote("c4")';
  const parts = codeParts(encodeURIComponent(long));
  for (const part of parts.reverse()) ui('codepart', ...part);
  await setImmediate();
  assert.equal(state().code, long);
  assert.ok(messages.some(m => m[1] === 'statepart'));
  await apply(second);
  await apply(second);
  await apply('note(');
  assert.ok(state().error);
  assert.equal(state().appliedCode, second);
  assert.deepEqual(state().history, [long, first]);
  assert.equal(saved().code, second);
  assert.deepEqual(saved().history, [long, first]);
  await apply(first);
  assert.deepEqual(state().history, [second, long]);
  const programs = Array.from({ length: 15 }, (_, i) => 'note(' + (60 + i) + ')');
  for (const program of programs) await apply(program);
  assert.deepEqual(state().history, programs.slice(-13, -1).reverse());
  const huge = '//' + 'x'.repeat(33000) + '\nnote("d4")';
  await apply(huge);
  assert.equal(saved().code, huge);
  await apply(first);
  assert.equal(state().history.length, 12);
  assert.equal(state().history[0], programs.at(-1), 'skip oversized entries whole');
});

test('dial messages bypass the global Strudel slider function and reach Max dispatch', async () => {
  const { dispatch, state } = await liveSet('note(60).velocity(slider(.25))');
  const patch = readAmxd(join(deviceDir, 'Strudel4Live.amxd')).json.patcher;
  const prepend = patch.boxes.find(({ box }) => /^prepend \w+ 1$/.test(box.text))?.box.text;
  const [, selector] = prepend.split(' ');
  dispatch(selector, 1, .75);
  await delay(100);
  assert.equal(state().sliders[0].value, .75);
});

test('native changes coalesce without feedback, update live notes, and restore with the working code', async () => {
  const program = 'const level = slider(.25)\nconst rate = slider(1,1,4,1)\na: note("c4").velocity(level).fast(rate)';
  const { handlers, tick, apply, state, saved, messages } = await liveSet('note("a2")');
  handlers.init();
  await delay(10);
  await apply(program);
  assert.deepEqual(messages.filter(m => m[0] === 3), [
    [3, 's1', 'active', 1], [3, 's1', 'set', .25], [3, 's2', 'active', 1], [3, 's2', 'set', 0],
  ]);
  messages.length = 0;
  handlers.s4ldial(8, 1); // unused
  for (let n = 0; n <= 100; n++) handlers.s4ldial(1, n / 100);
  handlers.s4ldial(2, .95);
  await delay(100);
  assert.equal(messages.filter(m => m[1] === 'sliders').length, 1);
  assert.deepEqual(state().sliders.map(s => s.value), [1, 4]);
  assert.deepEqual(state().history, ['note("a2")']);
  assert.ok(!messages.some(m => m[0] === 3));
  tick(120, 0, 1);
  tick(120, 480, 1);
  assert.deepEqual(messages.filter(m => m[0] === 0 && m[3] > 0).map(m => [m[2], m[3], m[5]]),
    [[60, 127, 0], [60, 127, 480]]);
  await delay(210);
  const snapshot = saved();
  assert.equal(snapshot.sliders[1].normalized, .95);
  const other = await liveSet('note(43)');
  other.handlers.strudel(encodeURIComponent(JSON.stringify(snapshot)));
  other.handlers.init();
  await delay(10);
  assert.deepEqual(other.state().sliders, state().sliders);
  assert.deepEqual(other.state().history, ['note("a2")']);
  assert.equal(other.state().appliedCode, program);
  assert.ok(other.messages.some(m => m[0] === 3 && m[1] === 's2' && m[2] === 'set' && m[3] === .95));
});

test('automation respects a queued bar change and a failed draft leaves working bindings intact', async () => {
  const { handlers, tick, apply, state, messages } = await liveSet('note("c4*4")');
  tick(120, 0, 1);
  const code = 'lead: note(slider(62, 60, 72, 1))';
  await apply(code);
  handlers.s4ldial(1, 1);
  await delay(100);
  assert.equal(state().pending, true);
  for (const pos of [480, 960, 1440, 1920]) tick(120, pos, 1);
  assert.deepEqual(messages.filter(m => m[0] === 0 && m[3] > 0).map(m => m[2]), [60, 60, 60, 60, 72]);
  await apply('note(');
  handlers.s4ldial(1, .5);
  await delay(100);
  assert.equal(state().sliders[0].value, 66);
  assert.equal(state().appliedCode, code);
  assert.ok(state().error);
  handlers.s4ldial(1, 0);
  await apply('lead: note("a4")');
  await delay(100);
  assert.deepEqual(state().sliders, []);
  assert.ok(messages.some(m => m[0] === 3 && m[1] === 's1' && m[2] === 'active' && m[3] === 0));
});

test('build: visible source fingerprint, matching versions and third-party notices', async () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  const read = name => readFileSync(join(deviceDir, name), 'utf8');
  const build = (await liveSet('note(60)')).state().build;
  assert.ok(build.startsWith('v' + pkg.version + '-'));
  assert.match(build, /-[0-9a-f]{8}$/);
  assert.ok(read('BUILD.txt').includes(build));
  assert.ok(read('ui.html').includes('id="build">' + build));
  const boxes = readAmxd(join(deviceDir, 'Strudel4Live.amxd')).json.patcher.boxes.map(({ box }) => box);
  assert.ok(boxes.find(b => b.maxclass === 'live.comment').text.includes(pkg.version));
  assert.ok(boxes.find(b => b.text === 'p editor').patcher.title.includes(build));
  assert.equal(read('LICENSE'), readFileSync('LICENSE', 'utf8'));
  const notices = read('NOTICES.txt');
  assert.doesNotMatch(notices, /\[object Object\]| · undefined/);
  for (const name of ['@strudel/core', '@strudel/mini', '@strudel/tonal', '@strudel/transpiler', '@codemirror/view',
    '@julusian/midi', 'pkg-prebuilds', 'tslib', 'Gary P. Scavone', 'Felix Roos']) assert.ok(notices.includes(name), name);
  assert.match(notices, /@tonaljs\/chord 6\.8\.1 · MIT/);
});

test('build: clipboard traffic is isolated from the engine, strip and Remote', () => {
  const { boxes, lines } = readAmxd(join(deviceDir, 'Strudel4Live.amxd')).json.patcher;
  const destinations = (name, outlet) => {
    const src = boxes.find(({ box }) => box.text?.startsWith(name)).box;
    return lines.filter(({ patchline: p }) => p.source[0] === src.id && p.source[1] === outlet)
      .map(({ patchline: p }) => boxes.find(({ box }) => box.id === p.destination[0]).box.text);
  };
  assert.deepEqual(destinations('p editor', 0), ['route s4lclip']);
  assert.deepEqual(destinations('route s4lclip', 0), ['prepend s4lclip']);
  assert.deepEqual(destinations('route s4lclip', 1), ['route ui']);
  assert.deepEqual(destinations('prepend s4lclip', 0), ['node.script strudel-port.mjs @autostart 1 @watch 0']);
  assert.deepEqual(destinations('node.script', 0), ['route s4lclipreply']);
  assert.deepEqual(destinations('route s4lclipreply', 0), ['prepend s4lclipreply']);
  assert.deepEqual(destinations('route s4lclipreply', 1), ['prepend portstatus']);
  assert.deepEqual(destinations('prepend s4lclipreply', 0), ['p editor']);
});
