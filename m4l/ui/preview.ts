// The strip only receives display data. Confirm sends the issued token, never
// client-supplied write locations or notes.
import type { PreviewState } from '../engine/preview.js';
export type { PreviewState };

type Ready = Extract<PreviewState, { status: 'ready' }>;
const range = (a: number, b: number) => a === b ? String(a) : a + '–' + b;
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's');
const span = (word: string, a: number, b: number) => word + (a === b ? ' ' : 's ') + range(a, b);
const colors = ['#ff8a3d', '#5fb3ff', '#7ee08a', '#e879f9', '#facc15', '#f87171', '#2dd4bf', '#a78bfa'];

const template = `
  <style>
    #append:not([hidden]) {
      display: grid; grid-template-rows: 21px 17px minmax(0, 1fr); gap: 3px;
      padding: 6px 7px; font-variant-numeric: tabular-nums;
    }
    #append .actions, #append .summary { display: flex; align-items: center; gap: 4px; }
    #append h2 { font-size: 12px; margin: 0 5px 0 0; }
    #append button { height: 21px; padding: 0 7px; white-space: nowrap; }
    #append button[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
    #append .summary { gap: 14px; color: #cdcdcf; }
    #append .summary strong { font-weight: 500; color: var(--ok); }
    #append .summary button { height: 17px; min-width: 20px; padding: 0 4px; }
    #append .grid { overflow: auto; min-height: 0; background: #161618; border-radius: 3px; }
    #append .grid-message { padding: 10px; overflow-wrap: anywhere; }
    #append table { width: 100%; border-spacing: 2px; table-layout: fixed; }
    #append th, #append td { height: 18px; padding: 0 4px; text-align: center; font-weight: 500;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-radius: 2px; }
    #append thead th { position: sticky; top: 0; background: var(--panel); }
    #append th:first-child { width: 154px; text-align: left; }
    #append tbody th { border-left: 3px solid var(--track); }
    #append tbody th span { color: #bcbcc1; font-weight: 400; }
    #append td { background: color-mix(in srgb, var(--track) 18%, #161618); }
    #append td.empty { background: var(--bg); color: var(--dim); }
  </style>
  <div class="actions">
    <h2 id="append-title">Preview</h2>
    <button data-target="session">Session</button>
    <button data-target="arrangement">Arrangement</button>
    <button data-target="both">Both</button>
    <button id="refresh" title="Read the current code, controls and tracks again">Refresh</button>
    <span class="spacer"></span>
    <button id="dismiss">Cancel</button>
    <button id="confirm" class="primary" disabled>Append</button>
  </div>
  <div class="summary" aria-live="polite"></div>
  <div class="grid"></div>
`;

/** Paginate wide songs. A long arrangement should not create thousands of DOM nodes. */
function showGrid(summary: HTMLElement, grid: HTMLElement, preview: Ready) {
  const { target, plan } = preview;
  const { tracks, startBar, bars, firstScene, loops, order, sessionClips, arrangementClips } = plan;
  const session = target !== 'arrangement';
  const arrangement = target !== 'session';
  const parts: string[] = [];
  if (session) parts.push(span('Scene', firstScene, firstScene + loops.length - 1) + ' · ' + plural(sessionClips, 'loop'));
  if (arrangement) parts.push(span('Bar', startBar, startBar + bars - 1) + ' · ' + plural(arrangementClips, 'clip'));
  summary.textContent = parts.join(' / ');
  const frozen = document.createElement('strong');
  frozen.textContent = plan.repeats ? 'Frozen take' : 'Frozen · first 64 bars';
  frozen.title = 'The MIDI stays frozen as the controls move. Refresh to resample.';
  summary.append(frozen);

  // A repeated scene appears under every span it plays. Its scene number stays
  // the same. The totals above count each new Session clip exactly once.
  const width = 3;
  let page = 0;
  const pages = Math.ceil(order.length / width);
  const prev = document.createElement('button'), next = document.createElement('button');
  const counter = document.createElement('span');
  if (pages > 1) {
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    prev.setAttribute('aria-label', 'Previous sections');
    next.setAttribute('aria-label', 'Next sections');
    prev.textContent = '‹'; next.textContent = '›';
    prev.onclick = () => { page--; draw(); };
    next.onclick = () => { page++; draw(); };
    summary.append(spacer, prev, counter, next);
  }

  function draw() {
    counter.textContent = (page + 1) + '/' + pages;
    prev.disabled = page === 0;
    next.disabled = page === pages - 1;
    const slice = order.slice(page * width, (page + 1) * width);
    const table = document.createElement('table');
    const heading = table.createTHead().insertRow();
    function header(row: HTMLTableRowElement, text: string) {
      const th = document.createElement('th');
      th.scope = row === heading ? 'col' : 'row';
      th.textContent = text;
      row.append(th);
      return th;
    }
    header(heading, session ? 'Track · loop length' : 'Track · clip length');
    for (const [start, end, scene] of slice) {
      const label = session ? 'S' + (firstScene + scene) + ' · ' : '';
      const th = header(heading, label + span('Bar', start, end));
      th.title = (session ? 'Scene ' + (firstScene + scene) + ' · ' : '') + span('Bar', start, end);
    }
    const body = table.createTBody();
    tracks.forEach((track, i) => {
      const row = body.insertRow();
      row.style.setProperty('--track', colors[(track.channel - 1) % colors.length]);
      const th = header(row, track.name);
      th.title = track.parts + ' → ' + track.name;
      if (track.parts.toLowerCase() !== track.name.toLowerCase()) {
        const detail = document.createElement('span');
        detail.textContent = ' · ' + track.parts;
        th.append(detail);
      }
      for (const [start, end, scene] of slice) {
        const loop = loops[scene][i];
        const cell = row.insertCell();
        if (!loop) {
          cell.className = 'empty';
          cell.textContent = '—';
          cell.title = 'Silent section. No clip.';
          continue;
        }
        const clip = end - start + 1;
        cell.textContent = plural(session ? loop : clip, 'bar');
        const writes = [];
        if (session) writes.push('Scene ' + (firstScene + scene) + ' · ' + plural(loop, 'bar'));
        if (arrangement) writes.push('Arrangement · ' + span('bar', start, end));
        cell.title = track.name + ' · ' + writes.join(' / ');
      }
    });
    grid.replaceChildren(table);
  }
  draw();
}

export function mountPreview(send: (what: string, ...args: unknown[]) => void, closePicker: () => void) {
  const panel = document.getElementById('append')!;
  const open = document.getElementById('render') as HTMLButtonElement;
  panel.innerHTML = template;
  const summary = panel.querySelector<HTMLElement>('.summary')!;
  const grid = panel.querySelector<HTMLElement>('.grid')!;
  const choices = panel.querySelectorAll<HTMLButtonElement>('[data-target]');
  const confirm = panel.querySelector<HTMLButtonElement>('#confirm')!;
  const refresh = panel.querySelector<HTMLButtonElement>('#refresh')!;
  let current: PreviewState | undefined;

  function request(target: string) {
    closePicker();
    confirm.disabled = true;
    document.getElementById('notice')!.style.opacity = '0';
    send('preview', target);
  }
  function cancel() {
    if (!current) return;
    confirm.disabled = true;
    send('cancel');
  }
  open.onclick = () => current ? cancel() : request('both');
  panel.querySelector<HTMLButtonElement>('#dismiss')!.onclick = cancel;
  for (const b of choices) b.onclick = () => {
    if (b.dataset.target !== current?.target) request(b.dataset.target!);
  };
  for (const b of document.querySelectorAll('nav button')) b.addEventListener('click', cancel);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); });
  refresh.onclick = () => { if (current) request(current.target); };
  confirm.onclick = () => {
    if (current?.status !== 'ready') return;
    confirm.disabled = true;
    send('confirm', current.id);
  };

  return {
    update(s: { preview?: PreviewState; rendering: boolean; error: string }) {
      const p = s.preview;
      open.textContent = p ? 'Close' : s.rendering ? 'Busy…' : 'Render…';
      open.title = p ? 'Close preview without writing' : 'Preview a new take before appending';
      open.disabled = !p && (s.rendering || !!s.error);
      // Frequent clock / automation state updates should not reset page or scroll.
      if (current?.id === p?.id && current?.status === p?.status) return;
      current = p;
      panel.hidden = !p;
      if (!p) return;
      for (const b of choices) b.setAttribute('aria-pressed', String(b.dataset.target === p.target));
      refresh.disabled = p.status === 'loading';
      confirm.disabled = p.status !== 'ready';
      confirm.textContent = 'Append';
      summary.replaceChildren();
      grid.replaceChildren();
      grid.scrollTop = 0;
      if (p.status === 'ready') {
        confirm.textContent = 'Append ' + plural(p.plan.arrangementClips + p.plan.sessionClips, 'clip');
        showGrid(summary, grid, p);
      } else {
        const message = document.createElement('div');
        message.className = 'grid-message';
        summary.textContent = p.status === 'error' ? 'Preview unavailable' : 'Reading patterns and checking tracks…';
        message.textContent = p.status === 'error' ? p.message : 'Nothing will be written until you choose Append.';
        grid.append(message);
      }
    },
  };
}
