// Write Max for Live device files (.amxd) from patcher JSON.
// Format (checked against Live's own unencrypted "Max MIDI Effect.amxd"):
//   "ampf" u32le(4) <type:4> "meta" u32le(4) u32le(0) "ptch" u32le(len) <patcher JSON + "\n\0">
import { writeFileSync } from 'node:fs';

const TYPES = { midi: 'mmmm', audio: 'aaaa', instrument: 'iiii' };
const AMXD_TYPE_CODES = { midi: 1835887981, audio: 1633771873, instrument: 1768515945 };

/** A tiny patcher builder: add boxes, connect outlets to inlets, serialize. */
export class Patcher {
  constructor({ title, width = 400, presentation = false, devicewidth = 0 } = {}) {
    this.title = title;
    this.width = width;
    this.presentation = presentation;
    this.devicewidth = devicewidth;
    this.boxes = [];
    this.lines = [];
    this.parameters = {};
    this.n = 0;
  }

  /** Add an object box. `text` is what you'd type into a Max object box. Returns its id. */
  obj(text, { x = 20, y = 20 + this.n * 28, w, inlets = 1, outlets = 1, ...extra } = {}) {
    const id = `obj-${++this.n}`;
    this.boxes.push({
      box: {
        id, maxclass: 'newobj', text,
        numinlets: inlets, numoutlets: outlets,
        patching_rect: [x, y, w ?? Math.max(40, text.length * 6.5 + 10), 22],
        ...extra,
      },
    });
    return id;
  }

  /** Add a box of any maxclass (jweb, message, comment, live.* ...). */
  box(maxclass, props = {}, { x = 20, y = 20 + this.n * 28, w = 100, h = 22 } = {}) {
    const id = `obj-${++this.n}`;
    this.boxes.push({ box: { id, maxclass, patching_rect: [x, y, w, h], ...props } });
    return id;
  }

  connect(src, outlet, dst, inlet = 0) {
    this.lines.push({ patchline: { source: [src, outlet], destination: [dst, inlet] } });
  }

  toJSON(type = 'midi') {
    return {
      patcher: {
        fileversion: 1,
        appversion: { major: 9, minor: 1, revision: 5, architecture: 'x64', modernui: 1 },
        classnamespace: 'box',
        rect: [100, 100, Math.max(600, this.width), 600],
        openrect: [0, 0, this.devicewidth, 169],
        openinpresentation: this.presentation ? 1 : 0,
        default_fontsize: 10,
        default_fontface: 0,
        default_fontname: 'Arial Bold',
        gridsize: [8, 8],
        devicewidth: this.devicewidth,
        title: this.title,
        boxes: this.boxes,
        lines: this.lines,
        parameters: this.parameters,
        dependency_cache: [],
        latency: 0,
        project: {
          version: 1, creationdate: 3590052786, modificationdate: 3590052786,
          viewrect: [0, 0, 300, 500], autoorganize: 1, hideprojectwindow: 1, showdependencies: 1,
          autolocalize: 0, contents: { patchers: {} }, layout: {}, searchpath: {}, detailsvisible: 0,
          amxdtype: AMXD_TYPE_CODES[type], readonly: 0, devpathtype: 0, devpath: '.', sortmode: 0, viewmode: 0,
        },
        autosave: 0,
      },
    };
  }
}

export function writeAmxd(path, patcher, type = 'midi') {
  const json = Buffer.from(JSON.stringify(patcher.toJSON(type), null, '\t') + '\n\0', 'utf8');
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const out = Buffer.concat([
    Buffer.from('ampf'), u32(4), Buffer.from(TYPES[type]),
    Buffer.from('meta'), u32(4), u32(0),
    Buffer.from('ptch'), u32(json.length), json,
  ]);
  writeFileSync(path, out);
}
