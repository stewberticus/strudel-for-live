// Strudel4Live device UI, running in Max's jweb. One page, two modes:
//   ?mode=strip  : the 169 px device view in Live. One header row (status, edit, tabs, render)
//                  and three tabs: Roll (pianoroll), Parts (what plays where), Setup (port, remote).
//   ?mode=editor : the pop-out window (code editor + pianoroll)
// Talks to the device's v8 engine through jweb's window.max bridge. Payloads are URI-encoded.
import { CHUNK_SIZE, CodeAssembler, codeParts } from '../node/chunks.mjs';
import type { Slider } from '../../src/sliders.js';
import { createEditor } from './editor.js';
import { mountPreview, type PreviewState } from './preview.js';

interface State {
  build?: string; routeIssues?: Record<number, string>; armed?: number[];
  preview?: PreviewState; appliedCode?: string; history?: string[]; sliders?: Slider[];
  code: string; error: string; playing: boolean; tempo: number; pending: boolean;
  parts: { name: string; channel: number }[]; track: string;
  midiPort: string; portOn: boolean; remote: boolean; portError: string; clips: boolean; rendering: boolean;
  targets: Record<string, number>; muted: string[]; tracks: { id: number; name: string }[];
  /** Song length in bars, when the code uses arrange(). */
  bars?: number;
}
interface Roll { start: number; bars: number; notes: [number, number, number, number][] }

const max: any = (window as any).max;
const send = (what: string, ...args: unknown[]) => {
  if (!max) return console.log('max.outlet', what, ...args);
  max.outlet('ui', what, ...args);
};
const mode = new URLSearchParams(location.search).get('mode') === 'editor' ? 'editor' : 'strip';
document.body.classList.add(mode);

// The strip is laid out for 540 x 169 CSS px. Live's display zoom can give the web view fewer
// CSS px than that, so scale the whole strip down to fit instead of clipping it.
const STRIP_W = 540, STRIP_H = 169;
function fitStrip() {
  if (mode !== 'strip') return;
  const s = Math.min(1, window.innerWidth / STRIP_W, window.innerHeight / STRIP_H);
  const root = document.documentElement.style as CSSStyleDeclaration & { zoom: string };
  root.zoom = String(s);
  document.body.style.width = `${STRIP_W}px`;
  document.body.style.height = `${STRIP_H}px`;
  draw();
}

const COLORS = ['#ff8a3d', '#5fb3ff', '#7ee08a', '#e879f9', '#facc15', '#f87171', '#2dd4bf', '#a78bfa'];
const color = (ch: number) => COLORS[(ch - 1) % COLORS.length];
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const canvas = $('roll') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
/** Channels sounding at the playhead, shown as lit dots in the Parts tab. */
const live = new Set<number>();
function lightDots() {
  for (const d of document.querySelectorAll<HTMLElement>('.part i[data-ch]')) d.classList.toggle('live', live.has(Number(d.dataset.ch)));
}


let state: State | null = null;
let pickerName: string | null = null;
let roll: Roll | null = null;
let pos = 0;
const isMuted = (name: string) => !!state?.muted.includes(name);
const routeFlag = (issue?: string) => !issue ? '' : issue.startsWith('Waiting') ? 'Waiting' : 'Reconnect';
/** Muted channels, for dimming the pianoroll. */
const mutedChannels = () => new Set((state?.parts ?? []).filter((p) => isMuted(p.name)).map((p) => p.channel));

// ---- Tabs (strip only), remembered per viewer ----

function showTab(name: string) {
  closePicker();
  for (const b of document.querySelectorAll<HTMLButtonElement>('nav button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const t of document.querySelectorAll<HTMLElement>('.tab')) t.classList.toggle('active', t.id === `tab-${name}`);
  try { localStorage.setItem('strudel.tab', name); } catch { /* storage unavailable */ }
  if (name === 'roll') draw();
  if (name === 'parts' && state) send('tracks');
}
for (const b of document.querySelectorAll<HTMLButtonElement>('nav button')) b.onclick = () => showTab(b.dataset.tab!);
if (mode === 'strip') {
  let saved = 'roll';
  try { saved = localStorage.getItem('strudel.tab') || 'roll'; } catch { /* */ }
  showTab(['roll', 'parts', 'setup'].includes(saved) ? saved : 'roll');
}

// ---- Editor (pop-out window only) ----

const editor = mode === 'editor' ? createEditor($('editor'), $('update'), code => {
  const source = encodeURIComponent(code);
  if (source.length <= CHUNK_SIZE) send('code', source);
  else for (const chunk of codeParts(source)) send('codepart', ...chunk);
}) : null;

// Static Live parameter names stay stable in automation lanes. Show the source
// names and musical values alongside the code, even when a draft is open.
function showSliders(sliders: Slider[] = []) {
  if (!editor) return;
  document.body.classList.toggle('has-sliders', sliders.length > 0);
  $('dial-values').innerHTML = sliders.map(s => {
    const range = s.min + ' to ' + s.max + (s.step ? ' in steps of ' + s.step : '');
    return `<div title="Slider ${s.slot} · ${esc(s.name)} · ${range}">
      <span><b>S${s.slot}</b> ${esc(s.name)}</span>
      <output>${Number(s.value.toPrecision(5))}</output>
      <i style="width:${s.normalized * 100}%"></i>
    </div>`;
  }).join('');
}

// ---- Controls ----

$('edit').onclick = () => send('edit');
const preview = mode === 'strip' ? mountPreview(send, closePicker) : null;
$('source').onclick = () => send('clips', state?.clips ? 0 : 1);
($('porton') as HTMLInputElement).onchange = (e) => send('port', (e.target as HTMLInputElement).checked ? 1 : 0);
($('remote') as HTMLInputElement).onchange = (e) => send('remote', (e.target as HTMLInputElement).checked ? 1 : 0);

function renderState() {
  if (!state) return;
  const s = state;
  $('source').textContent = s.clips ? 'Play code' : 'Play clips';
  $('source').setAttribute('aria-pressed', String(s.clips));
  $('source').title = s.clips ? 'Resume generated MIDI and monitor assigned inputs' :
    'Silence generated MIDI and use Monitor Auto. If a clip is silent, check the track’s arm switch.';
  const issues = Object.values(s.routeIssues ?? {}).map(routeFlag);
  const attention = issues.length || s.armed?.length || s.parts.some(p => s.targets[p.name] === -3);
  const partsTab = document.querySelector<HTMLElement>('[data-tab=parts]')!;
  partsTab.classList.toggle('attention', !!attention);
  partsTab.title = attention ? 'Check track inputs and armed tracks in Parts' : 'Assign and mute parts';
  preview?.update(s);
  $('status').textContent = s.error ? 'Error' : s.pending ? 'Next bar…' : s.clips ? 'Clips' : s.playing ? 'Playing' : 'Stopped';
  $('status').className = 'status ' + (s.error ? 'err' : s.playing ? 'on' : '');
  $('error').textContent = s.error;
  $('error').style.display = s.error ? 'block' : 'none';
  $('tempo').textContent = `${Math.round(s.tempo)} BPM`;
  showBar();
  editor?.sync(s);
  showSliders(s.sliders);

  // Roll tab: a chip per part (dimmed when muted).
  $('chips').innerHTML = s.parts.map((p) =>
    `<span class="chip${isMuted(p.name) ? ' off' : ''}"><i style="background:${color(p.channel)}"></i>${esc(p.name)}</span>`).join('');

  // Parts tab: per part, which track plays it (picking a track routes it to the port for you) and mute.
  const rows: string[] = [];
  for (const p of s.parts) {
    const id = s.targets[p.name] ?? 0;
    const issue = s.routeIssues?.[id];
    const armed = s.armed?.includes(id);
    const flag = routeFlag(issue) || (id === -3 ? 'Missing' : armed ? 'Armed' : '');
    const hint = issue || (armed ? 'Monitor Auto · If silent, disarm in Live when safe.' : 'Choose a track for ' + p.name);
    rows.push(`<div class="part${isMuted(p.name) ? ' muted' : ''}" data-name="${esc(p.name)}">` +
      `<i data-ch="${p.channel}" style="background:${color(p.channel)}"></i><b title="${esc(p.name)}">${esc(p.name)}</b>` +
      `<strong title="${esc(hint)}">${flag}</strong><span>ch ${p.channel}</span>` +
      `<button class="pick" title="${esc(hint)}" aria-expanded="${pickerName === p.name}">${esc(targetLabel(id))} ▾</button>` +
      `<button class="mute" aria-pressed="${isMuted(p.name)}" title="${isMuted(p.name) ? 'Unmute' : 'Mute'} ${esc(p.name)}">M</button></div>`);
  }
  $('part-hint').textContent = !s.parts.length ? 'Choose Edit code to write a part.'
    : s.armed?.length ? 'Armed with Monitor Auto · If clips are silent, disarm in Live when safe.'
    : issues.includes('Reconnect') ? 'Check MIDI From in Live. Reselect a track here to reconnect its input.'
    : issues.includes('Waiting') ? 'Waiting for Live to refresh MIDI inputs…'
    : !s.portOn ? 'MIDI port off · Assigned tracks are used for Render only.'
    : !s.midiPort ? s.portError || 'Waiting for the MIDI port…'
    : s.clips ? 'Monitor Auto · Launch clips in Live. If silent, check track arm and Back to Arrangement.'
    : `${s.midiPort} · Monitor In · Choose one MIDI track per part for preview.`;
  $('partlist').innerHTML = rows.join('');
  let anchor: HTMLElement | undefined;
  for (const row of document.querySelectorAll<HTMLElement>('.part')) {
    const name = row.dataset.name!;
    const pick = row.querySelector<HTMLButtonElement>('.pick')!;
    if (name === pickerName) anchor = pick;
    pick.onclick = (e) => {
      e.stopPropagation();
      if (name === pickerName) return closePicker();
      closePicker();
      pickerName = name;
      pick.setAttribute('aria-expanded', 'true');
      drawPicker(name, pick);
      send('tracks');
    };
    (row.querySelector('.mute') as HTMLButtonElement).onclick = () => send('mute', encodeURIComponent(name));
  }
  // Live answers the track request asynchronously. Refresh the menu already
  // on screen against the new row, without reopening a dismissed menu.
  if (pickerName !== null && anchor) drawPicker(pickerName, anchor);
  else closePicker();

  // Setup tab.
  ($('porton') as HTMLInputElement).checked = s.portOn;
  ($('remote') as HTMLInputElement).checked = s.remote;
  $('portinfo').textContent = s.portOn ? (s.midiPort ? `“${s.midiPort}” open: one channel per part` : s.portError || 'opening…') : 'off';
  $('remoteinfo').textContent = s.remote ? 'On for this session. Local tools can run code with Live’s permissions.' : 'Off. Enable only for trusted local tools, including MCP.';
  $('trackinfo').textContent = s.track ? `Track: ${s.track}` : '';
  if (s.build && s.build !== $('build').textContent) $('build').textContent = s.build + ' · UI version differs';
  draw();
}

// ---- Track picker ----
// jweb (CEF, rendered offscreen) can't show native <select> popups, so the menu is drawn in the page.

// The device's own track: named, so it's clear which track "this" is.
const thisTrack = () => (state?.track ? `This track (${state.track})` : 'This track');

function targetLabel(target: number) {
  if (target === 0) return thisTrack();
  if (target === -1) return 'Port only';
  return state?.tracks.find((t) => t.id === target)?.name ?? '(missing track)';
}

function closePicker() {
  pickerName = null;
  $('menu').style.display = 'none';
  document.querySelector('.pick[aria-expanded=true]')?.setAttribute('aria-expanded', 'false');
}

function drawPicker(name: string, anchor: HTMLElement) {
  const s = state!;
  const current = s.targets[name] ?? 0;
  const items: [number, string][] = [[0, thisTrack()], ...s.tracks.map((t): [number, string] => [t.id, t.name]), [-1, 'Port only'], [-2, '+ New track']];
  const menu = $('menu');
  const flag = routeFlag(s.routeIssues?.[current]);
  menu.innerHTML = items.map(([v, label]) =>
    `<button class="item${v === current && !flag ? ' cur' : ''}${v === -2 ? ' new' : ''}" data-v="${v}">${v === current && flag ? flag + ' · ' : ''}${esc(label)}</button>`).join('');
  for (const it of menu.querySelectorAll<HTMLElement>('.item')) {
    it.onclick = (e) => { e.stopPropagation(); closePicker(); send('assign', encodeURIComponent(name), Number(it.dataset.v)); };
  }
  // Below the button if it fits, else above; never outside the strip.
  const host = document.querySelector('main')!.getBoundingClientRect();
  const r = anchor.getBoundingClientRect();
  menu.style.display = 'block';
  menu.style.left = `${Math.min(r.left - host.left, host.width - menu.offsetWidth - 4)}px`;
  const below = r.bottom - host.top + 2;
  const fitsBelow = below + menu.offsetHeight <= host.height;
  menu.style.top = `${Math.max(2, fitsBelow ? below : r.top - host.top - menu.offsetHeight - 2)}px`;
}
document.addEventListener('click', closePicker);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePicker(); });

// ---- Bar counter ----

/** "Bar 27 / 149": the bar of the song at the playhead. arrange() songs repeat, so it wraps. */
let barText = '';
function showBar() {
  const bar = Math.max(0, Math.floor(pos + 1e-6));
  const total = state?.bars;
  const text = total ? `${(bar % total) + 1} / ${total}` : `Bar ${bar + 1}`;
  if (text !== barText) { barText = text; $('bar').textContent = text; }
}

// ---- Pianoroll ----

function draw() {
  live.clear();
  if (roll && state?.playing && !state.clips) {
    for (const [b, len, , ch] of roll.notes) if (pos - roll.start >= b && pos - roll.start < b + len) live.add(ch);
  }
  lightDots();
  if (!canvas.clientWidth) return; // tab hidden
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!roll) return;
  const bars = roll.bars;
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  for (let b = 0; b <= bars * 4; b++) {
    const x = (b / (bars * 4)) * w;
    ctx.globalAlpha = b % 4 === 0 ? 1 : 0.4;
    ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, h); ctx.stroke();
  }
  ctx.globalAlpha = 1;
  if (roll.notes.length) {
    let lo = 127, hi = 0;
    for (const n of roll.notes) { lo = Math.min(lo, n[2]); hi = Math.max(hi, n[2]); }
    lo -= 2; hi += 2;
    const top = mode === 'strip' ? 20 : 4; // room for the part chips
    const rowH = (h - top - 3) / (hi - lo + 1);
    const muted = mutedChannels();
    // Long notes first, so a short note on the same row (a bass octave under a held organ chord,
    // a hit under a sustained pad) is drawn on top instead of hidden.
    const order = [...roll.notes].sort((a, b) => b[1] - a[1]);
    for (const [b, len, pitch, ch] of order) {
      const x = (b / bars) * w, nw = Math.max(2, (len / bars) * w - 1);
      const y = top + (hi - pitch) * rowH;
      const active = pos - roll.start >= b && pos - roll.start < b + len;
      ctx.fillStyle = color(ch);
      ctx.globalAlpha = (active ? 1 : 0.7) * (muted.has(ch) ? 0.2 : 1);
      ctx.fillRect(x, y, nw, Math.max(2, rowH - 1));
    }
    ctx.globalAlpha = 1;
  }
  const px = ((pos - roll.start) / bars) * w;
  if (px >= 0 && px <= w) { ctx.fillStyle = '#fff'; ctx.fillRect(px, 0, 1, h); }
}
window.addEventListener('resize', fitStrip);
fitStrip();

// ---- From the device ----

const decode = (s: unknown) => JSON.parse(decodeURIComponent(String(s)));
if (max) {
  function bindPayload(key: string, receive: (s: string) => void) {
    const incoming = new CodeAssembler();
    max.bindInlet(key, receive);
    max.bindInlet(key + 'part', (id: string, index: number, count: number, chunk: string) => {
      const s = incoming.add(id, index, count, chunk);
      if (s !== null) receive(s);
    });
  }
  bindPayload('state', s => { state = decode(s); renderState(); });
  bindPayload('roll', s => { roll = decode(s); draw(); });
  max.bindInlet('sliders', (s: string) => {
    if (state) showSliders(state.sliders = decode(s));
  });
  max.bindInlet('pos', (p: number) => { pos = Number(p); showBar(); draw(); });
  let noticeTimer: number;
  max.bindInlet('notice', (s: string) => {
    clearTimeout(noticeTimer);
    const n = $('notice'); n.textContent = decodeURIComponent(String(s)); n.style.opacity = '1';
    noticeTimer = window.setTimeout(() => { n.style.opacity = '0'; }, 6500);
  });
  send('ready');
} else {
  // Opened in a normal browser: sample data so the layout can be checked.
  state = {
    code: 'note("c4 e4 g4")', error: '', playing: true, tempo: 72, pending: false, track: 'Strudel4Live',
    targets: { arp: 11, melody: -1 }, muted: ['counter'], tracks: [{ id: 11, name: 'Piano Arpeggio' }, { id: 12, name: 'Piano Melody' }],
    parts: [{ name: 'bass', channel: 1 }, { name: 'arp', channel: 2 }, { name: 'melody', channel: 3 }, { name: 'counter', channel: 4 }],
    midiPort: 'Strudel4Live 1842', portOn: true, remote: false, portError: '', clips: false, rendering: false,
  };
  roll = { start: 0, bars: 4, notes: [[0, 0.75, 45, 1], [0.75, 0.25, 52, 1], [0, 0.125, 57, 2], [0.125, 0.125, 64, 2], [0.25, 0.125, 60, 2], [0, 0.5, 76, 3], [0.5, 0.25, 74, 3], [2, 0.5, 72, 4]] };
  pos = 0.3;
  renderState();
}
