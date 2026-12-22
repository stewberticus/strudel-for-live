// The pop-out CodeMirror editor. Only an explicit Apply can send source to Live.
import { basicSetup, EditorView } from 'codemirror';
import { autocompletion, startCompletion } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { javascript, localCompletionSource } from '@codemirror/lang-javascript';
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { Prec, Transaction } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { keymap } from '@codemirror/view';
import { clipboardTransfer, editorClipboard, shortcut } from './clipboard.js';
import { EditorDraft, historyPreviews, type EditorState } from './editor-draft.js';
import { applyDiagnostic, draftDiagnostics, strudelCompletions } from './editor-tools.js';

declare const __AFTERIMAGE__: string;

export function createEditor(parent: HTMLElement, applyButton: HTMLElement, onApply: (code: string) => void) {
  const draft = new EditorDraft();
  parent.innerHTML = `
    <style>
      #editor { display:flex; flex-direction:column; min-width:0; position:relative; }
      #editor .cm-editor { flex:1; min-height:0; }
      #editor .cm-scroller { font:13px/1.55 Menlo, monospace; }
      #editor .cm-content { padding:9px 0; user-select:text; -webkit-user-select:text; }
      #editor .cm-completionDetail { opacity:.75; font-style:normal; font:11px -apple-system, sans-serif; }
      #editor .cm-tooltip-autocomplete li { padding:3px 8px; }
      .editor-tools { display:flex; align-items:center; gap:6px; height:30px; flex:none;
        padding:0 7px; background:var(--panel); border-bottom:1px solid var(--line); white-space:nowrap; }
      .editor-tools button { border-color:#4a4a50; }
      .editor-tools button:enabled:hover, .editor-tools [aria-expanded=true] { border-color:var(--accent); }
      .editor-tools output { color:#b8bec8; font-weight:600; }
      .editor-tools output.dirty { color:var(--accent); }
      #editor-message { flex:1; min-width:0; text-align:left; color:#b8bec8; overflow:hidden;
        text-overflow:ellipsis; background:transparent; border:0; opacity:1; }
      #editor-message.problem { color:var(--err); }
      #editor-message.problem:enabled:hover { text-decoration:underline; }
      #editor-history { position:absolute; right:6px; top:29px; z-index:10; background:#242427;
        max-height:calc(100% - 36px); overflow:auto; width:min(425px, 95%); padding:5px;
        border:1px solid #4a4a50; border-radius:4px; box-shadow:0 6px 16px #0007; }
      #editor-history p { color:#b8bec8; margin:5px 7px 8px; }
      #editor-history button { display:block; width:100%; text-align:left; height:30px;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font:12px Menlo, monospace;
        border:0; background:transparent; }
      #editor-history button:enabled:hover { background:#41454e; }
      #editor-history span { display:inline-block; width:70px; font:11px -apple-system, sans-serif; color:var(--accent); }
    </style>
    <div class="editor-tools">
      <output></output>
      <button id="editor-message" aria-live="polite"></button>
      <button id="editor-copy" title="Copy selection or current line (Cmd/Ctrl+C)">Copy</button>
      <button id="editor-paste" title="Paste plain text into the draft (Cmd/Ctrl+V)">Paste</button>
      <button id="editor-complete" title="Suggest completions (Ctrl+Space)">Complete</button>
      <button id="editor-open" title="Open a local Strudel program as a draft">Open file…</button>
      <input id="editor-file" type="file" accept=".strudel,.js,.mjs,.txt" hidden>
      <button id="editor-example" title="Load Afterimage, a 16-bar example, as a draft">Load example</button>
      <button id="editor-restore" hidden>Restore draft</button>
      <button id="editor-versions" aria-expanded="false" aria-controls="editor-history">History</button>
    </div>
    <div id="editor-history" hidden><p>Load a draft, then press Apply to play it.</p><div></div></div>`;
  const status = parent.querySelector('output')!;
  const button = (id: string) => parent.querySelector<HTMLButtonElement>('#editor-' + id)!;
  const message = button('message'), versions = button('versions'), restore = button('restore');
  const history = parent.querySelector<HTMLElement>('#editor-history')!;

  function updateStatus() {
    status.textContent = draft.status;
    status.classList.toggle('dirty', draft.dirty);
    applyButton.classList.toggle('dirty', draft.dirty);
    restore.hidden = draft.backup === undefined || draft.backup === draft.text;
    button('example').disabled = draft.text === __AFTERIMAGE__;
  }
  function showMessage(text: string, diagnostic?: Diagnostic) {
    const line = diagnostic && view.state.doc.lineAt(diagnostic.from).number;
    message.textContent = (line ? 'Line ' + line + ' · ' : '') + (text || 'Ctrl+Space to complete · Tab to move through a snippet');
    message.title = text;
    message.classList.toggle('problem', !!text);
    message.disabled = !diagnostic;
    message.onclick = diagnostic ? () => {
      view.dispatch({ selection: { anchor: diagnostic.from, head: diagnostic.to }, scrollIntoView: true });
      view.focus();
    } : null;
  }

  let timer: number;
  function check(delay: number) {
    window.clearTimeout(timer);
    showMessage(draft.error);
    timer = window.setTimeout(() => {
      const errors = draftDiagnostics(draft.text);
      if (draft.error && !errors.length) {
        const engine = applyDiagnostic(draft.text, draft.error);
        if (engine) errors.push(engine);
      }
      view.dispatch(setDiagnostics(view.state, errors));
      showMessage(draft.error || errors[0]?.message || '', errors[0]);
    }, delay);
  }

  function apply() {
    closeHistory();
    const text = draft.submit();
    updateStatus();
    onApply(text);
    return true;
  }
  const view = new EditorView({
    parent,
    extensions: [
      basicSetup, javascript(), oneDark, lintGutter(),
      autocompletion({ override: [strudelCompletions, localCompletionSource], maxRenderedOptions: 12 }),
      Prec.highest(keymap.of([{ key: 'Mod-s', run: apply }])),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        draft.text = update.state.doc.toString();
        updateStatus();
        check(180);
      }),
    ],
  });

  const clipboard = editorClipboard(view, clipboardTransfer((window as any).max), showMessage);
  for (const action of ['copy', 'paste'] as const) {
    view.contentDOM.addEventListener(action, clipboard.native, true);
    button(action).onclick = event => {
      if (!event.isTrusted) return;
      view.focus();
      void clipboard.run(action);
    };
  }
  view.contentDOM.addEventListener('keydown', event => {
    const action = shortcut(event);
    if (!event.isTrusted || !action) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) void clipboard.run(action);
  }, true);

  function load(undoable: boolean) {
    if (draft.text !== view.state.doc.toString()) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: draft.text },
        selection: { anchor: 0 }, scrollIntoView: true,
        annotations: undoable ? isolateHistory.of('full') : Transaction.addToHistory.of(false),
      });
    }
    updateStatus();
  }
  function closeHistory() {
    versions.setAttribute('aria-expanded', 'false');
    history.hidden = true;
  }
  function recall(source: string) {
    draft.recall(source);
    closeHistory();
    load(true);
    view.focus();
  }
  let listed: string[] = [];
  function populateHistory() {
    const sources = draft.versions;
    const list = history.querySelector('div')!;
    if (listed.length === sources.length && listed.every((s, i) => s === sources[i])) {
      list.querySelectorAll('button').forEach((row, i) => { row.disabled = sources[i] === draft.text; });
      return;
    }
    listed = sources;
    const previews = historyPreviews(sources);
    const rows = sources.map((source, i) => {
      const row = document.createElement('button');
      const label = document.createElement('span');
      label.textContent = i ? 'Earlier ' + i : 'Latest';
      row.append(label, previews[i]);
      row.title = previews[i];
      row.disabled = source === draft.text;
      row.onclick = () => recall(source);
      return row;
    });
    list.replaceChildren(...rows);
  }
  versions.onclick = () => {
    if (!history.hidden) return closeHistory();
    populateHistory();
    versions.setAttribute('aria-expanded', 'true');
    history.hidden = false;
  };
  restore.onclick = () => { draft.restore(); load(true); view.focus(); };
  const file = parent.querySelector<HTMLInputElement>('#editor-file')!;
  button('open').onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    file.value = '';
    try {
      const source = await selected.text();
      if (!source.trim() || source.includes('\0')) throw new Error();
      recall(source);
    } catch {
      showMessage('Could not open this file. Choose a non-empty text file.');
    }
  };
  button('example').onclick = () => recall(__AFTERIMAGE__);
  button('complete').onclick = () => { view.focus(); startCompletion(view); };
  applyButton.onclick = apply;
  window.addEventListener('pointerdown', e => {
    if (e.target !== versions && !history.contains(e.target as Node)) closeHistory();
  });
  // In Live, Max may intercept Cmd+Enter, so keep all modified Enter shortcuts.
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !history.hidden) { closeHistory(); view.focus(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      apply();
    }
  }, true);
  view.focus();

  return {
    sync(s: EditorState) {
      const error = draft.error;
      draft.sync(s);
      load(false);
      if (error !== draft.error) check(0);
      versions.disabled = !draft.versions.length;
      if (!history.hidden) populateHistory();
    },
  };
}
