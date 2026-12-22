// Keep parsing and suggestions independent of the Live engine. Drafts can contain
// arbitrary JavaScript and must never be evaluated by the web view.
import { parse, tokenizer, type AnyNode } from 'acorn';
import { parse as parseMini } from '@strudel/mini/krill-parser.js';
import { snippetCompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { Diagnostic } from '@codemirror/lint';

const snippets = (items: string[][]) => items.map(([label, detail, code]) =>
  snippetCompletion(code + '#{}', { label, detail, type: 'function' }));

const patterns = snippets([
  ['note', 'pitches or MIDI numbers', 'note("#{1:c4 e4 g4 b4}")'],
  ['n', 'scale degrees', 'n("#{1:0 2 4 6}").scale("#{2:C:minor}")'],
  ['s', 'drum names', 's("#{1:bd hh sd hh}")'],
  ['sound', 'drum names', 'sound("#{1:bd hh sd hh}")'],
  ['chord', 'voice chord symbols', 'chord("#{1:<CM7 Am7>}").voicing()'],
  ['stack', 'layer patterns', 'stack(\n\tnote("#{1:c3 g3}"),\n\ts("#{2:bd sd}")\n)'],
  ['arrange', 'sections in bars', 'arrange(\n\t[#{1:4}, note("#{2:c3 e3}")],\n\t[#{3:2}, note("#{4:f3 g3}")]\n)'],
  ['cat', 'one cycle each', 'cat(note("#{1:c3}"), note("#{2:e3}"))'],
  ['fastcat', 'all in one cycle', 'fastcat(note("#{1:c3}"), note("#{2:e3}"))'],
  ['slider', 'Live parameter · value, min, max, step', 'slider(#{1:0.5}, #{2:0}, #{3:1}, #{4:0.01})'],
]);

const methods = snippets([
  ['fast', 'speed multiplier', 'fast(#{1:2})'],
  ['slow', 'stretch over cycles', 'slow(#{1:2})'],
  ['velocity', 'MIDI dynamics · 0–1', 'velocity(#{1:0.8})'],
  ['gain', 'multiply velocity', 'gain(#{1:0.7})'],
  ['legato', 'multiply note length', 'legato(#{1:0.9})'],
  ['midichan', 'MIDI channel · 1–16', 'midichan(#{1:1})'],
  ['struct', 'rhythmic mask', 'struct("#{1:x ~ x x}")'],
  ['degradeBy', 'drop probability', 'degradeBy(#{1:0.25})'],
  ['arp', 'arpeggio order', 'arp("#{1:0 2 1 2}")'],
  ['scale', 'degrees to pitches', 'scale("#{1:C:minor}")'],
  ['voicing', 'chord to notes', 'voicing()'],
  ['rev', 'reverse each cycle', 'rev()'],
  ['euclid', 'pulses, steps', 'euclid(#{1:3}, #{2:8})'],
  ['sometimes', 'occasional transform', 'sometimes(x => x.#{1:fast(2)})'],
  ['late', 'delay in cycles', 'late(#{1:0.125})'],
  ['early', 'advance in cycles', 'early(#{1:0.125})'],
]);

const drums = [
  ['bd', 'kick · 36'], ['sd', 'snare · 38'], ['rim', 'rimshot · 37'], ['cp', 'clap · 39'],
  ['hh', 'closed hat · 42'], ['oh', 'open hat · 46'], ['lt', 'low tom · 41'], ['mt', 'mid tom · 45'],
  ['ht', 'high tom · 48'], ['cr', 'crash · 49'], ['rd', 'ride · 51'], ['cb', 'cowbell · 56'],
  ['tb', 'tambourine · 54'], ['sh', 'shaker · 70'],
].map(([label, detail]) => ({ label, detail, type: 'constant' }));

export function strudelCompletions(ctx: CompletionContext): CompletionResult | null {
  const token = ctx.matchBefore(/[\w$]*/);
  if (!token) return null;
  const { from, text } = token;
  const previous = ctx.state.sliceDoc(Math.max(0, from - 1), from);
  const node = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
  if (/Comment|RegExp|Number/.test(node.name) || /^\d/.test(text)) return null;
  if (/String/.test(node.name)) {
    const prefix = ctx.state.sliceDoc(Math.max(0, node.from - 40), node.from + 1);
    if (!/\b(?:s|sound)\s*\(\s*"$/.test(prefix) || ctx.state.sliceDoc(node.from + 1, ctx.pos).endsWith('"')) return null;
    if (!text && !ctx.explicit) return null;
    return { from, options: drums, validFor: /^\w*$/ };
  }
  if (previous !== '.' && !text && !ctx.explicit) return null;
  // Keep an existing argument list intact when completing a misspelled call.
  let options = previous === '.' ? methods : patterns;
  const argument = ctx.state.sliceDoc(Math.max(0, from - 36), from);
  if (/\.(velocity|gain|legato|degradeBy)\s*\(\s*$/.test(argument)) {
    options = options.map(option => option.label === 'slider' ? { ...option, boost: 40 } : option);
  }
  const hasArgs = ctx.state.sliceDoc(ctx.pos, ctx.pos + 1) === '(';
  return { from, options: hasArgs ? options.map(({ label, detail, type }) => ({ label, detail, type })) : options,
    validFor: /^[\w$]*$/ };
}

function issue(code: string, position: number, message: string, length = 1): Diagnostic {
  const from = Math.max(0, Math.min(code.length - 1, position));
  return { from, to: Math.min(from + length, code.length), severity: 'error', message };
}

/** Strudel treats double quotes and untagged templates as mini notation.
 * Use the same grammar, without importing any pattern evaluation code. */
export function draftDiagnostics(code: string): Diagnostic[] {
  const errors: Diagnostic[] = [];
  function visit(node: AnyNode) {
    if (node.type === 'TaggedTemplateExpression') return;
    let mini: string | undefined;
    if (node.type === 'Literal' && code[node.start] === '"') mini = String(node.value);
    if (node.type === 'TemplateLiteral') mini = node.quasis[0].value.raw;
    if (mini !== undefined) {
      try { parseMini('"' + mini + '"'); }
      catch (e: any) {
        const offset = e.location?.start.offset ?? 1;
        const found = mini[offset - 1];
        const message = !mini ? 'Empty mini pattern. Use ~ for a rest.'
          : found ? 'Unexpected “' + found + '” in mini notation.'
          : 'Incomplete mini pattern. Check for an unclosed group or missing value.';
        errors.push(issue(code, Math.min(node.start + offset, node.end - 1), message));
      }
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child);
      } else if (value?.type) visit(value);
    }
  }
  try {
    visit(parse(code, { ecmaVersion: 2022, allowAwaitOutsideFunction: true }));
  } catch (e: any) {
    return [issue(code, e.pos ?? 0, e.message.replace(/ \(\d+:\d+\)$/, ''))];
  }
  return errors;
}

/** Highlight an unknown name when the engine identifies it. Leave unlocated
 * playback/query failures in the message bar instead of marking a random token. */
export function applyDiagnostic(code: string, message: string): Diagnostic | undefined {
  const name = /\b([A-Za-z_]\w*) is not (?:defined|a function)\b/.exec(message)?.[1];
  if (!name) return;
  // Ignore mentions in comments and mini strings. The caller has already
  // checked the JavaScript syntax before trying to locate a runtime error.
  for (const token of tokenizer(code, { ecmaVersion: 2022 })) {
    if (token.type.label === 'name' && code.slice(token.start, token.end) === name) {
      return issue(code, token.start, message, name.length);
    }
  }
}
