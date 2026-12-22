// Strudel4Live (Max for Live device): the engine that runs in the device's v8 object.
//
// Timing: Max runs JavaScript on its low-priority thread, so this file never times notes itself.
// A metro in the patcher sends `tick <tempo> <rawTicks> <playing>` every ~20 ms. We query
// Strudel for events up to ~200 ms ahead and emit each note-on / note-off tagged with its
// absolute Live tick (480 per quarter). The patcher turns that tick into an exact `pipe` delay
// using a fresh transport reading, at the moment the message arrives.
//
// Outlets: 0 local notes (this track), 1 the MIDI port (every part on its own channel),
//          2 UI (both jweb views), 3 native dials, 4 device control (window, node, pattr).
import './max-shims.js';
import { compileParts, queryEvents, toVelocity, type Compiled, type Form } from '../../src/engine.js';
import { moveSlider, rebaseSliders, restoreSliders, syncSliders, type Slider } from '../../src/sliders.js';
import { summarizePlan, type PreviewState } from './preview.js';
import { barCache, cycleLength, planSections } from '../../src/sections.js';
import {
  appendArrangementClip, appendScene, appendSessionClip, destination, nameOf, pathOf, preflight, sceneCount,
  type Destination, type RenderTarget,
} from './append.js';
import { InputChanged, ownedInput, PortPending, releaseExcept, routeTrack, type InputHint } from './routing.js';
import { CHUNK_SIZE, CodeAssembler, codeParts } from '../node/chunks.mjs';

declare const outlet: (n: number, ...args: unknown[]) => void;
declare const post: (...args: unknown[]) => void;
declare const LiveAPI: any;
/** True in `--dev` builds: auto-reload and debug commands. */
declare const __DEV__: boolean;
declare const __BUILD_ID__: string;

const OUT_LOCAL = 0, OUT_PORT = 1, OUT_UI = 2, OUT_DIALS = 3, OUT_CTL = 4;
const PPQ = 480;
const BEATS_PER_CYCLE = 4;
const LOOKAHEAD_SEC = 0.2;
const START_SLACK_BEATS = 0.08; // on Play, also catch notes this far behind the first tick we see

const DEFAULT_CODE = `// Strudel in Live. Each labelled part gets its own MIDI channel (1, 2, 3, ...).
// Shift+Enter (or the Apply button) to apply. Changes land on the next bar.
const melodyLevel = slider(0.8, 0.1, 1)
const chordLevel = slider(0.45, 0.1, 1)
melody: note("<[e5@2 d5 c5] [d5@2 f5 e5] [d5@3 c5 b4@4] [c5 e5 g5@2]>").velocity(melodyLevel)
chords: note("<[a3,c4,e4] [a3,d4,f4] [b3,d4,g4] [c4,e4,g4]>").arp("0 2 1 2 0 2 1 2").velocity(chordLevel)
`;

interface Part { name: string; channel: number; pattern: any }
interface Pending { pitch: number; channel: number; offTick: number; local: boolean }

const state = {
  code: '',
  appliedCode: '', // a failed edit must not overwrite a working pattern on the next settings change
  history: [] as string[],
  sliders: [] as Slider[],
  error: '',
  parts: [] as Part[],
  next: null as Part[] | null, // compiled code waiting for the next bar
  form: undefined as Form | undefined, // sections of the latest code, when it uses arrange()
  playing: false,
  tempo: 120,
  nowTick: 0,
  scheduledTo: 0, // in cycles
  // Where each part plays, by part name: 0 = this track (default), -1 = only the MIDI port,
  // >0 = that Live track's id (the track is routed to the port on the part's channel).
  // -3 means a saved track could not be verified. The user can reconnect it in Parts.
  targets: Object.create(null) as Record<string, number>,
  muted: [] as string[],
  tracks: [] as { id: number; name: string }[], // MIDI tracks in the set, other than this one
  pending: [] as Pending[],
  trackPath: '',
  trackName: '',
  lastPos: 0,
  lastUi: 0,
  lastUiPos: -1,
  uiUrl: "",
  portError: '',
  midiPort: "", // the per-instance port name reported by node.script
  nodeStatus: "",
  nodeReady: false,
  portOn: true, // per-part channels out of the virtual MIDI port
  // Opt in on this device instance. Loading a set cannot grant access.
  remote: false,
  clips: false,
  restored: false, // saved state came back from the Live set
  loaded: false, // the saved-state check has run; nothing is saved before this
};

const enc = (x: unknown) => encodeURIComponent(typeof x === 'string' ? x : JSON.stringify(x));
const dec = (s: unknown) => decodeURIComponent(String(s));
const log = (...a: unknown[]) => post(`[strudel] ${a.map(String).join(' ')}\n`);

// ---- UI ----

// History, dense piano rolls and detailed takes can exceed one Max message.
function sendPayload(key: 'state' | 'roll', data: string) {
  if (data.length <= CHUNK_SIZE) outlet(OUT_UI, key, data);
  else for (const chunk of codeParts(data)) outlet(OUT_UI, key + 'part', ...chunk);
}

function sendState() {
  sendPayload('state', enc({
    build: __BUILD_ID__, routeIssues, armed: armedTargets(),
    code: state.code, appliedCode: state.appliedCode, history: state.history, sliders: state.sliders,
    error: state.error, playing: state.playing, tempo: state.tempo,
    parts: state.parts.map((p) => ({ name: p.name, channel: p.channel })),
    pending: !!state.next, track: state.trackName, midiPort: state.midiPort,
    portOn: state.portOn, remote: state.remote, clips: state.clips, portError: state.portError,
    rendering: renderStatus.running || previewState?.status === 'loading', preview: previewState,
    targets: state.targets, muted: state.muted, tracks: state.tracks, bars: state.form?.cycles,
  }));
}

/** Notes of the bars around the playhead, for the pianoroll. */
function readRoll(parts: Part[], throwOnError = false) {
  const bars = 4;
  const start = Math.floor(state.nowTick / PPQ / BEATS_PER_CYCLE / bars) * bars;
  const notes: unknown[] = [];
  for (const p of parts) {
    for (const e of queryEvents(p.pattern, start, start + bars, { channel: p.channel, throwOnError })) {
      notes.push([e.begin - start, e.end - e.begin, e.pitch, e.channel]);
    }
  }
  return enc({ start, bars, notes });
}

function sendRoll() {
  sendPayload('roll', readRoll(state.parts));
}

// ---- Saved with the Live set ----
// A pattr object with Parameter Mode on stores `strudel <uri-encoded JSON>` in the Live set
// (Max for Live's documented way to keep strings). Read it directly at startup too,
// because its outlet can fire before live.thisdevice or not fire at all.

/** Only complete, distinct prior versions, newest first. Never truncate a program. */
function historyOf(entries: unknown[], current: string): string[] {
  const out: string[] = [];
  let space = 32 * 1024;
  for (const code of entries) {
    if (typeof code !== 'string' || !code.trim() || code === current || out.includes(code)) continue;
    const size = enc(JSON.stringify(code)).length;
    if (size > space) continue;
    space -= size;
    out.push(code);
    if (out.length === 12) break;
  }
  return out;
}

const reconnect = new Map<number, InputHint>();
const blocked = new Set<number>();
let routeIssues: Record<number, string> = {};
const savedJson = () => enc({
  v: 5, code: state.appliedCode, history: state.history, sliders: state.sliders,
  port: state.portOn, clips: state.clips, targets: state.targets, muted: state.muted,
  inputs: Object.fromEntries(Object.entries(state.targets).filter(([, id]) => id > 0 && !blocked.has(id))
    .map(([part, id]) => [part, ownedInput(id) ?? reconnect.get(id)])),
  targetNames: Object.fromEntries(Object.entries(state.targets).filter(([, id]) => id > 0)
    .map(([part, id]) => [part, state.tracks.find((t) => t.id === id)?.name])),
});
let lastSaved = '';

function save() {
  if (!state.loaded) return; // don't overwrite the saved state before it has been read
  const s = savedJson();
  if (s === lastSaved) return;
  // Write the pattr directly: in Live, values sent into its inlet didn't reliably stick.
  const previous = lastSaved;
  try {
    lastSaved = s; // ignore a synchronous echo from the pattr
    (globalThis as any).__patcher.getnamed('strudelstate').setvalueof('strudel', s);
  } catch (e) { lastSaved = previous; log('save', e); }
}

/** Apply saved state. Returns false if `s` isn't valid saved state. */
function restore(s: string): boolean {
  if (!s) return false;
  if (s === lastSaved) return true;
  let saved: any;
  try { saved = JSON.parse(dec(s)); } catch { return false; }
  if (!saved || typeof saved !== 'object') return false;
  invalidatePreview();
  lastSaved = s;
  state.restored = true;
  routingRevision++;
  reconnect.clear();
  routeIssues = {};
  state.targets = Object.create(null);
  if (saved.targets && typeof saved.targets === 'object') {
    // Live object IDs alone are not a reliable reference across reloads. Only restore
    // a unique matching track name. Older sets without names require reconnection.
    try { refreshTracks(); } catch { state.tracks = []; }
    for (const [part, id] of Object.entries(saved.targets)) {
      if (id === -1) state.targets[part] = -1;
      else if (id !== 0) {
        const name = saved.targetNames?.[part];
        const matches = state.tracks.filter((t) => name && t.name === name);
        state.targets[part] = matches.length === 1 ? matches[0].id : -3;
        if (matches.length === 1 && (saved.v >= 5 || saved.port === true || (saved.v === 4 && saved.port !== false))) {
          const hint = saved.inputs?.[part];
          const valid = typeof hint?.port === 'string' && /^Strudel4Live [1-9]\d*$/.test(hint.port)
            && typeof hint.channel === 'string' && /^Ch\. ([1-9]|1[0-6])$/.test(hint.channel)
            && (hint.monitor === 0 || hint.monitor === 1);
          // v5 omits ownership for manual and render-only inputs. Require
          // reassignment even if the port was off when the Set was saved.
          const track = matches[0].id;
          if (valid) reconnect.set(track, { port: hint.port, channel: hint.channel, monitor: hint.monitor });
          else if (saved.v >= 5) blocked.add(track);
          else reconnect.set(track, { monitor: saved.clips === true ? 1 : 0 });
        }
      }
    }
  }
  if (Array.isArray(saved.muted)) state.muted = saved.muted.map(String);
  if (typeof saved.port === 'boolean') setPort(saved.port);
  state.history = historyOf(Array.isArray(saved.history) ? saved.history : [], saved.code ?? state.appliedCode);
  // Deliberately ignore the old v2 remote flag (it defaulted to true).
  state.clips = saved.clips === true;
  sendInfo();
  const restored = restoreSliders(saved.sliders);
  // Restoring just the routing of a running pattern needs no asynchronous
  // compilation. Older Sets have no saved control positions.
  if (typeof saved.code === 'string' && saved.code &&
      (saved.code !== state.code || state.error || restored.length || state.sliders.length)) {
    setCode(saved.code, { quiet: true, restored });
  } else { applyRouting(currentParts()); sendState(); }
  return true;
}

/** Read the state pattr directly and restore from it. Returns true if it held saved state. */
function loadSaved(): boolean {
  try {
    const o = (globalThis as any).__patcher?.getnamed('strudelstate');
    const v = o?.getvalueof();
    const a = Array.isArray(v) ? v.map(String) : String(v ?? '').split(',');
    if (a[0] === 'strudel' && a[1]) return restore(a[1]);
  } catch (e) { log('loadSaved', e); }
  return false;
}

function setPort(on: boolean) {
  if (!on && state.portOn) {
    routingRevision++;
    // Cancel delayed writes but keep any pending ownership checks. Otherwise
    // turning the port back on would unconditionally take over those inputs.
    routeIssues = {};
    silence();
    notify(() => releaseExcept(new Set(), state.midiPort, blocked));
    state.midiPort = '';
  }
  state.portOn = on;
  state.portError = '';
  if (state.nodeReady) outlet(OUT_CTL, 'node', 'enable', on ? 1 : 0);
}

// ---- Compiling ----

/** The parts that are playing, or about to take over on the next bar. */
const currentParts = () => state.next ?? state.parts;

function partsOf(c: Compiled): Part[] {
  return c.parts.length
    ? c.parts.map((p, i) => ({ name: p.name, channel: Math.min(16, i + 1), pattern: p.pattern }))
    : [{ name: 'main', channel: 1, pattern: c.pattern }];
}

let compiling = 0, revision = 0;
let requested: Slider[] | null = null;
let dialTimer: number | undefined, saveTimer: number | undefined;
async function setCode(code: string, { quiet = false, restored }: { quiet?: boolean; restored?: Slider[] } = {}) {
  compiling++;
  revision++;
  invalidatePreview();
  const previous = restored ?? requested ?? state.sliders;
  requested = null;
  let roll: string | undefined;
  try {
    const c = await compileParts(code, previous);
    const parts = partsOf(c);
    // Lazy Strudel callbacks can fail only when queried. Check the visible
    // bars before replacing the last working pattern or adding to history.
    roll = readRoll(parts, true);
    if (!restored) state.history = historyOf([state.appliedCode, ...state.history], code);
    if (c.sliderWarning) outlet(OUT_UI, 'notice', enc(c.sliderWarning));
    requested = rebaseSliders(c.sliders, requested);
    syncSliders(c.sliders, state.sliders, (...args) => outlet(OUT_DIALS, ...args));
    state.sliders = c.sliders;
    state.error = '';
    state.appliedCode = code;
    state.form = c.form;
    // A part's channel can change when parts are added or reordered; re-route its track when the
    // new parts take over (now, or on the next bar while playing).
    if (state.playing) state.next = parts; // swap on the next bar
    else { state.parts = parts; applyRouting(parts); }
    save();
  } catch (e: any) {
    state.error = String(e?.message ?? e);
    if (!quiet) log('error:', state.error);
  } finally {
    // Overlapping Apply calls must pair each diagnostic with its own source.
    state.code = code;
    compiling--;
  }
  sendState();
  if (roll && !state.playing) sendPayload('roll', roll);
  sendInfo();
  const result = {
    ok: !state.error, error: state.error, pending: !!state.next,
    parts: currentParts().map((p) => ({ name: p.name, channel: p.channel })),
    bars: state.form?.cycles, sliders: state.sliders,
  };
  return result;
}

// Keep just the most recent positions during an automation sweep. Rerun the
// transpiled program at control rate, leaving already scheduled notes alone.
function onSlider(slot: number, normalized: number) {
  const before = requested ?? state.sliders;
  const after = moveSlider(before, Number(slot), Number(normalized));
  if (before === after) return;
  requested = after;
  if (dialTimer === undefined) dialTimer = setTimeout(updateDials, 50);
}

async function updateDials() {
  const snapshot = requested, version = revision;
  try {
    if (compiling || !snapshot) return;
    const changed = snapshot.some((s, i) => s.value !== state.sliders[i]?.value);
    let refresh = false;
    if (changed) {
      const c = await compileParts(state.appliedCode, snapshot);
      if (version !== revision) return; // Apply or a set restore superseded this sweep.
      const parts = partsOf(c), old = currentParts();
      const roll = readRoll(parts, true);
      const reroute = parts.length !== old.length || parts.some((p, i) => p.name !== old[i].name);
      refresh = reroute || state.form?.cycles !== c.form?.cycles;
      if (state.next) state.next = parts;
      else {
        state.parts = parts;
        if (reroute) applyRouting(parts);
      }
      state.form = c.form;
      if (requested !== snapshot) requested = rebaseSliders(c.sliders, requested);
      syncSliders(c.sliders, snapshot, (...args) => outlet(OUT_DIALS, ...args));
      state.sliders = c.sliders;
      if (!state.next) sendPayload('roll', roll);
    } else state.sliders = snapshot;
    if (refresh) sendState();
    else outlet(OUT_UI, 'sliders', enc(state.sliders));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 200);
  } catch (e: any) {
    if (version === revision) outlet(OUT_UI, 'notice', enc('Slider: ' + String(e?.message ?? e)));
  } finally {
    if (!compiling && requested === snapshot) requested = null;
    dialTimer = requested ? setTimeout(updateDials, 50) : undefined;
  }
}

// ---- Scheduling ----

const stats = { emitted: 0, lastEv: [] as number[], ticks: 0 };

function emit(local: boolean, pitch: number, vel: number, channel: number, atTick: number) {
  stats.emitted++;
  stats.lastEv = [pitch, vel, channel, atTick, state.nowTick];
  if (local) outlet(OUT_LOCAL, 'ev', pitch, vel, channel, atTick);
  if (state.portOn) outlet(OUT_PORT, 'ev', pitch, vel, channel, atTick);
}

/** Does this part play on the device's own track? */
const playsHere = (name: string) => (state.targets[name] ?? 0) === 0;

function schedule(parts: Part[], from: number, to: number) {
  if (state.clips || to <= from) return;
  for (const p of parts) {
    if (state.muted.includes(p.name) || state.targets[p.name] === -3) continue;
    const local = playsHere(p.name);
    for (const e of queryEvents(p.pattern, from, to, { channel: p.channel })) {
      const on = Math.round(e.begin * BEATS_PER_CYCLE * PPQ);
      const off = Math.max(on + 1, Math.round(e.end * BEATS_PER_CYCLE * PPQ) - 1);
      emit(local, e.pitch, toVelocity(e.level), e.channel, on);
      emit(local, e.pitch, 0, e.channel, off);
      state.pending.push({ pitch: e.pitch, channel: e.channel, offTick: off, local });
    }
  }
}

/** Stop everything that's scheduled or sounding (Stop, or a jump in the song position). */
function silence() {
  outlet(OUT_LOCAL, 'clear');
  outlet(OUT_PORT, 'clear');
  for (const n of state.pending) emit(n.local, n.pitch, 0, n.channel, 0);
  state.pending = [];
}

function tick(tempo: number, rawTicks: number, playing: number) {
  stats.ticks++;
  // If the script was reloaded after the device loaded, live.thisdevice won't send init again:
  // run it from the clock so the saved state comes back without reopening the set.
  if (!initStarted && stats.ticks === 10) init();
  if ((!state.trackPath || !state.uiUrl) && stats.ticks % 25 === 0) setup();
  state.tempo = tempo;
  state.nowTick = rawTicks;
  const pos = rawTicks / PPQ / BEATS_PER_CYCLE; // in cycles
  if (!playing) {
    if (state.playing) {
      state.playing = false;
      silence();
      if (state.next) { state.parts = state.next; state.next = null; applyRouting(state.parts); }
      sendState();
    }
    state.lastPos = pos;
    uiTick(pos);
    return runRender();
  }
  const jumped = state.playing && (pos < state.lastPos - 1e-3 || pos > state.scheduledTo + 0.5);
  if (!state.playing || jumped) {
    if (jumped) silence();
    state.playing = true;
    state.scheduledTo = Math.max(0, pos - START_SLACK_BEATS / BEATS_PER_CYCLE);
    sendState();
  }
  state.lastPos = pos;
  const to = pos + (LOOKAHEAD_SEC * tempo) / 60 / BEATS_PER_CYCLE;
  if (to > state.scheduledTo) {
    const bar = Math.floor(state.scheduledTo) + 1;
    if (state.next && to >= bar) {
      // New code waits for the bar line: old pattern up to it, new pattern from it.
      schedule(state.parts, state.scheduledTo, bar);
      state.parts = state.next;
      state.next = null;
      applyRouting(state.parts);
      schedule(state.parts, bar, to);
      sendState();
      sendRoll();
    } else {
      schedule(state.parts, state.scheduledTo, to);
    }
    state.scheduledTo = to;
  }
  const done = rawTicks - PPQ;
  state.pending = state.pending.filter((n) => n.offTick > done);
  uiTick(pos);
  runRender();
}

function uiTick(pos: number) {
  const now = Date.now();
  if (now - state.lastUi < 50) return;
  if (Math.floor(pos / 4) !== Math.floor(state.lastUiPos / 4)) sendRoll();
  state.lastUi = now;
  state.lastUiPos = pos;
  outlet(OUT_UI, 'pos', pos);
}

// ---- Render to clip ----

/** The MIDI tracks in the set other than this one, for the Parts tab's track menus. */
function refreshTracks() {
  const selfTrack = new LiveAPI('this_device canonical_parent');
  const self = Number(selfTrack.id);
  const name = nameOf(selfTrack); // picks up renames
  if (name !== state.trackName) { state.trackName = name; sendInfo(); }
  const set = new LiveAPI('live_set');
  const n = Number(set.getcount('tracks'));
  const tracks: { id: number; name: string }[] = [];
  for (let i = 0; i < n; i++) {
    const t = new LiveAPI(`live_set tracks ${i}`);
    if (Number(t.get('has_midi_input')) !== 1 || Number(t.id) === self) continue;
    tracks.push({ id: Number(t.id), name: nameOf(t) });
  }
  state.tracks = tracks;
  // Retain missing assignments. Falling back to the device track can send music to the wrong instrument.
}

let routingRevision = 0;

// Snapshot on mode change, assignment and UI refresh. Never write the arm
// switch or poll the Live API in the note scheduler.
function armedTargets() {
  if (!state.clips) return [];
  const armed: number[] = [];
  const ids = new Set(currentParts().map(p => state.targets[p.name]).filter(id => id > 0));
  for (const id of ids) {
    try {
      const t = new LiveAPI('id ' + id);
      if (Number(t.id) === id && Number(t.get('current_monitoring_state')) === 1 && Number(t.get('arm')) === 1) armed.push(id);
    } catch { /* Optional guidance only. A track may have gone away. */ }
  }
  return armed;
}

/** Reconcile only the inputs explicitly assigned to this instance. */
function applyRouting(parts: Part[]) {
  const revision = ++routingRevision;
  const port = state.midiPort;
  if (!state.portOn || !port) return;
  routeIssues = {};
  const used = new Set<number>();
  for (const p of parts) {
    const id = state.targets[p.name] ?? 0;
    if (id <= 0 || used.has(id)) continue;
    used.add(id);
    if (blocked.has(id)) { routeIssues[id] = new InputChanged().message; continue; }
    const hint = reconnect.get(id);
    // Enumeration and Set restore are independent. Check briefly even after
    // success on reload. Never retry through a musician's routing change.
    const connect = (attempt: number, pending?: PortPending) => {
      if (revision !== routingRevision || !state.portOn || port !== state.midiPort) return;
      const previous = routeIssues[id];
      try {
        const changed = routeTrack(id, port, p.channel, state.clips, { pending, reconnect: hint, lastAttempt: attempt >= 5 });
        delete routeIssues[id];
        if (hint && attempt < 5) setTimeout(() => connect(attempt + 1), 200 * (attempt + 1));
        else reconnect.delete(id);
        if (changed && (attempt || hint)) save();
      } catch (e) {
        if (e instanceof PortPending && attempt < 5) {
          routeIssues[id] = 'Waiting for Live input';
          setTimeout(() => connect(attempt + 1, e), 200 * (attempt + 1));
        } else {
          if (e instanceof InputChanged) {
            blocked.add(id);
            // A retry can discover an edit after the last Apply/restore save.
            save();
          }
          routeIssues[id] = e instanceof Error ? e.message : String(e);
          outlet(OUT_UI, 'notice', enc(p.name + ' · ' + routeIssues[id]));
        }
      }
      if (attempt && previous !== routeIssues[id]) sendState();
    };
    connect(0);
  }
  const assigned = new Set(Object.values(state.targets));
  notify(() => releaseExcept(used, port, blocked));
  for (const id of blocked) if (!assigned.has(id)) blocked.delete(id);
  for (const id of reconnect.keys()) if (!assigned.has(id)) reconnect.delete(id);
}

function setClips(on: boolean) {
  if (state.clips === on) return;
  silence();
  state.clips = on;
  state.scheduledTo = Math.max(0, state.nowTick / PPQ / BEATS_PER_CYCLE);
  applyRouting(state.parts);
  const armed = armedTargets();
  if (armed.length) outlet(OUT_UI, 'notice', enc(armed.map(targetName).join(', ') +
    ' · armed with Monitor Auto. If clips are silent, disarm in Live when safe.'));
  save();
  sendState();
}

function findPart(name: string): Part {
  const part = currentParts().find((p) => p.name === name);
  if (!part) {
    const names = currentParts().map((p) => p.name).join(', ') || 'none';
    throw new Error(`No part called "${name}" (parts: ${names})`);
  }
  return part;
}

/**
 * Send part `name` to: 0 this track, -1 the port only, a track id, or -2 a new MIDI track.
 * Throws when the part or track doesn't exist or the track can't be routed.
 */
function assign(name: string, target: number) {
  const part = findPart(name);
  if (!Number.isSafeInteger(target) || target < -2) throw new Error('Invalid track');
  if ((target > 0 || target === -2) && state.portOn && !state.midiPort) {
    throw new Error('MIDI input unavailable. Turn off MIDI port in Setup to assign tracks for render only.');
  }
  if (target === -2) {
    // A new MIDI track right after this one, named after the part.
    const self = new LiveAPI('this_device canonical_parent');
    const at = Number(pathOf(self).match(/tracks (\d+)/)?.[1] ?? -1) + 1;
    const set = new LiveAPI('live_set');
    const before = Number(set.getcount('tracks'));
    set.call('create_midi_track', at);
    if (Number(set.getcount('tracks')) !== before + 1) throw new Error('Could not create a new track');
    const t = new LiveAPI(`live_set tracks ${at}`);
    t.set('name', name);
    target = Number(t.id);
  }
  if (target > 0) {
    refreshTracks();
    if (!state.tracks.some((t) => t.id === target)) throw new Error('Choose another MIDI track');
    if (state.portOn) {
      const other = currentParts().find((p) => p.name !== name && state.targets[p.name] === target);
      if (other) throw new Error(`Track already previews "${other.name}". Use another track or turn off MIDI port.`);
      routeTrack(target, state.midiPort, part.channel, state.clips, { explicit: true });
      blocked.delete(target);
      reconnect.delete(target);
    }
  }
  if ((state.targets[name] ?? 0) !== target) invalidatePreview();
  if (target === 0) delete state.targets[name];
  else state.targets[name] = target;
  applyRouting(currentParts());
  try { refreshTracks(); } catch { /* Live API unavailable */ }
  save();
  sendState();
  return { part: name, channel: part.channel, target: targetName(target) };
}

const targetName = (id: number) => id === 0 ? `this track (${state.trackName})` : id === -1 ? 'port only'
  : state.tracks.find((t) => t.id === id)?.name ?? `track id ${id}`;

/** A track id from a name (case-insensitive), or "here" / "port" / "new"; ids pass through. */
function resolveTarget(to: unknown): number {
  if (typeof to === 'number' || /^-?\d+$/.test(String(to))) return Number(to);
  const s = String(to).trim().toLowerCase();
  if (s === 'here' || s === 'this' || s === 'this track') return 0;
  if (s === 'port' || s === 'port only') return -1;
  if (s === 'new' || s === 'new track') return -2;
  refreshTracks();
  if ([state.trackName, ...state.tracks.map((t) => t.name)].filter((n) => n.toLowerCase() === s).length > 1) {
    throw new Error('Multiple MIDI tracks have that name. Rename one or select it in Parts.');
  }
  if (state.trackName.toLowerCase() === s) return 0;
  const t = state.tracks.find((x) => x.name.toLowerCase() === s);
  if (!t) throw new Error(`No MIDI track called "${to}" (tracks: ${[state.trackName, ...state.tracks.map((x) => x.name)].join(', ')})`);
  return t.id;
}

/** UI actions report failures as a notice in the device instead of throwing into Max. */
function notify(fn: () => unknown) {
  try { fn(); } catch (e: any) { outlet(OUT_UI, 'notice', enc(String(e?.message ?? e))); }
}

/** Mute or unmute a part (toggles when `on` is omitted). Takes effect within the lookahead. */
function toggleMute(name: string, on?: number) {
  findPart(name);
  const muted = state.muted.includes(name);
  const want = on === undefined ? !muted : Number(on) === 1;
  if (want !== muted) {
    invalidatePreview();
    state.muted = want ? [...state.muted, name] : state.muted.filter((n) => n !== name);
    save();
    sendState();
  }
  return { part: name, muted: want };
}

interface Group extends Destination { parts: Part[] }

/** Take a snapshot. A vanished target is never redirected to the device track. */
function destinations(): Group[] {
  refreshTracks();
  const self = destination(new LiveAPI('this_device canonical_parent'));
  const groups = new Map<number, Group>();
  for (const p of currentParts()) {
    if (state.muted.includes(p.name)) continue;
    const id = state.targets[p.name] ?? 0;
    if (id === -1) continue;
    if (id !== 0 && !state.tracks.some((t) => t.id === id)) throw new Error(`Reassign "${p.name}" in Parts before rendering`);
    const d = id === 0 ? self : destination(new LiveAPI(`id ${id}`));
    if (id !== 0 && d.id !== id) throw new Error(`Track changed for "${p.name}"`);
    if (!groups.has(d.id)) groups.set(d.id, { ...d, parts: [] });
    groups.get(d.id)!.parts.push(p);
  }
  if (!groups.size) throw new Error('Nothing to render: every part is muted or port-only');
  return [...groups.values()];
}

/** Notes with an onset in [from, from + bars), as Live clip notes from the clip start. */
function clipNotes(query: (from: number, to: number) => { begin: number; end: number; pitch: number; level: number }[], from: number, bars: number) {
  const beats = bars * BEATS_PER_CYCLE;
  return query(from, from + bars).map((e) => {
    const start = (e.begin - from) * BEATS_PER_CYCLE;
    return {
      pitch: e.pitch, start_time: start, velocity: toVelocity(e.level), mute: 0,
      duration: Math.max(0.001, Math.min((e.end - from) * BEATS_PER_CYCLE, beats) - start),
    };
  });
}

const partNames = (parts: Part[]) => parts.map((p) => p.name).join('+');
const barRange = ([a, b]: [number, number]) => (b - a === 1 ? `${a + 1}` : `${a + 1}-${b}`);

// ---- Render runs in the background ----
// Rendering a long song in one go froze Live for minutes (Max runs the engine on Live's thread).
// Instead it's a generator that tick() advances for a few milliseconds every ~20 ms, so Live
// keeps drawing and playing while it works. Each step is one bar read or one change in Live.

const RENDER_BUDGET_MS = 8;
let renderJob: Generator<void, any> | null = null;
const renderStatus = {
  running: false, phase: '', done: 0, total: 0,
  startedAt: 0, finishedAt: 0, result: null as unknown, error: '',
  // The longest Live went without a break from the render, and in which phase: one step can't
  // be split, so a slow one shows up here.
  slowestMs: 0, slowestPhase: '',
};

// A plan holds the populated bar caches. Commit cannot re-evaluate random patterns
// or pick up a new automation value in between displaying the grid and appending.
type Song = ReturnType<typeof planSections> & {
  groups: Group[];
  length: ReturnType<typeof cycleLength>;
  queries: ReturnType<typeof barCache>['query'][];
  code: string; routes: string;
};
type Take = Song & {
  target: RenderTarget; first: number; startBeat: number; layout: number[];
};
let previewState: PreviewState | undefined;
let previewTake: Take | undefined;
let nextPreviewId = 1;

function validateTarget(target: string): asserts target is RenderTarget {
  if (target !== 'both' && target !== 'session' && target !== 'arrangement') throw new Error('Choose session, arrangement or both');
}

function routeSignature(groups: Group[]) {
  return JSON.stringify([state.muted, state.targets, groups.map(({ id, path, name, parts }) =>
    [id, path, name, parts.map((p) => [p.name, p.channel])])]);
}

function songChanged(song: Song) {
  return state.error || compiling || state.appliedCode !== song.code || routeSignature(destinations()) !== song.routes;
}

function startPreview(target: string) {
  validateTarget(target);
  if (renderJob && previewState?.status !== 'loading') throw new Error('A render is already running');
  // Switching views on a finished preview keeps its MIDI. Refresh reads the
  // same target again and takes a fresh snapshot of the current controls.
  const frozen = previewState?.target !== target ? previewTake : undefined;
  previewTake = frozen; // keep it if another view is selected while checking Live
  previewState = { id: nextPreviewId++, target, status: 'loading' };
  try {
    if (compiling || state.error) throw new Error('Apply valid code before previewing');
    if (frozen && songChanged(frozen)) throw new Error('The song changed. Refresh the preview.');
    renderJob = frozen ? locateTake(frozen, target, true) : planTake(destinations(), state.form, target, true);
    sendState();
  } catch (e: any) { failPreview(String(e?.message ?? e)); }
}

function failPreview(message: string) {
  if (!previewState) return;
  const { id, target } = previewState;
  renderJob = null;
  previewTake = undefined;
  previewState = { id, target, status: 'error', message };
  sendState();
}

function invalidatePreview() {
  if (previewState && previewState.status !== 'error') failPreview('The song changed. Refresh the preview before appending.');
}

function cancelPreview() {
  if (!previewState) return;
  if (previewState.status === 'loading') renderJob = null;
  previewState = previewTake = undefined;
  sendState();
}

function finishPreview(take: Take) {
  const plan = summarizePlan(take.target, take.groups.map((g) => ({
    name: g.name, parts: partNames(g.parts), channel: g.parts[0].channel,
  })), take.scenes, take.sections, take.first + 1, take.startBeat / BEATS_PER_CYCLE + 1,
  take.length.cycles, take.length.repeats);
  renderJob = null;
  previewTake = take;
  previewState = { id: previewState!.id, target: take.target, status: 'ready', plan };
  sendState();
}

function confirmPreview(id: number) {
  if (renderJob || previewState?.status !== 'ready' || previewState.id !== id || !previewTake) {
    throw new Error('Expired preview. Check the current preview before appending.');
  }
  const take = previewTake;
  // Consume this token before invoking Live. A second click cannot append twice.
  beginRender(commitTake(take));
}

function* commitTake(take: Take) {
  renderPhase('rechecking destinations', take.groups.length);
  const layout: number[] = [];
  const start = yield* preflight(take.groups, take.target, take.length.cycles * BEATS_PER_CYCLE, BEATS_PER_CYCLE, layout);
  if (songChanged(take) ||
      (take.target !== 'arrangement' && sceneCount() !== take.first) ||
      start !== take.startBeat || layout.length !== take.layout.length || layout.some((n, i) => n !== take.layout[i])) {
    throw new Error('The song or destination changed. Preview it again.');
  }
  return yield* writeTake(take);
}

function renderPhase(phase: string, total: number) {
  renderStatus.phase = phase;
  renderStatus.done = 0;
  renderStatus.total = total;
  outlet(OUT_UI, 'notice', enc(`Rendering: ${phase}…`));
}

function beginRender(job: Generator<void, any>) {
  previewState = previewTake = undefined;
  Object.assign(renderStatus, { running: true, phase: 'starting', startedAt: Date.now(), finishedAt: 0, result: null, error: '', slowestMs: 0, slowestPhase: '' });
  renderJob = job;
  sendState();
}

/** Direct append for the CLI and MCP. Preview uses the very same planner and writer. */
function startRender(target: RenderTarget = 'both') {
  validateTarget(target);
  if (renderJob) throw new Error('A render is already running');
  if (compiling || state.error) throw new Error('Apply valid code before rendering');
  const groups = destinations();
  beginRender(renderSteps(groups, state.form, target));
  return { started: true, target, bars: state.form?.cycles, tracks: groups.map((g) => g.name) };
}

/** Advance the render for up to RENDER_BUDGET_MS. Called from tick(). */
function runRender() {
  if (!renderJob) return;
  const preview = previewState?.status === 'loading';
  const start = Date.now();
  const until = start + RENDER_BUDGET_MS;
  const phase = renderStatus.phase;
  try {
    while (Date.now() < until) {
      const r = renderJob.next();
      if (r.done) {
        if (preview) finishPreview(r.value);
        else finishRender(r.value, '');
        break;
      }
    }
  } catch (e: any) {
    if (preview) return failPreview(String(e?.message ?? e));
    const partial = renderStatus.phase.startsWith('appending') ? ' Check for a partial take before retrying.' : '';
    finishRender(null, String(e?.message ?? e) + partial);
  }
  if (preview) return; // A preview must not change a previous remote render's result.
  const took = Date.now() - start;
  if (took > renderStatus.slowestMs) { renderStatus.slowestMs = took; renderStatus.slowestPhase = phase; }
}

function finishRender(result: any, error: string) {
  renderJob = null;
  Object.assign(renderStatus, { running: false, phase: error ? 'failed' : 'done', finishedAt: Date.now(), result, error });
  const secs = ((renderStatus.finishedAt - renderStatus.startedAt) / 1000).toFixed(1);
  const msg = error ? `Render failed: ${error}` : `${result.message} (${secs} s)`;
  sendState();
  log('render', msg);
  outlet(OUT_UI, 'notice', enc(msg));
}

/** Each call appends a new take. A partial failure never triggers cleanup by name or position. */
function* renderSteps(groups: Group[], form: Form | undefined, target: RenderTarget): Generator<void, any> {
  const take = yield* planTake(groups, form, target, false);
  return yield* writeTake(take);
}

function* planTake(groups: Group[], form: Form | undefined, target: RenderTarget, preview: boolean): Generator<void, Take> {
  const code = state.appliedCode, routes = routeSignature(groups);
  // Read every bar once (planning asks for the same bars many times).
  const caches = groups.map(({ parts }) => barCache((from: number, to: number) =>
    parts.flatMap((p) => queryEvents(p.pattern, from, to, { channel: p.channel, throwOnError: true }))));
  const queries = caches.map((c) => c.query);
  if (form && (!Number.isSafeInteger(form.cycles) || form.cycles < 1 || form.cycles > 4096 ||
      form.boundaries.some((b) => !Number.isSafeInteger(b) || b < 0 || b > form.cycles))) {
    throw new Error('Use whole bars and at most 4096 bars per song');
  }
  const readBars = form ? form.cycles : 128; // cycleLength looks this far for a repeat
  if (!preview) renderPhase('reading the song', readBars * caches.length);
  for (let b = 0; b < readBars; b++) {
    for (const c of caches) { c.bar(b); if (!preview) renderStatus.done++; yield; }
  }
  const length = form ? { cycles: form.cycles, repeats: true } : cycleLength(queries);
  const cycles = length.cycles;
  const { sections, scenes } = planSections(queries, cycles, form?.boundaries);
  yield;

  if (!sections.some((s) => s.loops.some(Boolean))) throw new Error('No MIDI notes to render. Check notes and drum mappings.');
  return yield* locateTake({ groups, queries, length, sections, scenes, code, routes }, target, preview);
}

function* locateTake(song: Song, target: RenderTarget, preview: boolean): Generator<void, Take> {
  if (!preview) renderPhase('checking tracks', song.groups.length);
  const layout: number[] = [];
  const startBeat = yield* preflight(song.groups, target, song.length.cycles * BEATS_PER_CYCLE, BEATS_PER_CYCLE, preview ? layout : undefined);
  const first = target === 'arrangement' ? 0 : sceneCount();
  return { ...song, target, startBeat, first, layout };
}

function* writeTake(take: Take) {
  const { groups, target, queries, length, sections, scenes, startBeat, first } = take;
  const { cycles } = length;
  const offset = startBeat / BEATS_PER_CYCLE;
  const range = (s: { start: number; end: number }) => barRange([offset + s.start, offset + s.end]);
  const made: unknown[] = [];
  if (target !== 'arrangement') {
    renderPhase('appending scenes', scenes.length);
    for (const [i, sc] of scenes.entries()) {
      const row = first + i;
      const plays = sc.plays.map(([start, end]) => range({ start, end }));
      const scene = appendScene(row, `bars ${plays.join(', ')}`);
      yield;
      const clips: string[] = [];
      for (const [g, group] of groups.entries()) {
        const loop = sc.loops[g];
        if (!loop) continue;
        const notes = clipNotes(queries[g], sc.start, loop);
        appendSessionClip(group, row, scene, `${partNames(group.parts)} ${range(sc)}`, notes, loop * BEATS_PER_CYCLE);
        clips.push(`${group.name}: ${loop} bar${loop > 1 ? 's' : ''} (${notes.length} notes)`);
        yield;
      }
      made.push({ scene: row + 1, plays, clips });
      renderStatus.done++;
    }
  }
  const order = made.length ? sections.map((s) => ({ bars: range(s), scene: first + s.scene + 1 })) : [];

  let arrangementClips = 0;
  if (target !== 'session') {
    renderPhase('appending to Arrangement', groups.length * sections.length);
    for (const [g, group] of groups.entries()) {
      for (const s of sections) {
        renderStatus.done++;
        if (!s.loops[g]) continue;
        const bars = s.end - s.start;
        appendArrangementClip(group, startBeat + s.start * BEATS_PER_CYCLE, bars * BEATS_PER_CYCLE,
          `${partNames(group.parts)} ${range(s)}`, clipNotes(queries[g], s.start, bars));
        arrangementClips++;
        yield;
      }
    }
  }

  const locations = [];
  if (made.length) locations.push(`Session ${barRange([first, first + made.length])}`);
  if (arrangementClips) locations.push(`Arrangement bars ${barRange([offset, offset + cycles])}`);
  const message = `Appended to ${locations.join(' and ')}${length.repeats ? '' : ' (first 64 bars)'}`;
  return {
    message, target, bars: cycles, repeats: length.repeats, scenes: made, order, replacedScenes: false,
    arrangement: { clips: arrangementClips, replaced: 0, startBar: arrangementClips ? offset + 1 : null, startBeat: arrangementClips ? startBeat : null },
  };
}

// ---- Control from the UI ----

function statusData() {
  return {
    build: __BUILD_ID__, routeIssues, armed: armedTargets(),
    playing: state.playing, tempo: state.tempo, tick: state.nowTick, error: state.error, track: state.trackName,
    parts: currentParts().map((p) => ({ name: p.name, channel: p.channel })), targets: state.targets, muted: state.muted,
    midiPort: state.midiPort, nodeStatus: state.nodeStatus,
    portOn: state.portOn, remote: state.remote, restored: state.restored, clips: state.clips, portError: state.portError,
    devicePath: String((globalThis as any).__devicePath ?? ""), uiUrl: state.uiUrl, stats,
    pending: !!state.next, bars: state.form?.cycles, sliders: state.sliders, renderMode: 'append', render: renderStatus,
  };
}

/**
 * Find this device's track (for the registry and Render) and load the UI. live.thisdevice can
 * fire before Live's API answers, so this is retried from tick() until it succeeds.
 */
function setup(): boolean {
  if (!state.trackPath) {
    try {
      const track = new LiveAPI('this_device canonical_parent');
      const path = String(track.unquotedpath ?? track.path).replace(/^"|"$/g, '');
      if (path.startsWith('live_set')) {
        state.trackPath = path;
        state.trackName = nameOf(track);
        sendInfo();
      }
    } catch { /* Live API not ready yet */ }
  }
  if (!state.uiUrl) {
    // Load the UI into both web views, from next to this device.
    // Max paths look like "Macintosh HD:/Users/...": drop the volume name to get a POSIX path.
    const dir = String((globalThis as any).__devicePath ?? '').replace(/^[^:/]+:(?=\/)/, '').replace(/[^/]*$/, '');
    if (dir) {
      const url = (mode: string) => 'file://' + encodeURI(dir + 'ui.html') + '?mode=' + mode;
      state.uiUrl = url('strip');
      outlet(OUT_CTL, 'strip', 'read', url('strip'));
      outlet(OUT_CTL, 'editor', 'read', url('editor'));
    }
  }
  return !!state.trackPath && !!state.uiUrl;
}

let initStarted = false;
let pendingRestore: string | undefined;

function init() {
  initStarted = true;
  state.trackPath = '';
  state.uiUrl = '';
  if (!setup()) log('init: Live API not ready, retrying');
  // Live restores the pattr while the device loads: give it a moment, then read it.
  if (!state.loaded) {
    new (globalThis as any).Task(() => {
      const had = loadSaved() || (pendingRestore && restore(pendingRestore));
      pendingRestore = undefined;
      state.loaded = true;
      if (!had && !state.code) setCode(DEFAULT_CODE, { quiet: true });
      else if (!compiling) save();
    }).schedule(300);
  }
  sendState();
}

// ---- Remote control (control-server.mjs in the node.script) ----
// Requests arrive from node.script as `portstatus ctlpart <id> <i> <n> <chunk>` (its outlet goes
// through `prepend portstatus`); answers go back as `ctlreply <id> <i> <n> <chunk>`. Only these
// commands can be run remotely, and only while Remote is on. Remote can only be switched in the UI.

/** Debug commands, only in `--dev` builds (they poke at internals): `debug <name> ...`. */
const debugCommands: Record<string, (...a: any[]) => unknown> = {
  // Read the state pattr (decoded), without changing it.
  pattrget: () => {
    const v = (globalThis as any).__patcher?.getnamed('strudelstate')?.getvalueof();
    const a = Array.isArray(v) ? v.map(String) : String(v ?? '').split(',');
    let decoded: unknown = a;
    try { decoded = JSON.parse(dec(a[1])); } catch { /* raw */ }
    return { decoded, lastSavedMatches: a[1] === lastSaved, loaded: state.loaded };
  },
  // Forward a message to the port's node.script (e.g. `debug nodecmd script start`).
  nodecmd: (...a: unknown[]) => { outlet(OUT_CTL, 'node', ...a); return 'sent'; },
  // The objects and connections Max actually built in this device.
  patch: () => {
    const p = (globalThis as any).__patcher;
    const boxes: unknown[] = [];
    for (let o = p?.firstobject; o; o = o.nextobject) {
      let outs: unknown[] = [];
      try { outs = (o.patchcords?.outputs ?? []).map((c: any) => [c.srcoutlet, c.dstobject?.boxtext ?? c.dstobject?.maxclass, c.dstinlet]); } catch { /* old Max */ }
      boxes.push([o.maxclass, o.boxtext ?? '', outs]);
    }
    return boxes;
  },
  // Send one note through the local chain right now.
  testnote: (pitch = 60) => {
    emit(true, Number(pitch), 100, 1, state.nowTick);
    emit(true, Number(pitch), 0, 1, state.nowTick + PPQ);
    return 'sent';
  },
};

const remoteCommands: Record<string, (...a: any[]) => unknown> = {
  status: () => statusData(),
  code: async (code: unknown) => {
    const r = await setCode(String(code));
    if (!r.ok) throw new Error(r.error);
    return r;
  },
  assign: (part: unknown, to: unknown) => assign(String(part), resolveTarget(to)),
  mute: (part: unknown, on?: unknown) => toggleMute(String(part), on === undefined ? undefined : (on === true || Number(on) === 1 ? 1 : 0)),
  tracks: () => { refreshTracks(); sendState(); return { here: state.trackName, tracks: state.tracks }; },
  render: (target?: RenderTarget) => startRender(target),
};
if (__DEV__) {
  remoteCommands.debug = (name: unknown, ...a: unknown[]) => {
    const fn = Object.hasOwn(debugCommands, String(name)) && debugCommands[String(name)];
    if (!fn) throw new Error(`Unknown debug command "${name}" (${Object.keys(debugCommands).join(', ')})`);
    return fn(...a);
  };
}

const requests = new CodeAssembler();

function answer(id: string, body: unknown) {
  for (const part of codeParts(enc(body), id)) outlet(OUT_CTL, 'node', 'ctlreply', ...part);
}

async function runRemote(id: string, encoded: string) {
  try {
    const { command, args } = JSON.parse(dec(encoded));
    if (!state.remote) {
      throw new Error(`Remote control is off: turn on Remote in the Strudel4Live device on track "${state.trackName}" (Setup tab)`);
    }
    const fn = typeof command === 'string' && Object.hasOwn(remoteCommands, command) && remoteCommands[command];
    if (!fn) throw new Error(`Unknown command "${command}" (commands: ${Object.keys(remoteCommands).join(', ')})`);
    answer(id, { result: (await fn(...(Array.isArray(args) ? args : []))) ?? null });
  } catch (e: any) {
    answer(id, { error: String(e?.message ?? e) });
  }
}

/** Tell node.script what to write in the device registry. */
function sendInfo() {
  if (!state.nodeReady) return; // node.script drops inlet messages until loadend
  outlet(OUT_CTL, 'node', 'info', enc({
    track: state.trackName, trackPath: state.trackPath, remote: state.remote,
    parts: currentParts().map((p) => p.name),
  }));
}

/** Messages from the device's own patcher: the transport, the UI, the state pattr, node.script. */
const editorCode = new CodeAssembler();
const handlers: Record<string, (...a: any[]) => void> = {
  init,
  tick,
  // Max dispatches a plain "slider" directly to Strudel's global slider().
  s4ldial: onSlider,
  // A saved pattr can arrive before live.thisdevice. Track IDs can't be resolved yet.
  strudel: (s: string) => {
    if (!initStarted) pendingRestore = String(s);
    else {
      pendingRestore = undefined;
      restore(String(s));
    }
  },
  // node.script's own status outlet (running, errors, ...).
  nodestatus: (...a: unknown[]) => {
    state.nodeStatus = a.join(' ');
    log('node.script:', state.nodeStatus);
    if (a[0] === 'start' || a[0] === 'loadstart' || a[0] === 'stop') {
      state.nodeReady = false;
      routingRevision++;
      state.midiPort = '';
      sendState();
    }
    if (a[0] === 'loadend' && a[1] === 'success') {
      state.nodeReady = true;
      setPort(state.portOn);
      sendInfo();
    }
  },
  // From the port's node.script (its outlet goes through `prepend portstatus`):
  // port open <name> | closed | error <text>, or ctlpart <id> <i> <n> <chunk> (a remote command).
  portstatus: (...args: unknown[]) => {
    if (args[0] === 'ctlpart') {
      const [id, index, count, chunk] = args.slice(1);
      const all = requests.add(id, index, count, chunk);
      if (all !== null) runRemote(String(id), all);
      return;
    }
    if (args[0] === 'port') { state.nodeReady = true; args.shift(); }
    const [what, ...rest] = args.map(String);
    routingRevision++;
    state.midiPort = what === 'open' ? rest.join(' ') : '';
    state.portError = what === 'error' ? rest.join(' ') : '';
    if (state.portError) log('MIDI port:', state.portError);
    if (what === 'open') {
      if (!state.portOn) setPort(false); // the script opens the port when it starts
      else {
        // node.script can restart independently while the V8 engine survives.
        for (const id of Object.values(state.targets)) {
          const hint = ownedInput(id);
          if (hint && hint.port !== state.midiPort) reconnect.set(id, hint);
        }
        applyRouting(state.parts);
      }
      sendInfo(); // the script is running now, so this reaches the registry
    }
    sendState();
  },
  ui: (what: string, arg?: unknown, arg2?: unknown, count?: unknown, chunk?: unknown) => {
    if (what === 'ready') { try { refreshTracks(); } catch { /* Live API not ready */ } sendState(); sendRoll(); }
    else if (what === 'code') setCode(dec(arg));
    else if (what === 'codepart') {
      const source = editorCode.add(arg, arg2, count, chunk);
      if (source !== null) setCode(dec(source));
    }
    else if (what === 'preview') notify(() => startPreview(String(arg)));
    else if (what === 'confirm') notify(() => confirmPreview(Number(arg)));
    else if (what === 'cancel') cancelPreview();
    else if (what === 'render') notify(() => startRender(arg as RenderTarget | undefined));
    else if (what === 'assign') notify(() => assign(dec(arg), Number(arg2)));
    else if (what === 'mute') notify(() => toggleMute(dec(arg)));
    else if (what === 'tracks') { refreshTracks(); sendState(); }
    else if (what === 'port') { setPort(Number(arg) === 1); save(); sendState(); }
    else if (what === 'clips') setClips(Number(arg) === 1);
    else if (what === 'remote') { state.remote = Number(arg) === 1; sendState(); sendInfo(); }
    else if (what === 'edit') outlet(OUT_CTL, 'open');
  },
};

// Max calls these by message name.
function anything(this: any, ...args: unknown[]) {
  const name = String((globalThis as any).messagename ?? '');
  // An uninitialized Live blob pattr outputs an integer zero on insertion.
  if (name === 'msg_int' && args[0] === 0) return;
  if (!(globalThis as any).__patcher) { try { (globalThis as any).__patcher = this.patcher; } catch { /* */ } }
  const h = handlers[name];
  if (!h) return log('unknown message', name);
  try {
    const r: any = h(...args);
    if (r && typeof r.catch === 'function') r.catch((e: any) => log(name, e?.message ?? e));
  } catch (e: any) { log(name, e?.message ?? e); }
}

(globalThis as any).__strudel = { anything, handlers };
