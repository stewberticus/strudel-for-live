// Saved patterns: one .strudel file per pattern in a folder, so they can be edited by hand too.
import { mkdir, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const patternsDir = resolve(
  process.env.STRUDEL_PATTERNS_DIR || join(homedir(), 'Documents', 'strudel-patterns'),
);

function fileFor(name: string): string {
  const safe = name.trim().replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^\.+/, '');
  if (!safe) throw new Error(`Invalid pattern name: ${JSON.stringify(name)}`);
  return join(patternsDir, `${safe}.strudel`);
}

export async function savePattern(name: string, code: string): Promise<string> {
  await mkdir(patternsDir, { recursive: true });
  const f = fileFor(name);
  await writeFile(f, code.endsWith('\n') ? code : code + '\n');
  return f;
}

export async function loadPattern(name: string): Promise<string> {
  try {
    return await readFile(fileFor(name), 'utf8');
  } catch {
    const have = (await listPatterns()).map((p) => p.name);
    throw new Error(`No saved pattern named "${name}". Saved: ${have.join(', ') || 'none'}`);
  }
}

export async function listPatterns(): Promise<{ name: string; modified: string; path: string }[]> {
  let files: string[] = [];
  try {
    files = await readdir(patternsDir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files.filter((f) => f.endsWith('.strudel')).sort()) {
    const p = join(patternsDir, f);
    out.push({ name: f.slice(0, -'.strudel'.length), modified: (await stat(p)).mtime.toISOString(), path: p });
  }
  return out;
}
