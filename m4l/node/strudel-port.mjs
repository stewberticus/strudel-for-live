// Node for Max script inside the Strudel4Live device: a virtual MIDI port with one channel per part.
// The patcher times every note (transport-locked pipe) and sends it here at the moment it is due,
// so this only writes bytes. Instrument tracks pick a part with MIDI From: <port> -> Ch. N.
//
// It also hosts the device's remote control (control-server.mjs): commands from local tools are
// passed to the v8 engine as `ctlpart` chunks and its answers come back as `ctlreply` chunks.
//
// Messages in: note <pitch> <vel> <channel>, panic, enable <0|1>, name <port name>,
//              ctlreply <id> <index> <count> <chunk>, info <uri-encoded JSON>
// Messages out: port open|closed|error ..., ctlpart <id> <index> <count> <chunk>
// Errors go to ~/Library/Logs/strudel4live-port.log as well as the Max console, since a script that
// dies early in Live otherwise leaves no trace.
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CodeAssembler, codeParts } from './chunks.mjs';
import { remoteSwitch } from './control-server.mjs';
import { clipboardHandler } from './clipboard.mjs';

const LOG = join(homedir(), 'Library/Logs/strudel4live-port.log');
const log = (...a) => {
  try { appendFileSync(LOG, `${new Date().toISOString()} ${a.map(String).join(' ')}\n`); } catch { /* */ }
};
process.on('uncaughtException', (e) => log('uncaught', e?.stack ?? e));
process.on('unhandledRejection', (e) => log('unhandled', e?.stack ?? e));
log('start', process.version, process.platform, process.arch, import.meta.url);

const require = createRequire(import.meta.url);
let maxApi;
let midi;
try {
  maxApi = require('max-api');
} catch (e) {
  log('max-api', e?.stack ?? e);
  throw e;
}
try {
  midi = require('@julusian/midi');
} catch (e) {
  log('midi module', e?.stack ?? e);
  maxApi.outlet('port', 'error', `MIDI module failed to load: ${e?.message ?? e}`);
}

// Max runs each node.script in its own process. Independent instances must never
// publish the same input name to Live.
let portName = 'Strudel4Live ' + process.pid;
let out = null;
const sounding = new Set(); // "ch:pitch"

function open() {
  if (out || !midi) return;
  try {
    out = new midi.Output();
    out.openVirtualPort(portName);
    log('opened', portName);
    maxApi.outlet('port', 'open', portName);
  } catch (e) {
    out = null;
    log('open failed', e?.stack ?? e);
    maxApi.outlet('port', 'error', String(e?.message ?? e));
  }
}

function close() {
  if (!out) return;
  panic();
  out.closePort();
  out = null;
  maxApi.outlet('port', 'closed');
}

function panic() {
  if (!out) return;
  for (const key of sounding) {
    const [ch, pitch] = key.split(':').map(Number);
    out.sendMessage([0x80 | (ch - 1), pitch, 0]);
  }
  sounding.clear();
  for (let ch = 0; ch < 16; ch++) out.sendMessage([0xb0 | ch, 123, 0]); // all notes off
}

maxApi.addHandlers({
  s4lclip: clipboardHandler((...args) => maxApi.outlet('s4lclipreply', ...args)),
  note: (pitch, vel, ch) => {
    if (!out) return;
    ch = Math.min(16, Math.max(1, Math.round(ch)));
    const key = `${ch}:${pitch}`;
    if (vel > 0) {
      sounding.add(key);
      out.sendMessage([0x90 | (ch - 1), pitch, Math.min(127, vel)]);
    } else {
      sounding.delete(key);
      out.sendMessage([0x80 | (ch - 1), pitch, 0]);
    }
  },
  panic,
  enable: (on) => (Number(on) ? open() : close()),
  name: (...words) => {
    const next = words.join(' ').trim();
    if (!next || next === portName) return;
    const wasOpen = !!out;
    close();
    portName = next;
    if (wasOpen) open();
  },
  // The engine's answer to a forwarded command, in chunks.
  ctlreply: (id, index, count, chunk) => {
    const all = replies.add(id, index, count, chunk);
    if (all === null) return;
    const wait = pending.get(String(id));
    if (!wait) return;
    pending.delete(String(id));
    try {
      const r = JSON.parse(decodeURIComponent(all));
      if (r.error) wait.reject(new Error(r.error)); else wait.resolve(r.result);
    } catch (e) { wait.reject(new Error(`Bad reply from the device: ${e?.message ?? e}`)); }
  },
  // What the registry should say about this device (track, Remote on/off).
  info: (encoded) => {
    try { updateRemote(JSON.parse(decodeURIComponent(String(encoded)))); } catch (e) { log('info', e?.stack ?? e); }
  },
});

// ---- Remote control ----
const pending = new Map(); // request id -> { resolve, reject }
const replies = new CodeAssembler();
let nextId = 0;
const updateRemote = remoteSwitch({ forward, log });

/** Hand a command to the v8 engine; resolves with its result. One at a time (the server queues). */
function forward(command, args) {
  const id = `r${++nextId}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const payload = encodeURIComponent(JSON.stringify({ command, args }));
    for (const part of codeParts(payload, id)) maxApi.outlet('ctlpart', ...part);
  }).finally(() => pending.delete(id));
}

process.on('exit', (code) => {
  log('exit', code);
  try { updateRemote({ remote: false }); } catch { /* exiting */ }
  try { panic(); out?.closePort(); } catch { /* exiting */ }
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
open();
