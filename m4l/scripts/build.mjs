// Build the Strudel4Live Max for Live device into a versioned folder under m4l/dist/:
//   Strudel4Live.amxd  the device: code (pop-out editor), plays on its track and on a virtual
//                      MIDI port (one channel per part), Render to clip
//   strudel-device.js  v8 engine (bundled Strudel)
//   strudel-port.mjs   Node for Max script for the MIDI port and remote control
//                      (+ control-server.mjs, chunks.mjs and the node_modules it needs)
//   ui.html            the device UI (strip + editor window), one self-contained file
// With --install, copies the folder into Live's User Library.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stagePreview, packagePreview, writeNotices } from './package.mjs';
import { Patcher, writeAmxd } from './amxd.mjs';

// --dev: Max reloads the scripts whenever they change (handy while developing; resets device state).
const DEV = process.argv.includes("--dev");
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
// Identify local edits too, including in a source ZIP without Git metadata.
const hash = createHash('sha256');
const sources = ['package.json', 'package-lock.json', 'tsconfig.json', 'm4l/tsconfig.json', 'examples/afterimage.strudel'];
for (const dir of ['src', 'm4l/engine', 'm4l/ui', 'm4l/node', 'm4l/scripts']) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    if (/\.(ts|mts|mjs|html)$/.test(name)) sources.push(dir + '/' + name);
  }
}
for (const file of sources) hash.update(file).update('\0').update(readFileSync(join(root, file))).update('\0');
const buildId = 'v' + version + '-' + hash.digest('hex').slice(0, 8) + (DEV ? '-dev' : '');
const folder = 'Strudel4Live-' + buildId;
const custom = process.argv.indexOf('--out');
if (custom !== -1 && !process.argv[custom + 1]) throw new Error('Missing --out directory');
if (process.argv.includes('--package') && (DEV || process.argv.includes('--install'))) throw new Error('Package a release build separately');
const stage = process.argv.includes('--package') ? stagePreview(root) : null;
const out = join(stage ?? (custom !== -1 ? process.argv[custom + 1] : join(root, 'm4l/dist', folder)), 'Strudel4Live');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'BUILD.txt'), 'Strudel4Live ' + buildId + '\nThe eight hex digits are a source and configuration fingerprint. Use SHA-256 to compare archives.\n');

// ---- v8 engines ----

/** Max calls global functions by message name; forward them to what the entry put on __strudel. */
const forward = (names) => names.map((n) =>
  `function ${n}(){ if(!globalThis.__devicePath){ try { globalThis.__devicePath = String(this.patcher.filepath); } catch (e) {} } return globalThis.__strudel.${n}.apply(this, arguments); }`,
).join('\n');

const v8Bundle = (entry, outfile, outlets, names) => build({
  entryPoints: [join(root, entry)],
  metafile: true, absWorkingDir: root,
  bundle: true, format: 'iife', platform: 'neutral', target: 'es2022',
  mainFields: ['module', 'main'], conditions: ['import', 'default'],
  outfile: join(out, outfile),
  banner: { js: `autowatch = ${DEV ? 1 : 0}; inlets = 1; outlets = ${outlets};` },
  footer: { js: forward(names) },
  define: { __DEV__: String(DEV), __BUILD_ID__: JSON.stringify(buildId) },
  logLevel: 'warning',
});

const engine = await v8Bundle('m4l/engine/device.ts', 'strudel-device.js', 5, ['anything']);

// ---- UI: one self-contained HTML file ----

const ui = await build({
  metafile: true, absWorkingDir: root,
  entryPoints: [join(root, 'm4l/ui/main.ts')],
  define: { __AFTERIMAGE__: JSON.stringify(readFileSync(join(root, 'examples/afterimage.strudel'), 'utf8')) },
  bundle: true, format: 'iife', target: 'es2022', minify: true, write: false, logLevel: 'warning',
});
const js = ui.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = readFileSync(join(root, 'm4l/ui/index.html'), 'utf8')
  .replaceAll('__BUILD_ID__', buildId).replace('/*__BUNDLE__*/', () => js);
writeFileSync(join(out, 'ui.html'), html);

// ---- Patchers ----

/**
 * The note-timing chain, shared by both devices. Input: `ev pitch vel channel atTick` and `clear`.
 * At the moment each event arrives it reads Live's transport (ticks, tempo) and turns the event's
 * absolute tick into a `pipe` delay, so timing doesn't depend on when the JavaScript ran.
 */
function timingChain(p, src, srcOutlet, x, y, sink) {
  const route = p.obj('route ev clear', { x, y, outlets: 3 });
  const unpack = p.obj('unpack 0 0 0 0.', { x, y: y + 30, outlets: 4 });
  const trig = p.obj('t f b', { x: x + 200, y: y + 60, outlets: 2 });
  const tp = p.obj('transport', { x: x + 260, y: y + 90, inlets: 2, outlets: 9 });
  const expr = p.obj('expr ($f1 - $f2) * 60000. / ($f3 * 480.)', { x: x + 200, y: y + 130, inlets: 3 });
  const clamp = p.obj('maximum 0.', { x: x + 200, y: y + 160, inlets: 2 });
  const pipe = p.obj('pipe 0 0 0 0.', { x, y: y + 190, inlets: 4, outlets: 3 });
  p.connect(src, srcOutlet, route);
  p.connect(route, 0, unpack);
  p.connect(route, 1, pipe); // clear
  p.connect(unpack, 3, trig); // atTick
  p.connect(trig, 1, tp); // bang: read the transport first
  p.connect(tp, 7, expr, 1); // raw ticks now
  p.connect(tp, 4, expr, 2); // tempo
  p.connect(trig, 0, expr, 0); // then the event's tick
  p.connect(expr, 0, clamp);
  p.connect(clamp, 0, pipe, 3); // delay (ms)
  p.connect(unpack, 2, pipe, 2); // channel
  p.connect(unpack, 1, pipe, 1); // velocity
  p.connect(unpack, 0, pipe, 0); // pitch: triggers
  if (sink) {
    // Due notes go to another object (the port's node.script) as `note pitch vel channel`.
    const pack3 = p.obj('pack 0 0 0', { x, y: y + 220, inlets: 3 });
    const prep = p.obj('prepend note', { x, y: y + 250 });
    p.connect(pipe, 2, pack3, 2);
    p.connect(pipe, 1, pack3, 1);
    p.connect(pipe, 0, pack3, 0);
    p.connect(pack3, 0, prep);
    p.connect(prep, 0, sink);
    return;
  }
  const pack = p.obj('pack 0 0', { x, y: y + 220, inlets: 2 });
  const fmt = p.obj('midiformat', { x, y: y + 250, inlets: 7 });
  const mout = p.obj('midiout', { x, y: y + 280, outlets: 0 });
  p.connect(pipe, 2, fmt, 6); // channel first
  p.connect(pipe, 1, pack, 1);
  p.connect(pipe, 0, pack, 0);
  p.connect(pack, 0, fmt, 0);
  p.connect(fmt, 0, mout);
}

/** Pass incoming MIDI (keyboard, clips) straight through. */
function passThrough(p) {
  const midiin = p.obj('midiin', { x: 20, y: 20 });
  const midiout = p.obj('midiout', { x: 20, y: 50, outlets: 0 });
  p.connect(midiin, 0, midiout);
}

/** Eight stable automation lanes, named independently of the user's current code. */
function nativeSliders(p, v8, left) {
  const slots = [1, 2, 3, 4, 5, 6, 7, 8];
  const route = p.obj('route ' + slots.map(n => 's' + n).join(' '), { x: 20, y: 690, w: 810, outlets: 9 });
  p.connect(v8, 3, route); // sN active 0/1, sN set <normalized>
  p.box('live.comment', {
    text: 'v' + version + '  ·  slider() order', textjustification: 1, suppressinlet: 1,
    numinlets: 0, numoutlets: 0, presentation: 1, presentation_rect: [left + 2, 4, 180, 18],
  }, { x: 20, y: 660, w: 180 });
  for (const slot of slots) {
    const i = slot - 1;
    const x = 20 + i * 110;
    const name = 'Slider ' + slot;
    const short = 'S' + slot;
    const dial = p.box('live.dial', {
      varname: 'slider' + slot, numinlets: 1, numoutlets: 2, outlettype: ['', 'float'],
      annotation: `Controls slider() number ${slot} in source order. The editor shows the assigned name and range.`,
      presentation: 1, presentation_rect: [left + 2 + (i % 4) * 45, 27 + Math.floor(i / 4) * 68, 44, 54],
      active: 0, parameter_enable: 1, parameter_mappable: 1,
      saved_attribute_attributes: {
        valueof: {
          parameter_longname: name, parameter_shortname: short, parameter_linknames: 0,
          parameter_type: 0, parameter_invisible: 0, parameter_order: slot,
          parameter_mmin: 0, parameter_mmax: 1, parameter_exponent: 1, parameter_steps: 0,
          parameter_unitstyle: 1, parameter_initial: [0], parameter_initial_enable: 1,
          parameter_speedlim: 20, parameter_defer: 1,
        },
      },
    }, { x, y: 730, w: 44, h: 54 });
    p.parameters[dial] = [name, short, 0];
    const prepend = p.obj('prepend s4ldial ' + slot, { x, y: 800, w: 104 });
    p.connect(route, i, dial);
    p.connect(dial, 1, prepend); // right outlet is always a normalized float
    p.connect(prepend, 0, v8);
  }
}

// Main device.
{
  const W = 540;
  const width = W + 184;
  const p = new Patcher({ title: 'Strudel4Live', presentation: true, width, devicewidth: width });
  passThrough(p);
  const v8 = p.obj('v8 strudel-device.js', { x: 300, y: 200, inlets: 1, outlets: 5, varname: 'strudel' });
  // The device's state (code, settings) lives in the Live set through a pattr in Parameter Mode
  // (blob type: stored, not automatable). It plays the value back when the set loads.
  const pattr = p.obj('pattr strudelstate', {
    x: 300, y: 600, inlets: 1, outlets: 3, varname: 'strudelstate',
    // For object boxes (unlike live.* UI objects) Max reads Parameter Mode from here.
    saved_object_attributes: { parameter_enable: 1, parameter_mappable: 0 },
    saved_attribute_attributes: {
      valueof: { parameter_longname: 'Strudel State', parameter_shortname: 'State', parameter_type: 3, parameter_invisible: 1 },
    },
  });
  p.parameters[pattr] = ['Strudel State', 'State', 0];
  p.connect(pattr, 0, v8);
  // Startup: init the engine, start the transport poll.
  const thisdev = p.obj('live.thisdevice', { x: 300, y: 20, outlets: 3 });
  const onload = p.obj('t b b', { x: 300, y: 50, outlets: 2 });
  const initMsg = p.box('message', { text: 'init', numinlets: 2, numoutlets: 1 }, { x: 300, y: 80, w: 40 });
  const one = p.box('message', { text: '1', numinlets: 2, numoutlets: 1 }, { x: 380, y: 80, w: 30 });
  const metro = p.obj('metro 20', { x: 380, y: 110, inlets: 2 });
  const tp = p.obj('transport', { x: 380, y: 140, inlets: 2, outlets: 9 });
  const pack = p.obj('pack 0. 0. 0', { x: 380, y: 170, inlets: 3 });
  const prep = p.obj('prepend tick', { x: 380, y: 200 });
  p.connect(thisdev, 0, onload);
  p.connect(onload, 1, one);
  p.connect(onload, 0, initMsg);
  p.connect(initMsg, 0, v8);
  p.connect(one, 0, metro);
  p.connect(metro, 0, tp);
  p.connect(tp, 7, pack, 1); // ticks (fires first)
  p.connect(tp, 6, pack, 2); // playing
  p.connect(tp, 4, pack, 0); // tempo (fires last: hot)
  p.connect(pack, 0, prep);
  p.connect(prep, 0, v8);

  // Outlet 0: notes on this track.
  timingChain(p, v8, 0, 20, 300);
  // Outlet 1: every part on its own channel, out of a virtual MIDI port ("Strudel4Live"):
  // a second timing chain hands each note to node.script at the moment it's due.
  const node = p.obj(`node.script strudel-port.mjs @autostart 1 @watch ${DEV ? 1 : 0}`, { x: 1100, y: 560, outlets: 2 });
  timingChain(p, v8, 1, 1100, 300, node);
  const portStatus = p.obj('prepend portstatus', { x: 1100, y: 600 });
  p.connect(portStatus, 0, v8);
  const nodeStatus = p.obj('prepend nodestatus', { x: 1250, y: 600 });
  p.connect(node, 1, nodeStatus);
  p.connect(nodeStatus, 0, v8);
  // Outlet 4: device control. (Remote control goes through node.script's control server.)
  const route = p.obj('route strip editor open node pattr', { x: 560, y: 260, outlets: 6 });
  p.connect(v8, 4, route);
  p.connect(route, 3, node); // enable / name for the MIDI port, remote-control replies
  p.connect(route, 4, pattr); // save state, or bang to play it back

  // Device strip: the web view is on the left, native Live controls on the right.
  const strip = p.box('jweb', { numinlets: 1, numoutlets: 1, presentation: 1, presentation_rect: [0, 0, W, 169] }, { x: 0, y: 0, w: W, h: 169 });
  p.connect(route, 0, strip);
  p.connect(v8, 2, strip);
  const uiRoute = p.obj('route ui', { x: 760, y: 220, outlets: 2 });
  const uiPrep = p.obj('prepend ui', { x: 760, y: 250 });
  p.connect(strip, 0, uiRoute);
  p.connect(uiRoute, 0, uiPrep);
  p.connect(uiPrep, 0, v8);

  // Pop-out editor window: a subpatcher holding a big web view, opened with pcontrol.
  const sub = {
    patcher: {
      fileversion: 1, classnamespace: 'box', rect: [120, 120, 900, 640], openinpresentation: 1,
      toolbarvisible: 0, statusbarvisible: 0, title: 'Strudel4Live ' + buildId, default_fontsize: 10, default_fontname: 'Arial',
      boxes: [
        { box: { id: 'obj-1', maxclass: 'inlet', numinlets: 0, numoutlets: 1, patching_rect: [20, 20, 30, 30] } },
        { box: { id: 'obj-2', maxclass: 'jweb', numinlets: 1, numoutlets: 1, patching_rect: [20, 60, 900, 640], presentation: 1, presentation_rect: [0, 0, 900, 640] } },
        { box: { id: 'obj-3', maxclass: 'outlet', numinlets: 1, numoutlets: 0, patching_rect: [20, 720, 30, 30] } },
        // `window ...` messages go to the window itself, everything else to the web view.
        { box: { id: 'obj-4', maxclass: 'newobj', text: 'route window', numinlets: 2, numoutlets: 2, patching_rect: [200, 20, 80, 22] } },
        { box: { id: 'obj-5', maxclass: 'newobj', text: 'prepend window', numinlets: 1, numoutlets: 1, patching_rect: [200, 40, 90, 22] } },
        { box: { id: 'obj-6', maxclass: 'newobj', text: 'thispatcher', numinlets: 1, numoutlets: 2, patching_rect: [300, 40, 70, 22] } },
      ],
      lines: [
        { patchline: { source: ['obj-1', 0], destination: ['obj-4', 0] } },
        { patchline: { source: ['obj-4', 0], destination: ['obj-5', 0] } },
        { patchline: { source: ['obj-5', 0], destination: ['obj-6', 0] } },
        { patchline: { source: ['obj-4', 1], destination: ['obj-2', 0] } },
        { patchline: { source: ['obj-2', 0], destination: ['obj-3', 0] } },
      ],
    },
  };
  const editor = p.obj('p editor', { x: 760, y: 300, inlets: 1, outlets: 1, patcher: sub.patcher });
  const pcontrol = p.obj('pcontrol', { x: 860, y: 270 });
  const openMsg = p.box('message', { text: 'open', numinlets: 2, numoutlets: 1 }, { x: 860, y: 240, w: 40 });
  // Before opening: a floating window (stays over Live) without the zoom button, at the web
  // view's size. As a normal window it opened full screen when Live was full screen, with the
  // web view in a corner.
  const openFirst = p.obj('t b b', { x: 860, y: 180, outlets: 2 });
  const windowMsg = p.box('message', {
    text: 'window flags float, window flags nozoom, window flags nogrow, window size 120 120 1020 760, window exec',
    numinlets: 2, numoutlets: 1,
  }, { x: 960, y: 210, w: 300 });
  p.connect(route, 2, openFirst);
  p.connect(openFirst, 1, windowMsg);
  p.connect(windowMsg, 0, editor);
  p.connect(openFirst, 0, openMsg);
  p.connect(openMsg, 0, pcontrol);
  p.connect(pcontrol, 0, editor);
  p.connect(route, 1, editor);
  p.connect(v8, 2, editor);
  nativeSliders(p, v8, W); // keep the original parameter object IDs

  // Clipboard text travels only between this editor and its node.script.
  // Keep the replies away from portstatus, the strip, pattr and Remote.
  const clipboard = p.obj('route s4lclip', { x: 760, y: 350, outlets: 2 });
  const request = p.obj('prepend s4lclip', { x: 760, y: 380 });
  const replies = p.obj('route s4lclipreply', { x: 910, y: 560, outlets: 2 });
  const reply = p.obj('prepend s4lclipreply', { x: 910, y: 600 });
  p.connect(editor, 0, clipboard);
  p.connect(clipboard, 0, request);
  p.connect(request, 0, node);
  p.connect(clipboard, 1, uiRoute);
  p.connect(node, 0, replies);
  p.connect(replies, 0, reply);
  p.connect(reply, 0, editor);
  p.connect(replies, 1, portStatus);

  writeAmxd(join(out, 'Strudel4Live.amxd'), p);
}


// ---- Node for Max script for the MIDI port, with just the runtime files it needs ----

for (const f of ['strudel-port.mjs', 'control-server.mjs', 'chunks.mjs', 'clipboard.mjs']) cpSync(join(root, 'm4l/node', f), join(out, f));
const nm = join(out, 'node_modules');
const midiPkg = join(root, 'node_modules/@julusian/midi');
for (const f of ['package.json', 'load-native.js', 'binding-options.js', 'dist', 'LICENSE']) {
  cpSync(join(midiPkg, f), join(nm, '@julusian/midi', f), { recursive: true });
}
const architectures = ['midi-darwin-arm64', 'midi-darwin-x64'];
if (process.platform === 'win32' && !stage) architectures.push('midi-win32-x64');
for (const arch of architectures) {
  cpSync(join(midiPkg, 'prebuilds', arch), join(nm, '@julusian/midi/prebuilds', arch), { recursive: true });
}
for (const dep of ['pkg-prebuilds', 'tslib']) cpSync(join(root, 'node_modules', dep), join(nm, dep), { recursive: true });

writeNotices(root, out, [engine, ui]);
console.log('built', out);
if (stage) packagePreview(root, stage, folder);

if (process.argv.includes('--install')) {
  const dest = join(homedir(), 'Music/Ableton/User Library/Presets/MIDI Effects/Max MIDI Effect/Strudel4Live');
  mkdirSync(dest, { recursive: true });
  cpSync(out, dest, { recursive: true });
  console.log('installed', dest);
}
