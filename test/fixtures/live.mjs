// A fresh Max v8 instance with an in-memory Live set. Calls go through the actual
// production bundle. No real MIDI, sockets, installed device, or open Live set.
import { deviceDir } from './build.mjs';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { CodeAssembler } from '../../m4l/node/chunks.mjs';

export const port = 'Strudel4Live 42';
const input = (display_name, identifier) => ({ display_name, identifier });

export async function liveSet(code, midiPort = port) {
  const set = coldSet(midiPort);
  if (midiPort) set.handlers.portstatus('port', 'open', midiPort);
  if (code === undefined) {
    set.handlers.init();
    await delay(10);
  } else await set.apply(code);
  if (set.state().error) throw new Error(set.state().error);
  return set;
}

// No code, port, pattr or live.thisdevice messages yet. With a virtual clock
// let the bundle install its own Max Task-based timeout shim.
export function coldSet(midiPort = port, scheduleTask) {
  let next = 100;
  const scenes = [{ id: 1, name: 'bars 1-8' }, { id: 2, name: 'Keep me' }];
  const tracks = ['Drums', 'Bass', 'User track'].map((name, i) => ({
    name, id: i + 10, has_midi_input: 1, is_frozen: 0, slots: [{}, {}], arr: [],
    input_routing_type: input('All Ins', 'all'), input_routing_channel: input('All Channels', 'any'),
    current_monitoring_state: 1, arm: 0,
  }));
  const messages = [], calls = [];
  const clipHandles = [];
  const hooks = {};
  class LiveAPI {
    constructor(path) {
      if (path === 'this_device canonical_parent') path = 'live_set tracks 0';
      this.path = path;
      const [kind, a, b, c, d] = path.split(' ');
      if (path === 'live_set') this.o = { scenes, tracks };
      else if (kind === 'id') {
        this.o = tracks.find(t => t.id === +a) ?? tracks.flatMap(t => t.arr).find(clip => clip.id === +a);
        if (tracks.includes(this.o)) this.path = 'live_set tracks ' + tracks.indexOf(this.o);
        else if (this.o) clipHandles.push(this);
      } else if (a === 'scenes') this.o = scenes[b];
      else if (a === 'tracks') {
        this.o = tracks[b];
        if (c === 'clip_slots') this.o = path.endsWith(' clip') ? this.o.slots[d].clip : this.o.slots[d];
      }
      this.id = this.o?.id ?? 0;
    }
    getcount(prop) {
      return prop === 'arrangement_clips' ? (hooks.reportCount ?? this.o.arr.length) : this.o[prop].length;
    }
    get(prop) {
      const o = this.o;
      if (prop === 'available_input_routing_types') {
        const types = hooks.portMissing ? [] : [input(hooks.port ?? midiPort, hooks.portId ?? 'port')];
        types.push(...(hooks.extraInputs ?? []));
        if (!hooks.noInputMissing) types.push(input('No Input', 5));
        return JSON.stringify({ [prop]: types });
      }
      if (prop === 'available_input_routing_channels') return JSON.stringify({ [prop]: [1, 2, 3].map(i => input('Ch. ' + i, i)) });
      if (prop.startsWith('input_routing_')) return JSON.stringify(o[prop]);
      if (prop === 'arrangement_clips') return o.arr.length ? o.arr.flatMap(clip => ['id', clip.id]) : [''];
      if (prop === 'has_clip') return [+!!o.clip];
      if (prop === 'name') return o.name.split(' ');
      return [o[prop]];
    }
    set(prop, value) {
      hooks.write?.(this.o, prop, value);
      this.o[prop] = structuredClone(value);
    }
    call(method, a, b) {
      const o = this.o;
      calls.push(method);
      switch (method) {
        case 'create_scene':
          if (a !== -1) throw new Error('Only append is allowed');
          scenes.push({ id: next++, name: '' });
          for (const t of tracks) t.slots.push({});
          hooks.scene?.();
          break;
        case 'create_clip':
          if (o.clip) throw new Error('Occupied');
          o.clip = { id: next++, length: a };
          break;
        case 'add_new_notes':
          o.notes = structuredClone(a.notes);
          hooks.notes?.();
          break;
        case 'create_midi_clip':
          if (clipHandles.some(clip => clip.id !== 0)) throw new Error('Stale Arrangement path listener');
          if (hooks.refuse) return;
          // Deliberately return no ID, like older versions of Live.
          o.arr.push({ id: next++, start_time: a, end_time: a + b });
          break;
        default: throw new Error('Unexpected Live write ' + method);
      }
    }
  }
  const incoming = new CodeAssembler();
  const decode = s => JSON.parse(decodeURIComponent(s));
  let current, saved;
  const pattr = {
    getvalueof: () => saved,
    setvalueof: (...args) => { saved = args; },
  };
  const max = {
    LiveAPI, post() {},
    __patcher: { getnamed: name => name === 'strudelstate' ? pattr : undefined },
    outlet: (n, key, ...args) => {
      messages.push([n, key, ...args]);
      if (n !== 2) return;
      if (key === 'state') current = decode(args[0]);
      if (key === 'sliders') current.sliders = decode(args[0]);
      if (key === 'statepart') {
        const data = incoming.add(...args);
        if (data !== null) current = decode(data);
      }
    },
    Task: class {
      constructor(fn) { this.fn = fn; }
      schedule(ms) {
        if (scheduleTask) scheduleTask(() => { if (!this.cancelled) this.fn(); }, ms);
        else setTimeout(this.fn, 0);
      }
      cancel() { this.cancelled = true; }
    },
    ...(!scheduleTask && { setTimeout: (...args) => (hooks.schedule ?? setTimeout)(...args), clearTimeout }),
    performance, queueMicrotask,
  };
  const src = readFileSync(join(deviceDir, 'strudel-device.js'), 'utf8');
  runInNewContext(src, max);
  const handlers = max.__strudel.handlers;
  const { ui, tick } = handlers;
  const latest = key => messages.findLast(m => m[1] === key)?.[2];
  const state = () => structuredClone(current);
  const notice = () => decodeURIComponent(latest('notice'));
  const apply = async source => {
    ui('code', encodeURIComponent(source));
    await setImmediate();
  };
  const render = target => {
    ui('render', target);
    for (let i = 0; state().rendering && i < 100; i++) tick(120, 0, 0);
    if (state().rendering) throw new Error('Render did not finish');
    return notice();
  };
  const dispatch = (name, ...args) => {
    max.messagename = name;
    // Max calls an existing global function before its anything fallback.
    return (typeof max[name] === 'function' ? max[name] : max.anything)(...args);
  };
  return { tracks, scenes, calls, messages, hooks, ui, tick, state, notice, handlers, apply, render, dispatch, pattr,
    saved: () => saved && decode(saved[1]) };
}
