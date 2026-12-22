import { isolateHistory } from '@codemirror/commands';
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { CodeAssembler, codeParts } from '../node/chunks.mjs';

type Action = 'copy' | 'paste';
type Transfer = (action: Action, source: string) => Promise<string>;

export function shortcut(e: KeyboardEvent): Action | undefined {
  if ((!e.metaKey && !e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing) return;
  const key = e.key.toLowerCase();
  if (key === 'c' || e.code === 'KeyC') return 'copy';
  if (key === 'v' || e.code === 'KeyV') return 'paste';
}

export function copyText(state: EditorState) {
  const ranges = state.selection.ranges.filter(r => !r.empty);
  if (ranges.length) return ranges.map(r => state.sliceDoc(r.from, r.to)).join('\n');
  // Keep the line terminator even when copying an entire comment by cursor.
  const lines = new Set(state.selection.ranges.map(r => state.doc.lineAt(r.from).number));
  return [...lines].map(n => state.doc.line(n).text + '\n').join('');
}

// jweb's clipboard permissions and shortcut handling differ from a normal
// browser. Only request the local pasteboard on an explicit editor gesture.
export function clipboardTransfer(max?: any): Transfer {
  if (!max) return async (action, text) => {
    if (action === 'paste') return navigator.clipboard.readText();
    await navigator.clipboard.writeText(text);
    return '';
  };
  let serial = 0;
  const pending = new Map<string, { parts: CodeAssembler; end: (text?: string) => void }>();
  max.bindInlet('s4lclipreply', (status: string, id: string, index: number, count: number, chunk: string) => {
    const job = pending.get(id);
    if (!job) return;
    if (status !== 'ok') return job.end();
    const text = job.parts.add(id, index, count, chunk);
    if (text !== null) {
      try { job.end(decodeURIComponent(text)); } catch { job.end(); }
    }
  });
  return (action, source) => new Promise<string>((resolve, reject) => {
    const id = 'k' + Date.now().toString(36) + (++serial).toString(36);
    const parts = codeParts(encodeURIComponent(source), id);
    const timer = setTimeout(() => end(), 4000);
    function end(text?: string) {
      clearTimeout(timer);
      pending.delete(id);
      if (text === undefined) reject(new Error('Clipboard unavailable'));
      else resolve(text);
    }
    pending.set(id, { parts: new CodeAssembler(), end });
    for (const part of parts) max.outlet('s4lclip', action, ...part);
  });
}

export function editorClipboard(view: EditorView, transfer: Transfer, report: (text: string) => void) {
  let request = 0;
  function insert(text: string) {
    if (!text || text.includes('\0')) return report('Paste needs plain text. Your draft is unchanged.');
    const source = text.replace(/\r\n?/g, '\n');
    view.dispatch({
      ...view.state.replaceSelection(source), scrollIntoView: true,
      userEvent: 'input.paste', annotations: isolateHistory.of('full'),
    });
  }
  return {
    async run(action: Action) {
      const { state } = view;
      const id = ++request;
      try {
        const text = await transfer(action, action === 'copy' ? copyText(state) : '');
        if (id !== request || action === 'copy') return;
        if (state.doc !== view.state.doc || !state.selection.eq(view.state.selection) || !view.hasFocus) {
          return report('Paste canceled because the editor changed. Try again.');
        }
        insert(text);
      } catch {
        if (id === request) report('Clipboard unavailable. Try the context menu or Open file…');
      }
    },
    native(event: ClipboardEvent) {
      if (!event.clipboardData) return; // leave CodeMirror's browser fallback intact
      ++request; // a native paste supersedes a pending shortcut, never insert it twice
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'copy') event.clipboardData.setData('text/plain', copyText(view.state));
      else insert(event.clipboardData.getData('text/plain'));
    },
  };
}
