export interface EditorState {
  code: string;
  error: string;
  pending: boolean;
  appliedCode?: string;
  history?: string[];
}

// CodeMirror stores LF, even for a pattern sent from a CRLF file via the remote.
const normalize = (source: string) => source.replace(/\r\n?/g, '\n');

/** Keep an unsent draft independent of device broadcasts, including a reply
 * that arrives after the musician has already continued typing. */
export class EditorDraft {
  text = '';
  backup?: string;
  private submitted?: string;
  private device?: EditorState;

  get error() { return this.device?.code === this.text ? this.device.error : ''; }
  get dirty() { return this.text !== (this.device?.code ?? '') || !!this.error; }
  get status() {
    if (this.submitted === this.text) return 'Applying…';
    if (this.error) return 'Apply failed';
    if (this.dirty || !this.device) return 'Draft';
    return this.device.pending ? 'Queued for next bar' : 'Applied';
  }
  get versions() {
    const current = this.device?.appliedCode ?? (!this.device?.error ? this.device?.code : undefined);
    return [...new Set([current, ...(this.device?.history ?? [])].filter((s): s is string => !!s).map(normalize))];
  }
  sync(s: EditorState) {
    const code = normalize(s.code);
    if (!this.dirty && this.submitted === undefined) this.text = code;
    this.device = { ...s, code };
    if (this.submitted === code && (s.error || normalize(s.appliedCode ?? code) === code)) {
      this.submitted = undefined;
      if (!s.error && code === this.text) this.backup = undefined;
    }
  }
  submit() {
    this.submitted = this.text;
    return this.text;
  }
  recall(source: string) {
    if (this.dirty) this.backup ??= this.text;
    this.text = normalize(source);
  }
  restore() {
    if (this.backup !== undefined) this.text = this.backup;
    this.backup = undefined;
  }
}

/** Show where each revision differs from the latest pattern. Keep source line
 * numbers while skipping comments, and crop long patterns near the edit. */
export function historyPreviews(sources: string[]) {
  function lines(source: string) {
    let block = false;
    return source.split('\n').flatMap((line, i) => {
      let text = line.trim();
      if (text.startsWith('/*')) block = true;
      if (block) {
        const end = text.indexOf('*/');
        if (end < 0) return [];
        block = false;
        text = text.slice(end + 2).trim();
      }
      return text && !text.startsWith('//') ? [{ text, number: i + 1 }] : [];
    });
  }
  const latest = lines(sources[0] ?? '');
  return sources.map((source, i) => {
    const version = i ? lines(source) : latest;
    const diff = i ? version.findIndex((line, n) => line.text !== latest[n]?.text) : 0;
    if (diff < 0 && version.length === latest.length) return 'Same code · comments or spacing changed';
    const line = diff < 0 ? version.at(-1) : version[diff];
    if (!line) return 'No pattern lines';
    const reference = i && diff >= 0 ? latest[diff]?.text : '';
    let offset = 0;
    while (reference && offset < line.text.length && line.text[offset] === reference[offset]) offset++;
    const start = Math.max(0, offset - 16);
    const excerpt = (start ? '…' : '') + line.text.slice(start, start + 160) + (line.text.length > start + 160 ? '…' : '');
    return (diff < 0 ? 'Ends at ' : '') + 'L' + line.number + ' · ' + excerpt;
  });
}
