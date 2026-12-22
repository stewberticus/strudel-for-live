// Model the Node process restart and late Live input enumeration independently.
// Calls use the production Max bundle. There are no real instruments here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { coldSet, liveSet } from './live.mjs';

const before = 'Strudel4Live 14023', after = 'Strudel4Live 14554';
const code = 'const level = slider(.5)\nlead: note(60)\nbass: note(38).velocity(level)';
const input = (display_name, identifier) => ({ display_name, identifier });
const disconnected = {
  input_routing_type: input('', 0), input_routing_channel: input('', 1), current_monitoring_state: 0,
};

// 867c1256 Gate QA, Live 12.4.16. Recreate the v5 routing fields (including
// the dormant starter assignment) without reading a user's Set. Node opened
// 19784 while Live still listed 19590. Its next MIDI list came 1268 ms later.
const oldPort = 'Strudel4Live 19590', newPort = 'Strudel4Live 19784';
const hint = { port: oldPort, channel: 'Ch. 2', monitor: 0 };
const gate = {
  v: 5, code: 'bass: note(38)\nkeys: note(60)', port: true, clips: false,
  targets: { chords: 3, keys: 3 }, targetNames: { chords: '2-Wavetable', keys: '2-Wavetable' },
  inputs: { chords: hint, keys: hint },
};

async function gateReopen(saved = gate, initial = {}) {
  let now = 0;
  const tasks = [], writes = [];
  const set = coldSet(newPort, (fn, ms) => tasks.push({ fn, at: now + ms }));
  const advance = async until => {
    while (tasks.sort((a, b) => a.at - b.at)[0]?.at <= until) {
      const { fn, at } = tasks.shift();
      now = at;
      fn();
      await setImmediate(); // let async compilation finish between Max tasks
    }
    now = until;
  };
  const { tracks, hooks, dispatch, pattr } = set;
  const track = tracks[1];
  Object.assign(track, {
    name: '2-Wavetable', input_routing_type: input(oldPort, 7),
    input_routing_channel: input('Ch. 2', 10), current_monitoring_state: 0, ...initial,
  });
  hooks.portMissing = true;
  hooks.extraInputs = [input(oldPort, 7)];
  hooks.portId = 7; // enumeration can reuse a numeric ID
  hooks.write = (t, key, value) => writes.push([t.id, key, structuredClone(value)]);
  pattr.setvalueof('strudel', encodeURIComponent(JSON.stringify(saved)));
  dispatch('nodestatus', 'loadstart', 'success');
  dispatch('init');
  dispatch('portstatus', 'port', 'open', newPort);
  dispatch('nodestatus', 'loadend', 'success');
  await advance(1268);
  hooks.portMissing = false;
  return { ...set, advance, track, writes, tasks };
}

async function saveAssignment() {
  const first = await liveSet(code, before);
  first.tracks[1].name = 'Wavetable';
  first.handlers.init();
  await delay(10);
  first.ui('assign', 'bass', 11);
  return first.saved();
}

async function reopen(saved, initial, lateNode = false) {
  const set = await liveSet('note(43)', lateNode ? null : after);
  const track = set.tracks[2]; // different ID, same unique name
  Object.assign(track, { name: 'Wavetable', ...initial });
  const tasks = [], writes = [];
  set.hooks.write = (t, key, value) => writes.push([t.id, key, value]);
  set.hooks.schedule = fn => tasks.push(fn);
  set.hooks.port = after;
  set.hooks.portMissing = true;
  set.handlers.strudel(encodeURIComponent(JSON.stringify(saved)));
  set.handlers.init();
  await delay(10);
  if (lateNode) set.handlers.portstatus('port', 'open', after);
  const settle = () => {
    set.hooks.portMissing = false;
    for (let i = 0; tasks.length && i < 20; i++) tasks.shift()();
    assert.equal(tasks.length, 0, 'retries are bounded');
  };
  return { ...set, tasks, track, writes, settle };
}

export function reopenTests() {
  test('867c1256 reopen: wait for the saved input to leave Live’s list, then route keys once', async () => {
    for (const blank of [false, true]) {
      const { track, hooks, advance, state, saved, writes, tasks, tick, messages } = await gateReopen();
      assert.equal(state().targets.keys, track.id);
      assert.deepEqual(writes, []);
      assert.match(state().routeIssues[track.id], /waiting/i);
      assert.deepEqual(saved().inputs.keys, hint);
      if (blank) {
        hooks.extraInputs = [input(oldPort, 18)]; // both listed for one check
        await advance(1600);
        assert.deepEqual(writes, []);
        assert.match(state().routeIssues[track.id], /waiting/i);
      }
      hooks.extraInputs = [];
      if (blank) Object.assign(track, disconnected);
      await advance(3500);
      assert.equal(tasks.length, 0);
      assert.deepEqual(writes, [
        [track.id, 'input_routing_type', input(newPort, 7)],
        [track.id, 'input_routing_channel', input('Ch. 2', 2)],
      ]);
      assert.equal(track.current_monitoring_state, 0);
      assert.deepEqual(state().routeIssues, {});
      assert.deepEqual(saved().inputs.keys, { ...hint, port: newPort });
      tick(120, 0, 1);
      const onsets = messages.filter(m => m[1] === 'ev' && m[3] > 0);
      assert.deepEqual(onsets.filter(m => m[0] === 0).map(m => m[2]), [38]);
      assert.ok(onsets.some(m => m[0] === 1 && m[2] === 60 && m[4] === 2));
    }
  });

  test('867c1256 reopen: both ports listed is ambiguous, even with a blank selection', async () => {
    for (const blank of [false, true]) {
      const { track, hooks, advance, state, writes, tasks, ui } = await gateReopen();
      hooks.extraInputs = [input(oldPort, 18)];
      if (blank) Object.assign(track, disconnected);
      await advance(3500);
      assert.equal(tasks.length, 0);
      assert.deepEqual(writes, []);
      assert.match(state().routeIssues[track.id], /still lists.*19590.*reconnect/i);
      hooks.extraInputs = [];
      ui('clips', 1);
      assert.deepEqual(writes, [], 'timeout must require explicit reconnection');
      ui('assign', 'keys', track.id);
      assert.equal(track.input_routing_type.display_name, newPort);
      assert.equal(track.current_monitoring_state, 1);
      assert.deepEqual(state().routeIssues, {});
    }
  });

  test('867c1256 reopen: manual edits during enumeration win, even if the input later disappears', async () => {
    for (const edit of [
      { input_routing_type: input('Keyboard', 7) },
      { input_routing_type: input('Strudel4Live 777', 7) },
      { input_routing_type: input('All Ins', 0) },
      { input_routing_channel: input('Ch. 3', 11) },
      { current_monitoring_state: 1 },
    ]) {
      const { track, hooks, advance, state, writes, ui, apply } = await gateReopen();
      Object.assign(track, edit);
      await advance(1600);
      assert.match(state().routeIssues[track.id], /input changed/i);
      hooks.extraInputs = [];
      Object.assign(track, disconnected);
      await advance(3500);
      await apply(gate.code);
      ui('clips', 1);
      ui('port', 0);
      assert.deepEqual(writes, [], JSON.stringify(edit));
    }
  });

  test('a manual input detected on retry stays protected through another save and reopen', async () => {
    const first = await gateReopen();
    first.track.input_routing_type = input('Keyboard', 4);
    first.hooks.extraInputs = [];
    await first.advance(3500);
    assert.deepEqual(first.writes, []);
    assert.deepEqual(first.saved().inputs, {}, 'discard ownership as soon as the edit is detected');

    // The keyboard is unplugged at next load. Its blank input is not ours.
    const next = await gateReopen(first.saved(), disconnected);
    next.hooks.extraInputs = [];
    await next.advance(3500);
    next.ui('clips', 1);
    assert.deepEqual(next.writes, []);
    assert.match(next.state().routeIssues[next.track.id], /reconnect/i);
    next.ui('assign', 'keys', next.track.id);
    assert.equal(next.saved().inputs.keys.port, newPort);
  });

  test('turning the port off during startup cannot bypass the check for a manual edit', async () => {
    const { track, hooks, ui, dispatch, advance, writes, state } = await gateReopen();
    track.input_routing_type = input('Keyboard', 4);
    ui('port', 0);
    hooks.extraInputs = [];
    ui('port', 1);
    dispatch('portstatus', 'port', 'open', newPort);
    await advance(5000);
    assert.deepEqual(writes, []);
    assert.match(state().routeIssues[track.id], /reconnect/i);
  });

  test('a manual edit first seen at release survives a port toggle after recovery', async () => {
    const { track, hooks, ui, dispatch, advance, writes, state, saved } = await gateReopen();
    hooks.extraInputs = [];
    await advance(3500);
    assert.equal(track.input_routing_type.display_name, newPort);
    writes.length = 0;
    track.input_routing_channel = input('Ch. 3', 3);
    ui('port', 0);
    const disabled = saved();
    ui('port', 1);
    dispatch('portstatus', 'port', 'open', newPort);
    assert.deepEqual(writes, []);
    assert.match(state().routeIssues[track.id], /reconnect/i);

    const next = await gateReopen(disabled, { input_routing_channel: input('Ch. 3', 3) });
    next.ui('port', 1);
    next.dispatch('portstatus', 'port', 'open', newPort);
    await next.advance(5000);
    assert.deepEqual(next.writes, []);
    assert.match(next.state().routeIssues[next.track.id], /reconnect/i);
  });

  test('a manual monitor change during verification wins even if the next mode uses that setting', async () => {
    const { track, hooks, ui, advance, writes, state } = await gateReopen();
    hooks.extraInputs = [];
    await advance(1600);
    assert.equal(track.input_routing_type.display_name, newPort);
    writes.length = 0;
    track.current_monitoring_state = 1;
    ui('clips', 1);
    ui('clips', 0);
    await advance(5000);
    assert.deepEqual(writes, []);
    assert.match(state().routeIssues[track.id], /reconnect/i);
  });

  test('node.script restart in the open Set recovers a lost owned port and keeps the original release route', async () => {
    const { tracks, handlers, ui, hooks, state } = await liveSet(code, before);
    const bass = tracks[1], initial = structuredClone(bass);
    ui('assign', 'bass', bass.id);
    const tasks = [];
    hooks.schedule = fn => tasks.push(fn);
    handlers.nodestatus('start', 'success');
    handlers.nodestatus('loadstart', 'success');
    Object.assign(bass, disconnected);
    hooks.port = after;
    hooks.portId = 17;
    hooks.portMissing = true;
    handlers.portstatus('port', 'open', after);
    handlers.nodestatus('loadend', 'success');
    hooks.portMissing = false;
    tasks.shift()();
    assert.equal(bass.input_routing_type.display_name, after);
    assert.equal(bass.input_routing_channel.display_name, 'Ch. 2');
    assert.deepEqual(state().routeIssues, {});
    ui('port', 0);
    assert.deepEqual(bass, initial);
    for (const fn of tasks) fn();
    assert.deepEqual(bass, initial);
  });

  test('node.script restart leaves a manual input untouched, even after another mode switch', async () => {
    const { tracks, handlers, ui, hooks, state } = await liveSet(code, before);
    ui('assign', 'bass', 11);
    tracks[1].input_routing_type = input('Keyboard', 17);
    const initial = structuredClone(tracks);
    hooks.port = after;
    handlers.portstatus('port', 'closed');
    handlers.portstatus('port', 'open', after);
    ui('clips', 1);
    assert.match(state().routeIssues[11], /input changed/i);
    ui('port', 0);
    assert.deepEqual(tracks, initial);
  });

  test('node.script restart: a still-listed previous port is left alone even on release', async () => {
    const { tracks, handlers, ui, hooks, state } = await liveSet(code, before);
    ui('assign', 'bass', 11);
    const writes = [], tasks = [];
    hooks.write = (_, key) => writes.push(key);
    hooks.schedule = fn => tasks.push(fn);
    hooks.port = after;
    hooks.extraInputs = [tracks[1].input_routing_type];
    handlers.portstatus('port', 'open', after);
    for (let i = 0; tasks.length && i < 10; i++) tasks.shift()();
    assert.equal(tasks.length, 0);
    assert.match(state().routeIssues[11], /reconnect/i);
    ui('port', 0);
    assert.deepEqual(writes, []);
    assert.equal(tracks[1].input_routing_type.display_name, before);
  });

  test('reopen: saved port disappears during enumeration, then Live rolls back the first successful write', async () => {
    const saved = await saveAssignment();
    const set = await reopen(saved, {
      input_routing_type: input(before, 7), input_routing_channel: input('Ch. 2', 10), current_monitoring_state: 0,
    });
    const { track, state, hooks, tasks, settle, writes, ui } = set;
    assert.deepEqual(writes, []);
    assert.equal(state().targets.bass, track.id);
    assert.equal(state().sliders[0].value, .5);
    Object.assign(track, disconnected);
    hooks.portMissing = false;
    tasks.shift()();
    assert.equal(track.input_routing_type.display_name, after);
    Object.assign(track, disconnected); // the Set finishes loading after Live first accepted the route
    settle();
    assert.equal(track.input_routing_type.display_name, after);
    assert.equal(track.input_routing_channel.display_name, 'Ch. 2');
    assert.equal(track.current_monitoring_state, 0);
    assert.deepEqual(state().routeIssues, {});
    assert.ok(writes.every(([id]) => id === track.id));
    assert.equal(set.saved().inputs.bass.port, after);
    ui('port', 0);
    assert.equal(track.input_routing_type.display_name, 'No Input');
  });

  test('reopen: v4 disconnected input tolerates re-enumerated IDs and Node starting last', async () => {
    const saved = { v: 4, code, port: true, targets: { bass: 11 }, targetNames: { bass: 'Wavetable' } };
    const { track, settle, state } = await reopen(saved, disconnected, true);
    track.input_routing_channel = input('', 0);
    settle();
    assert.equal(track.input_routing_type.display_name, after);
    assert.equal(track.input_routing_channel.display_name, 'Ch. 2');
    assert.deepEqual(state().routeIssues, {});
  });

  test('reopen: a v4 stale label can settle to disconnected, but a label alone proves no ownership', async () => {
    const saved = { v: 4, code, port: true, targets: { bass: 11 }, targetNames: { bass: 'Wavetable' } };
    for (const settles of [true, false]) {
      const { track, settle, state, writes } = await reopen(saved, {
        input_routing_type: input(before, 7), input_routing_channel: input('Ch. 2', 10), current_monitoring_state: 0,
      });
      assert.deepEqual(writes, []);
      if (settles) Object.assign(track, disconnected);
      settle();
      if (settles) assert.equal(track.input_routing_type.display_name, after);
      else {
        assert.deepEqual(writes, []);
        assert.match(state().routeIssues[track.id], /input changed/i);
      }
    }
  });

  test('reopen: clip mode retains Auto and a channel edit after recovery takes precedence', async () => {
    const saved = await saveAssignment();
    saved.clips = true;
    saved.inputs.bass.monitor = 1;
    const { track, settle, ui, handlers, state, writes } = await reopen(saved, { ...disconnected, current_monitoring_state: 1 });
    settle();
    assert.equal(track.input_routing_type.display_name, after);
    assert.equal(track.current_monitoring_state, 1);
    track.input_routing_channel = input('Ch. 3', 3);
    writes.length = 0;
    ui('clips', 0);
    ui('port', 0);
    ui('port', 1);
    handlers.portstatus('port', 'open', after);
    assert.deepEqual(writes, []);
    assert.match(state().routeIssues[track.id], /input changed/i);
  });

  test('reopen: never claim a live input, another instance, an edited channel or a changed monitor', async () => {
    const saved = await saveAssignment();
    for (const edit of [
      { input_routing_type: input('Keyboard', 7) },
      { input_routing_type: input('All Ins', 0), input_routing_channel: input('All Channels', 1) },
      { input_routing_type: input('Strudel4Live 777', 7) },
      { input_routing_type: input(before, 7), input_routing_channel: input('Ch. 3', 11) },
      { current_monitoring_state: 2 },
      { input_routing_type: input(before, 7), input_routing_channel: input('Ch. 2', 10) },
    ]) {
      const { ui, state, track, hooks, settle, writes, apply } = await reopen(saved, { ...disconnected, ...edit });
      hooks.extraInputs = [input(before, 7)]; // old PID reused by a live port
      settle();
      await apply(code);
      ui('clips', 1);
      assert.deepEqual(writes, [], JSON.stringify(edit));
      assert.match(state().routeIssues[track.id], /input changed/i);
      ui('assign', 'bass', track.id);
      assert.equal(track.input_routing_type.display_name, after);
      assert.deepEqual(state().routeIssues, {});
    }
  });

  test('reopen: a manual edit during verification or retry survives mode changes and release', async () => {
    const saved = await saveAssignment();
    for (const connected of [false, true]) {
      const { ui, track, hooks, tasks, settle, writes, state } = await reopen(saved, disconnected);
      if (connected) {
        hooks.portMissing = false;
        tasks.shift()();
        assert.equal(track.input_routing_type.display_name, after);
      }
      writes.length = 0;
      track.current_monitoring_state = 2;
      settle();
      ui('clips', 1);
      assert.match(state().routeIssues[track.id], /input changed/i);
      ui('assign', 'bass', 0);
      assert.deepEqual(writes, []);
    }
  });

  test('reopen: releasing or disabling a pending assignment cancels delayed writes', async () => {
    const saved = await saveAssignment();
    for (const action of [['port', 0], ['assign', 'bass', 0]]) {
      const { ui, settle, writes } = await reopen(saved, disconnected);
      ui(...action);
      settle();
      assert.deepEqual(writes, []);
    }
  });

  test('Play clips reports armed Auto destinations, leaves arm alone and refreshes on request', async () => {
    const { ui, state, tracks, hooks, notice } = await liveSet(code);
    const track = tracks[1];
    track.name = 'Wavetable';
    track.arm = tracks[2].arm = 1;
    const writes = [];
    hooks.write = (_, key) => writes.push(key);
    ui('assign', 'bass', track.id);
    ui('clips', 1);
    assert.equal(track.current_monitoring_state, 1);
    assert.equal(track.arm, 1);
    assert.deepEqual(state().armed, [track.id]);
    assert.match(notice(), /Wavetable.*armed.*disarm/i);
    track.arm = 0;
    ui('tracks');
    assert.deepEqual(state().armed, []);
    ui('clips', 0);
    assert.equal(track.current_monitoring_state, 0);
    assert.ok(!writes.includes('arm'));
  });

  test('S1 steps at bars 38 and 39 leave queued onsets intact, subsequent notes use the new velocity', async () => {
    const { handlers, tick, messages, state } = await liveSet('bass: note("38*4").velocity(slider(.21732,.1,1))');
    const bar38 = 37 * 1920;
    tick(120, bar38 - 96, 1); // 100 ms before 38.1, already inside the lookahead
    for (const [at, value] of [[bar38, .90597], [bar38 + 1920, .21732]]) {
      tick(120, at, 1);
      handlers.s4ldial(1, (value - .1) / .9);
      await delay(90);
      assert.equal(state().sliders[0].value, value);
      for (const offset of [384, 864, 1344, 1824]) tick(120, at + offset, 1);
    }
    const onsets = messages.filter(m => m[0] === 1 && m[1] === 'ev' && m[3] > 0);
    assert.deepEqual(onsets.map(m => [m[5] - bar38, m[3]]),
      [[0, 28], [480, 115], [960, 115], [1440, 115], [1920, 115], [2400, 28], [2880, 28], [3360, 28], [3840, 28]]);
    assert.ok(!messages.some(m => m[1] === 'clear'));
  });
}
