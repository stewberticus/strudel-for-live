// All Live writes made by Render go through this module. Names are for humans only.
// LiveAPI calls in a single step are synchronous. Between steps the user can edit the set,
// so check identities, slot occupancy and the Arrangement edge again at the point of use.
declare const LiveAPI: any;

export type RenderTarget = 'session' | 'arrangement' | 'both';
export interface Destination { id: number; path: string; name: string }
export interface ClipNote { pitch: number; velocity: number; mute: number; start_time: number; duration: number }

export const pathOf = (api: any) => String(api.unquotedpath ?? api.path).replace(/^"|"$/g, '');
export function nameOf(api: any): string {
  const v = api.get('name');
  return Array.isArray(v) ? v.join(' ') : String(v);
}

function numberOf(raw: unknown, label: string): number {
  const v = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
  if ((typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) || !Number.isFinite(Number(v))) {
    throw new Error(`Can't verify ${label} in Live`);
  }
  return Number(v);
}

function count(api: any, key: string): number {
  const n = numberOf(api.getcount(key), key);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Invalid ${key} count`);
  return n;
}

function objectId(api: any): number {
  const id = numberOf(api.id, 'object ID');
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Missing Live object');
  return id;
}

export function destination(api: any): Destination {
  const path = pathOf(api);
  if (!/^live_set tracks \d+$/.test(path)) throw new Error('Choose a MIDI track in Parts');
  return { id: objectId(api), path, name: nameOf(api) };
}

function checkedTrack(d: Destination) {
  const track = new LiveAPI(d.path);
  if (objectId(track) !== d.id || numberOf(track.get('has_midi_input'), 'track type') !== 1) {
    throw new Error(`Track "${d.name}" moved or disappeared. Check Parts and try again.`);
  }
  if (numberOf(track.get('is_frozen'), 'track state') !== 0) throw new Error(`Unfreeze "${d.name}" before rendering`);
  return track;
}

// Read both the list and the count. A malformed or incomplete response must never be
// interpreted as an empty track. Max returns lists of alternating "id" and number atoms.
function arrangementIds(track: any): Set<number> {
  const n = count(track, 'arrangement_clips');
  const raw = track.get('arrangement_clips');
  // Max 9 can represent an empty child list with a single empty symbol.
  if (n === 0 && (raw == null || raw === '' || (Array.isArray(raw) && raw.length === 1 && raw[0] === ''))) return new Set();
  const a = Array.isArray(raw) ? raw : String(raw).trim().split(/[\s,]+/);
  const ids = new Set<number>();
  for (let i = 0; i < a.length; i += 2) {
    if (a[i] !== 'id') throw new Error('Unreadable Arrangement clip list');
    ids.add(objectId({ id: a[i + 1] }));
  }
  if (ids.size !== n || a.length !== n * 2) throw new Error('Arrangement changed while reading clips');
  return ids;
}

// Release the clip path before Live updates arrangement_clips. Otherwise Max
// can keep a path listener alive until GC and notify it on every append.
function withArrangementClip<T>(id: number, use: (clip: any) => T): T {
  const clip = new LiveAPI(`id ${id}`);
  try {
    if (objectId(clip) !== id) throw new Error('Arrangement clip disappeared');
    return use(clip);
  } finally {
    clip.id = 0;
  }
}

function endOf(id: number): number {
  return withArrangementClip(id, clip => {
    const end = numberOf(clip.get('end_time'), 'Arrangement clip end');
    if (end <= 0) throw new Error('Invalid Arrangement clip end');
    return end;
  });
}

/** Find a single origin for the entire song before writing anything. */
export function* preflight(tracks: Destination[], target: RenderTarget, beats: number, bar: number, layout?: number[]) {
  let end = 0;
  for (const d of tracks) {
    const track = checkedTrack(d);
    if (target === 'session') continue;
    const ids = arrangementIds(track);
    // A preview is a promise about the destination. Even if a concurrent edit leaves
    // the same rounded append bar, check the clip identities and edges before committing.
    layout?.push(d.id, ids.size);
    for (const id of ids) {
      const edge = endOf(id);
      layout?.push(id, edge);
      end = Math.max(end, edge);
      yield;
    }
  }
  const start = Math.ceil(end / bar) * bar;
  if (target !== 'session' && start + beats > 1576800) throw new Error('No room to append the song in Live');
  return start;
}

export function sceneCount() {
  return count(new LiveAPI('live_set'), 'scenes');
}

export function appendScene(row: number, name: string): number {
  const set = new LiveAPI('live_set');
  if (sceneCount() !== row) throw new Error('Session scenes changed during render');
  set.call('create_scene', -1);
  if (sceneCount() !== row + 1) throw new Error('Live did not append the scene');
  const scene = new LiveAPI(`live_set scenes ${row}`);
  const id = objectId(scene);
  scene.set('name', name);
  return id;
}

function fill(clip: any, name: string, notes: ClipNote[]) {
  objectId(clip);
  clip.set('name', name);
  clip.call('add_new_notes', { notes });
}

export function appendSessionClip(d: Destination, row: number, sceneId: number, name: string, notes: ClipNote[], beats: number) {
  checkedTrack(d);
  if (objectId(new LiveAPI(`live_set scenes ${row}`)) !== sceneId) throw new Error('Session scene moved during render');
  const path = `${d.path} clip_slots ${row}`;
  const slot = new LiveAPI(path);
  if (numberOf(slot.get('has_clip'), 'clip slot') !== 0) throw new Error(`Session slot on "${d.name}" is occupied`);
  slot.call('create_clip', beats);
  if (numberOf(slot.get('has_clip'), 'new clip') !== 1) throw new Error('Live did not create a Session clip');
  fill(new LiveAPI(`${path} clip`), name, notes);
}

export function appendArrangementClip(d: Destination, start: number, beats: number, name: string, notes: ClipNote[]) {
  const track = checkedTrack(d);
  const before = arrangementIds(track);
  for (const id of before) {
    if (endOf(id) > start) throw new Error(`Arrangement changed on "${d.name}". Stopped before writing over a clip.`);
  }
  track.call('create_midi_clip', start, beats);
  // Some Live builds do not return a clip ID. Only fill a demonstrably new object,
  // never an existing clip at the requested position if creation was refused.
  const after = arrangementIds(track);
  const created = [...after].filter((id) => !before.has(id));
  if (created.length !== 1 || after.size !== before.size + 1) throw new Error(`Can't identify a new clip on "${d.name}"`);
  withArrangementClip(created[0], clip => {
    if (Math.abs(numberOf(clip.get('start_time'), 'new clip start') - start) > 1e-6) {
      throw new Error('New Arrangement clip is in an unexpected position');
    }
    fill(clip, name, notes);
  });
}
