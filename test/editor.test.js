// Run the same editor helpers and CodeMirror language mode as the pop-out,
// without starting Max or requiring a DOM for the editor view.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { render } from '../dist/engine.js';
import { clipboardHandler } from '../m4l/node/clipboard.mjs';

const dir = mkdtempSync(join(tmpdir(), 'strudel-editor-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, 'editor.mjs');
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: [
      "export * from './m4l/ui/editor-tools.ts'",
      "export * from './m4l/ui/editor-draft.ts'",
      "export * from './m4l/ui/clipboard.ts'",
      "export { history, undo } from '@codemirror/commands'",
      "export { EditorState } from '@codemirror/state'",
      "export { CompletionContext } from '@codemirror/autocomplete'",
      "export { javascript } from '@codemirror/lang-javascript'",
    ].join('\n'),
  },
  bundle: true, platform: 'node', format: 'esm', outfile,
});
const { EditorDraft, EditorState, CompletionContext, javascript, draftDiagnostics, applyDiagnostic, strudelCompletions, historyPreviews,
  history, undo, copyText, editorClipboard, clipboardTransfer, shortcut } =
  await import(pathToFileURL(outfile));

function completions(doc, pos = doc.length) {
  const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [javascript()] });
  const result = strudelCompletions(new CompletionContext(state, pos, true));
  const insert = (option) => {
    let source;
    option.apply({ state, dispatch(tr) { source = tr.state.doc.toString(); } }, option, result.from, pos);
    return source;
  };
  const options = result?.options ?? [];
  return { options, insert, names: options.map(o => o.label) };
}

test('editor: suggest functions, pattern methods and drum names in context', () => {
  assert.ok(completions('drums: ').names.includes('s'));
  assert.ok(completions('note("c4").velocity(sl').options.find(o => o.label === 'slider').boost > 0);
  const methods = completions('note("c4").').names;
  assert.ok(methods.includes('velocity'));
  assert.ok(!methods.includes('slider'));
  assert.ok(completions('s("bd h').names.includes('hh'));
  assert.ok(completions('sound("bd h")', 11).names.includes('hh'));
  assert.deepEqual(completions('note("c4 ').names, []);
  assert.deepEqual(completions('note("c4").velocity(0.').names, []);
  assert.deepEqual(completions('// hi').names, []);
  assert.deepEqual(completions('/* do nothing').names, []);
  assert.equal(completions('not("c3")', 3).options.find(o => o.label === 'note').apply, undefined);
});

test('editor: expanded snippets are valid Strudel with playable defaults', async () => {
  for (const base of ['', 'note("c4").']) {
    const { options, insert } = completions(base);
    for (const option of options) {
      let code = insert(option);
      assert.deepEqual(draftDiagnostics(code), [], code);
      if (option.label === 'slider') {
        assert.equal(code, 'slider(0.5, 0, 1, 0.01)');
        code = 'note("c4").velocity(' + code + ')';
      }
      if (option.label === 'voicing') code = code.replace('note("c4")', 'chord("CM7")');
      if (option.label === 'arp') code = code.replace('note("c4")', 'note("[c4,e4,g4]")');
      if (option.label === 'scale') code = code.replace('note("c4")', 'n("0 2 4")');
      if (option.label === 'degradeBy') code = code.replace('note("c4")', 'note("c4*8")');
      assert.ok((await render(code, { cycles: 4 })).notes.length > 0, code);
    }
  }
});

test('editor: diagnostics parse JavaScript and mini without executing drafts', () => {
  const safe = 'globalThis.__strudelEditorTest = 42;\ndrums: s("bd*4 [hh cp]")\n$: note(`<c3 d3>`)';
  assert.deepEqual(draftDiagnostics(safe), []);
  assert.equal(globalThis.__strudelEditorTest, undefined);
  assert.deepEqual(draftDiagnostics("const text = '[unclosed'"), []);
  const syntax = 'note("c3")\nconst = 4';
  assert.equal(draftDiagnostics(syntax)[0].from, syntax.indexOf('='));
  const mini = 'drums: s("bd*4")\nbass: note("[g2")\nkeys: note(`<a3`)';
  const errors = draftDiagnostics(mini);
  assert.equal(errors.length, 2);
  assert.equal(errors[0].from, mini.indexOf('g2') + 2);
  assert.match(errors[0].message, /mini/);
  const failed = '// velocit typo\nnote("g4").velocit(1)';
  const diagnostic = applyDiagnostic(failed, 'note(...).velocit is not a function');
  assert.equal(diagnostic.from, failed.lastIndexOf('velocit'));
  assert.equal(failed.slice(diagnostic.from, diagnostic.to), 'velocit');
  assert.equal(applyDiagnostic(failed, 'Unexpected failure'), undefined);
});

const state = (code, extras = {}) => ({ code, appliedCode: code, pending: false, error: '', history: ['old', 'older'], ...extras });

test('editor: distinguish nearby revisions of a song, skipping leading comments', () => {
  const song = readFileSync(new URL('../examples/afterimage.strudel', import.meta.url), 'utf8');
  assert.deepEqual(draftDiagnostics(song), []);
  const changed = song.replace('keysLevel = slider(.6', 'keysLevel = slider(.5');
  const [latest, prior] = historyPreviews([song, changed]);
  assert.match(latest, /^L\d+ · const bassLevel/);
  assert.match(prior, /^L\d+ · .*slider\(\.5/);
  const long = 'note("' + 'c3 '.repeat(2000);
  const [, excerpt] = historyPreviews([long + 'a3")', long + 'b3")']);
  assert.match(excerpt, /b3/);
  assert.ok(excerpt.length < 180);
});

test('editor: a local file opens as a normalized draft and preserves unsent work', () => {
  const draft = new EditorDraft();
  draft.sync(state('note(60)'));
  draft.text = 'note(62)';
  draft.recall('// riff\r\nnote(65)\r\n');
  draft.sync(state('note(60)'));
  assert.equal(draft.status, 'Draft');
  assert.equal(draft.text, '// riff\nnote(65)\n');
  assert.deepEqual(draft.versions, ['note(60)', 'old', 'older']);
  draft.restore();
  assert.equal(draft.text, 'note(62)');
});

test('editor: history loads drafts, keeps unsent work and waits for Apply acknowledgement', () => {
  const draft = new EditorDraft();
  draft.sync(state('start'));
  assert.deepEqual(draft.versions, ['start', 'old', 'older']);
  draft.text = 'work in progress';
  draft.sync(state('remote'));
  assert.equal(draft.text, 'work in progress');
  draft.recall('older');
  draft.recall('old');
  assert.equal(draft.status, 'Draft');
  draft.restore();
  assert.equal(draft.text, 'work in progress');
  draft.recall('old');
  assert.equal(draft.submit(), 'old');
  assert.equal(draft.status, 'Applying…');
  draft.sync(state('remote'));
  assert.equal(draft.text, 'old');
  draft.sync(state('old', { pending: true }));
  assert.equal(draft.status, 'Queued for next bar');
  assert.equal(draft.backup, undefined);
  draft.sync(state('old'));
  assert.equal(draft.status, 'Applied');
});

test('editor: late device errors stay attached to the exact draft submitted', () => {
  const draft = new EditorDraft();
  draft.sync(state('a\r\nb'));
  assert.equal(draft.text, 'a\nb');
  draft.text = 'bad()';
  draft.submit();
  draft.sync(state('bad()', { error: 'bad is not defined', appliedCode: 'a\nb' }));
  assert.equal(draft.status, 'Apply failed');
  assert.ok(draft.dirty);
  assert.equal(draft.error, 'bad is not defined');
  draft.text = 'fixed';
  assert.equal(draft.error, '');
  draft.submit();
  draft.text = 'still editing';
  draft.sync(state('fixed'));
  assert.equal(draft.text, 'still editing');
  assert.equal(draft.status, 'Draft');
});

function editorView(doc, anchor, head = anchor) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor, head }, extensions: [history()] }),
    hasFocus: true,
    dispatch: spec => { view.state = view.state.update(spec).state; },
  };
  return view;
}

test('editor: Cmd/Ctrl shortcuts only handle plain copy and paste gestures', () => {
  for (const modifier of ['metaKey', 'ctrlKey']) {
    assert.equal(shortcut({ key: 'c', [modifier]: true }), 'copy');
    assert.equal(shortcut({ key: 'V', [modifier]: true }), 'paste');
    assert.equal(shortcut({ key: 'Unidentified', code: 'KeyV', [modifier]: true }), 'paste');
    for (const flag of ['isComposing', 'shiftKey', 'altKey']) {
      assert.equal(shortcut({ key: 'v', [modifier]: true, [flag]: true }), undefined);
    }
  }
  assert.equal(shortcut({ key: 'v' }), undefined);
  assert.equal(shortcut({ key: 's', metaKey: true }), undefined);
});

test('editor: shortcut bridge round-trips long plain text through Max chunks without touching the OS clipboard', async () => {
  let clipboard, receive;
  const calls = [];
  const handler = clipboardHandler((...args) => receive(...args), async (action, text) => {
    calls.push(action);
    if (action === 'paste') return clipboard;
    clipboard = text;
    return '';
  });
  const transfer = clipboardTransfer({
    bindInlet(key, callback) { assert.equal(key, 's4lclipreply'); receive = callback; },
    outlet(key, ...args) { assert.equal(key, 's4lclip'); handler(...args); },
  });
  const source = '\n// one\n// two\n\n  // 音 🎶 %'.repeat(500) + '\n';
  const view = editorView(source + 'note(60)', 0, source.length);
  const editor = editorClipboard(view, transfer, assert.fail);
  const copying = editor.run('copy');
  view.dispatch({ selection: { anchor: 0 } });
  await Promise.all([copying, editor.run('paste')]);
  assert.deepEqual(calls, ['copy', 'paste']);
  assert.equal(clipboard, source);
  assert.equal(view.state.doc.toString(), source + source + 'note(60)');
  assert.ok(undo(view));
  assert.equal(view.state.doc.toString(), source + 'note(60)');
  assert.equal(copyText(view.state), '\n');
});

test('editor: context menu and keyboard keep adjacent comments, indentation, trailing and empty lines', async () => {
  const before = '// replace\nnote(62)';
  const pasted = '// a\r\n// b\r\n\r  // c\r';
  const expected = '// a\n// b\n\n  // c\nnote(62)';
  for (const native of [true, false]) {
    const view = editorView(before, 0, before.indexOf('note'));
    const editor = editorClipboard(view, async () => pasted, assert.fail);
    const clipboardData = {
      getData(type) { assert.equal(type, 'text/plain'); return pasted; },
      setData(type, text) { assert.equal(type, 'text/plain'); assert.equal(text, '// replace\n'); },
    };
    const event = { clipboardData, preventDefault() {}, stopImmediatePropagation() {} };
    editor.native({ type: 'copy', ...event });
    if (native) editor.native({ type: 'paste', ...event });
    else await editor.run('paste');
    assert.equal(view.state.doc.toString(), expected);
    assert.equal(view.state.selection.main.head, expected.indexOf('note'));
    assert.ok(undo(view));
    assert.equal(view.state.doc.toString(), before);
  }
  assert.equal(copyText(editorView('// first\n// second', 3).state), '// first\n');
  assert.equal(copyText(editorView('// first\n// second', 0, 8).state), '// first');
});

test('editor: stale, failed, empty or duplicate paste replies never erase a selection or overwrite typing', async () => {
  for (const reason of ['typing', 'cursor', 'blur', 'native', 'empty', 'failed']) {
    const view = editorView('keep', 0, 4);
    let resolve, reject;
    const warnings = [];
    const editor = editorClipboard(view, () => new Promise((ok, no) => { resolve = ok; reject = no; }), s => warnings.push(s));
    const paste = editor.run('paste');
    if (reason === 'typing') view.dispatch(view.state.replaceSelection('new'));
    if (reason === 'cursor') view.dispatch({ selection: { anchor: 1 } });
    if (reason === 'blur') view.hasFocus = false;
    if (reason === 'native') editor.native({ type: 'paste', clipboardData: { getData: () => 'native' },
      preventDefault() {}, stopImmediatePropagation() {} });
    if (reason === 'failed') reject(new Error());
    else resolve(reason === 'empty' ? '' : 'late');
    await paste;
    assert.equal(view.state.doc.toString(), reason === 'typing' ? 'new' : reason === 'native' ? 'native' : 'keep');
    assert.equal(warnings.length, reason === 'native' ? 0 : 1);
  }
});

test('clipboard: malformed, oversized and unknown requests cannot invoke pasteboard utilities', async () => {
  const replies = [];
  const handler = clipboardHandler((...args) => replies.push(args), () => assert.fail('unexpected access'));
  for (const args of [['anything', 'k1', 0, 1, 'c'], ['copy', 'k1', 0, 1e7, 'c'], ['paste', 'k2', 0, 1, 'cdata'],
    ['copy', 'k3', 0, 1, 'c%00'], ['copy', 'k4', 0, 1, 'c%FF']]) await handler(...args);
  assert.deepEqual(replies, [['error', 'k2'], ['error', 'k3'], ['error', 'k4']]);
});
