// Editor-only plain text. No shell, temporary files, clipboard logging or Remote commands.
import { execFile } from 'node:child_process';
import { CHUNK_SIZE, CodeAssembler, codeParts } from './chunks.mjs';

const maxBytes = 256 * 1024;
const maxParts = Math.ceil(maxBytes * 3 / CHUNK_SIZE);

function pasteboard(action, text) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') return reject(new Error('macOS only'));
    const copy = action === 'copy';
    const child = execFile(copy ? '/usr/bin/pbcopy' : '/usr/bin/pbpaste', [], {
      timeout: 2500, maxBuffer: maxBytes, encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
    }, (error, output) => error ? reject(error) : resolve(copy ? '' : output));
    child.stdin.on('error', reject);
    child.stdin.end(copy ? text : '', 'utf8');
  });
}

// Only the pop-out jweb is connected to these messages. Serialize rapid
// copy/paste requests so a paste cannot overtake an unfinished copy.
export function clipboardHandler(reply, run = pasteboard) {
  const incoming = new CodeAssembler();
  let queue = Promise.resolve();
  return (action, id, index, count, chunk) => {
    if (!['copy', 'paste'].includes(action) || typeof id !== 'string' || !/^k[a-z0-9]{1,30}$/.test(id)
      || !Number.isInteger(count) || count < 1 || count > maxParts || !Number.isInteger(index)
      || index < 0 || index >= count || typeof chunk !== 'string' || !chunk.startsWith('c') || chunk.length > CHUNK_SIZE + 1) return;
    const data = incoming.add(action + id, index, count, chunk);
    if (data === null) return;
    incoming.reset();
    queue = queue.then(async () => {
      const text = decodeURIComponent(data);
      if (text.includes('\0') || Buffer.byteLength(text) > maxBytes || (action === 'paste' && text !== '')) throw new Error();
      const result = await run(action, text);
      if (result.includes('\0') || Buffer.byteLength(result) > maxBytes) throw new Error();
      for (const part of codeParts(encodeURIComponent(result), id)) reply('ok', ...part);
    }).catch(() => reply('error', id));
    return queue;
  };
}
