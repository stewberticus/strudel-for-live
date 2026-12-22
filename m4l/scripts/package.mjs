// Local preview archive. Build in a fresh directory so an old dev build, extra files
// in dist/ or private examples cannot leak into the ZIP.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function stagePreview(root) {
  const dist = join(root, 'm4l/dist');
  mkdirSync(dist, { recursive: true });
  return mkdtempSync(join(dist, 'preview-'));
}

export function packagePreview(root, stage, folder) {
  const archive = join(stage, 'preview.zip');
  const dest = join(root, 'm4l/dist', folder + '.zip');
  try {
    const source = join(stage, 'Source');
    const copy = (path) => cpSync(join(root, path), join(source, path));
    for (const name of ['LICENSE', 'README.md', 'package.json', 'package-lock.json', 'tsconfig.json',
      'm4l/tsconfig.json', 'examples/afterimage.strudel']) copy(name);
    for (const dir of ['src', 'm4l/engine', 'm4l/ui', 'm4l/node', 'm4l/scripts', 'test', 'test/fixtures']) {
      for (const name of readdirSync(join(root, dir))) {
        if (/\.(ts|mts|js|mjs|html)$/.test(name)) copy(join(dir, name));
      }
    }
    const quickstart = readFileSync(join(root, 'm4l/QUICKSTART.md'), 'utf8');
    writeFileSync(join(stage, 'QUICKSTART.md'), quickstart.replaceAll('](../', '](Source/'));
    cpSync(join(root, 'm4l/QUICKSTART.md'), join(source, 'm4l/QUICKSTART.md'));
    // Keep the published sources of the four bundled Strudel packages,
    // including the mini grammar, license files and upstream build scripts.
    for (const name of ['core', 'mini', 'tonal', 'transpiler']) {
      cpSync(join(root, 'node_modules/@strudel', name), join(source, 'third-party/@strudel', name), {
        recursive: true, filter: path => !basename(path).startsWith('.') && basename(path) !== 'node_modules',
      });
    }
    execFileSync('zip', ['-q', '-X', '-r', archive, 'Strudel4Live', 'Source', 'QUICKSTART.md'], { cwd: stage });
    renameSync(archive, dest);
    console.log('packaged', dest);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// esbuild reports nested versions separately. Resolve each package from the
// last node_modules segment so one version doesn't mask another's notices.
export function writeNotices(root, out, bundles) {
  cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
  const deps = new Set(['node_modules/@julusian/midi', 'node_modules/pkg-prebuilds', 'node_modules/tslib']);
  for (const { metafile } of bundles) {
    for (const file of Object.keys(metafile.inputs)) {
      const match = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
      if (match) deps.add(match[1]);
    }
  }
  const notices = ['Strudel4Live · Third-party notices', 'The project license is in LICENSE. The ZIP includes Strudel sources under Source/third-party/@strudel.'];
  for (const path of [...deps].sort()) {
    const dir = join(root, path);
    const read = name => readFileSync(join(dir, name), 'utf8');
    const pkg = JSON.parse(read('package.json'));
    const name = pkg.name;
    notices.push(name + ' ' + pkg.version + ' · ' + pkg.license);
    const licence = readdirSync(dir).find(n => /^licen[cs]e(\.|$)/i.test(n));
    if (licence) notices.push(read(licence));
    else if (name === '@tonaljs/progression') {
      notices.push('Package metadata lists MIT. The following MIT text comes from the sibling @tonaljs/chord package.',
        readFileSync(join(root, 'node_modules/@tonaljs/chord/LICENSE'), 'utf8'));
    } else if (name === 'chord-voicings') {
      notices.push('Author listed in package.json · ' + pkg.author, pkg.homepage,
        'Package metadata lists ISC. No standalone license file was supplied. Standard ISC terms follow.', iscTerms);
    } else throw new Error('Missing third-party license for ' + name);
    if (name === 'tslib') notices.push(read('CopyrightNotice.txt'));
    if (name === '@julusian/midi') {
      const rtMidi = read('vendor/rtmidi/RtMidi.h').match(/RtMidi: realtime MIDI[^]*?(?=\*\/)/)?.[0];
      if (!rtMidi?.includes('Permission is hereby granted')) throw new Error('Missing RtMidi notice');
      notices.push(rtMidi);
    }
    if (name.startsWith('@strudel/')) {
      notices.push('https://codeberg.org/uzu/strudel' + (pkg.gitHead ? '/src/commit/' + pkg.gitHead : ''));
      const credits = readdirSync(dir).filter(f => f.endsWith('.mjs'))
        .flatMap(file => read(file).match(/^Copyright .*$/gm) ?? []);
      notices.push(...new Set(credits));
    }
  }
  writeFileSync(join(out, 'NOTICES.txt'), notices.join('\n\n') + '\n');
}

const iscTerms = `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;
