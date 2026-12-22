// Long payloads cross the Max hop between node.script and the v8 engine in parts, so no Max
// message ever has to carry a whole song: requests go as `ctlpart <id> <index> <count> <chunk>`
// and answers as `ctlreply ...`; the other side joins them in order.
// No Node imports: the device's v8 engine bundles this file too.

export const CHUNK_SIZE = 4000;

// Max reads a message word that looks like a number (`007`, `1e5`) as a number, which would
// corrupt the slice. Every chunk and id starts with a letter so it always stays a symbol.
const PREFIX = 'c';

/** Split a URI-encoded payload into message argument lists: [id, index, count, chunk]. */
export function codeParts(encoded, id = 'k' + Date.now().toString(36), size = CHUNK_SIZE) {
  const count = Math.max(1, Math.ceil(encoded.length / size));
  const parts = [];
  for (let i = 0; i < count; i++) {
    parts.push([id, i, count, PREFIX + encoded.slice(i * size, (i + 1) * size)]);
  }
  return parts;
}

/** Collects `/codepart` messages. `add` returns the whole encoded code once every part is in. */
export class CodeAssembler {
  constructor() { this.reset(); }

  reset() { this.id = ''; this.parts = []; this.got = 0; }

  add(id, index, count, chunk) {
    id = String(id); index = Number(index); count = Number(count);
    if (id !== this.id || count !== this.parts.length) { // a new send replaces an unfinished one
      this.id = id; this.parts = new Array(count); this.got = 0;
    }
    if (!(index >= 0 && index < count)) return null;
    if (this.parts[index] === undefined) this.got++;
    this.parts[index] = String(chunk).slice(PREFIX.length);
    if (this.got < count) return null;
    const all = this.parts.join('');
    this.reset();
    return all;
  }
}
