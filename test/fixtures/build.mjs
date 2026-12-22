// Live may be running the device from dist. Tests must never rewrite that copy.
import { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'strudel-device-'));
after(() => rmSync(dir, { recursive: true, force: true }));
export const deviceDir = join(dir, 'Strudel4Live');
execFileSync(process.execPath, ['m4l/scripts/build.mjs', '--out', dir], { stdio: 'pipe' });
